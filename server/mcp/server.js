'use strict';
// Modified 2026-11-12: landlord-only ordinary-player tools; no strategy/bot tools; local-only MCP.
// GameNest MCP server: lets an AI agent play GameNest as a normal player seat.
// stdout is reserved for the MCP stdio transport; all logs go to stderr.
const game = require('../games/doudizhu');
const WebSocket = require('ws');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const guides = require('./move-guides');

const URL_BASE = process.env.GAMENEST_URL || 'ws://localhost:3000';
const log = (...a) => console.error('[gamenest-mcp]', ...a);

// Only referee-managed HTTP processes share their parent's lifetime. A lost
// launcher must not leave three live WebSockets occupying a table forever.
if (process.argv.includes('--referee')) {
  if (!process.connected) process.exit(1);
  process.once('disconnect', () => process.exit(0));
}

// This adapter represents one external player. It has no table-management
// identity and never opens a spectator reservation on a player's behalf.
function listGames() {
  return [{ id:game.name, name:'斗地主', minPlayers:game.minPlayers,
    maxPlayers:game.maxPlayers, hasBot:false, realtime:false }];
}

// ---------- session (one WebSocket per process) ----------
const S = {
  identityToken: process.env.GAMENEST_IDENTITY_TOKEN || undefined, name: null, dissolution: null, ws: null, roomId: null, game: null, mySeat: null, resumeToken: null,
  phase: null, players: [], options: {}, match: null, state: null,
  seq: 0,            // increments on every state broadcast
  lastError: null,   // {seq, message, code, at}
  leaving: false, reconnecting: false, revoked: false, paused: false,
  needsSync: false, reconnectGraceMs: null, autoStart:false,
};
const listeners = new Set();
const pending = new Map();
let requestNumber = 0, connecting = null;
const notify = () => { for (const f of Array.from(listeners)) f(); };
function resetRoom(reason = null) {
  Object.assign(S, {
    match: null, roomId: null, resumeToken: null, state: null, phase: null,
    mySeat: null, game: null, players: [], paused: false, options: {},
    dissolution: null, roomEndReason: reason, needsSync:false, reconnectGraceMs:null, autoStart:false,
  });
}
const resumeData = () => ({
  roomId: S.roomId, identityToken: S.identityToken, resumeToken: S.resumeToken,
  resumeOnly: true, lang: 'zh',
});

function connect() {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) return Promise.resolve();
  if (connecting) return connecting;
  connecting = new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_BASE);
    const t = setTimeout(() => { try { ws.terminate(); } catch (e) { /* ignore */ } reject(new Error('connect timeout: ' + URL_BASE)); }, 8000);
    ws.on('open', () => { clearTimeout(t); S.ws = ws; resolve(); });
    ws.on('error', (e) => { clearTimeout(t); log('ws error', e.message); reject(new Error('cannot connect to ' + URL_BASE + ': ' + e.message)); });
    ws.on('message', (raw) => { if (S.ws !== ws) return; let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; } onMessage(m); });
    ws.on('close', () => {
      if (S.ws !== ws) return;
      S.ws = null; S.paused = true; notify();
      if (S.roomId && S.resumeToken && !S.leaving && !S.revoked) autoResume();
    });
  }).finally(() => { connecting = null; });
  return connecting;
}

// Recover only the old seat. Never pick a new seat as a side effect of a retry.
async function autoResume() {
  if (S.reconnecting || S.revoked) return;
  S.reconnecting = true;
  const previousSeat = S.resumeToken;
  const until = Date.now() + (S.reconnectGraceMs || 180000);
  for (let i = 0; !S.leaving && !S.revoked && S.roomId && Date.now() < until; i++) {
    await new Promise((r) => setTimeout(r, 1000 * Math.min(i + 1, 5)));
    if (S.leaving || S.revoked || !S.roomId || S.resumeToken !== previousSeat) break;
    try {
      await connect();
      if (S.leaving || S.revoked || !S.roomId || S.resumeToken !== previousSeat || S.ws._identified) break;
      const result = await sendAndWait('join_room', resumeData(), 4000);
      if (!S.roomId || S.revoked) break;
      if (!result.ok) throw new Error(result.error);
      log('resumed room', S.roomId);
      break;
    } catch (e) { log('resume attempt failed', e.message); }
  }
  S.reconnecting = false;
}

function applyRoomInfo(m) {
  if (m.identityToken) { S.identityToken = m.identityToken; S.revoked = false; if(S.ws)S.ws._identified=true; }
  if (typeof m.paused === 'boolean') S.paused = m.paused;
  if (m.dissolution !== undefined) S.dissolution = m.dissolution;
  if (m.roomId) { S.roomId = m.roomId; S.roomEndReason = null; }
  if (m.game) S.game = m.game;
  if (typeof m.playerIndex === 'number') S.mySeat = m.playerIndex;
  if (m.resumeToken) S.resumeToken = m.resumeToken;
  if (m.phase) S.phase = m.phase;
  if (m.players) S.players = m.players;
  if (m.options) S.options = m.options;
  if (typeof m.autoStart === 'boolean') S.autoStart = m.autoStart;
  if (Number.isFinite(m.reconnectGraceMs)) S.reconnectGraceMs = m.reconnectGraceMs;
  if ('match' in m) S.match = m.match;
  if ('state' in m) { S.state = m.state; S.seq++; S.needsSync = false; }
}

function onMessage(m) {
  if (m.type === 'action_result') { pending.get(m.requestId)?.(m); return; }
  if (m.type === 'room_update') S.seq++;
  switch (m.type) {
    case 'identified':
      if (S.roomId && !m.roomId) resetRoom('expired');
      S.identityToken = m.identityToken; S.name = m.name; S.revoked = false; applyRoomInfo(m); break;
    case 'session_replaced':
      S.revoked = true; S.identityToken = undefined; S.name = null; S.leaving = true; resetRoom();
      S.lastError = {seq:S.seq, message:'Logged in elsewhere. Explicitly identify to log in again.', code:'SESSION_REPLACED', at:Date.now()};
      break;
    case 'room_dissolved': resetRoom(m.reason || 'closed'); break;
    case 'room_created': S.match = null; applyRoomInfo(m); break; // fresh room: drop the previous room's match
    case 'game_started': applyRoomInfo(m); S.phase = 'playing'; break;
    case 'game_state': applyRoomInfo(m); if (m.state) S.phase = 'playing'; break;
    case 'left_room': case 'kicked': resetRoom(); break;
    case 'error':
      if (m.requestId) pending.get(m.requestId)?.({ok:false,message:m.message,code:m.code});
      if (m.code === 'SEAT_EXPIRED') resetRoom('expired');
      if (m.code === 'IDENTITY_INVALID') { S.revoked = true; S.identityToken = undefined; S.name = null; S.leaving = true; resetRoom(); }
      S.lastError = { seq: S.seq, message: m.message, code: m.code || null, at: Date.now() }; break;
    default: applyRoomInfo(m);
  }
  if (m.type === 'room_update' && m.phase !== 'playing') S.state = null;
  notify();
}

// Record the revision before awaiting the connection. A move prepared against
// an older hand must not silently acquire a newer revision during a reconnect.
async function sendAndWait(type, data, ms = 4000) {
  const revision = S.state?.revision;
  const roomId = S.roomId;
  await connect();
  if (!['identify','create_room','join_room'].includes(type) && !S.ws._identified && S.identityToken) {
    const restored = await sendAndWait(S.roomId ? 'join_room' : 'identify',
      S.roomId ? resumeData() : {identityToken:S.identityToken});
    if (!restored.ok) return restored;
  }
  if (type === 'game_move' && (revision == null || S.roomId !== roomId ||
      S.state?.revision !== revision || S.needsSync)) {
    return { ok:false, stale:true, error:'The table changed. Read get_state before deciding again.' };
  }
  S.lastError = null;
  const ws = S.ws;
  const requestId = 'mcp-' + (++requestNumber);
  const body = type === 'game_move' ? {...data, expectedRevision:revision} : (data || {});
  return new Promise(resolve => {
    const done = result => {
      clearTimeout(timer);
      listeners.delete(check);
      pending.delete(requestId);
      if (result.unconfirmed && S.roomId) S.needsSync = true;
      resolve(result);
    };
    const check = () => {
      if (S.revoked) done({ok:false,error:'Session replaced. Explicitly identify again.',code:'SESSION_REPLACED'});
      else if (S.ws !== ws) done({ok:false,unconfirmed:true,error:'Connection lost. Inspect state before retrying.'});
    };
    const timer = setTimeout(() => done({ok:false,unconfirmed:true,error:'No server acknowledgement. Inspect state before retrying.'}), ms);
    listeners.add(check);
    pending.set(requestId, ack => done(ack.ok ? {ok:true} : {ok:false,error:ack.message,code:ack.code}));
    try { ws.send(JSON.stringify({type,data:body,requestId})); }
    catch { done({ok:false,unconfirmed:true,error:'Connection lost. Inspect state before retrying.'}); }
  });
}

// ---------- derived info ----------
function actorInfo() {
  const st = S.state;
  if (!st || S.phase !== 'playing') return {currentActor:null, pendingActors:null, isMyTurn:false, over:false};
  const over = st.winner != null || st.phase === 'over';
  const currentActor = game.getCurrentActor(st);
  const isMyTurn = !over && !S.paused && !st.paused && !S.needsSync && ['bidding','playing'].includes(st.phase)
    && S.ws?.readyState === WebSocket.OPEN && currentActor === S.mySeat;
  return {currentActor, pendingActors:null, isMyTurn, over};
}
function snapshot(includeState) {
  const a = actorInfo();
  const out = {
    connected: !!(S.ws && S.ws.readyState === WebSocket.OPEN),
    roomId: S.roomId, roomEndReason: S.roomEndReason || null, game: S.game, mySeat: S.mySeat, phase: S.phase,
    isHost: !!S.players.find((p) => p.index === S.mySeat && p.isHost),
    needsSync:S.needsSync, reconnectGraceMs:S.reconnectGraceMs, autoStart:S.autoStart,
    players: S.players, dissolution: S.dissolution, options: S.options, match: S.match,
    seq: S.seq, currentActor: a.currentActor, pendingActors: a.pendingActors,
    isMyTurn: a.isMyTurn, gameOver: a.over, paused: !!(S.paused || S.state?.paused), sessionReplaced: S.revoked,
    winner: S.state ? (S.state.winner === undefined ? null : S.state.winner) : null,
    lastError: S.lastError ? S.lastError.message : null,
  };
  if (includeState) out.state = S.state;
  return out;
}

// ---------- MCP ----------
const server = new McpServer({ name: 'gamenest', version: '1.0.0' });
const text = (o) => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) }] });
const tool = (name, description, schema, fn) => server.registerTool(name, { description, inputSchema: schema }, async (args) => {
  try { return text(await fn(args || {})); } catch (e) { return { isError: true, content: [{ type: 'text', text: String((e && e.message) || e) }] }; }
});
const needRoom = () => { if (!S.roomId) throw new Error('not in a room: call create_room or join_room first'); };
const roomAction = (type, label, mk) => async (args) => {
  needRoom();
  const r = await sendAndWait(type, mk ? mk(args) : {}, 1500);
  if (!r.ok) throw new Error(r.error);
  return Object.assign({ done: label }, snapshot(false));
};

tool('identify', 'Create or resume a normal player identity. Same nickname rules as the browser. 身份识别。', {name:z.string().max(16).optional()}, async ({name}) => {
  if (S.revoked && !name) throw new Error('Session replaced. Provide name to explicitly log in again.');
  if (S.revoked && S.ws) { const old = S.ws; S.ws = null; old.close(); }
  S.leaving = false;
  const r = await sendAndWait('identify', {name,identityToken:S.identityToken}, 3000);
  if (!r.ok || r.unconfirmed) throw new Error(r.error || 'identity not confirmed');
  return {name:S.name, identified:true, roomId:S.roomId};
});
tool('list_rooms', 'List public rooms including full and playing rooms. 列出所有公共房间。', {}, async () => {
  const url = new URL('/api/rooms', URL_BASE.replace(/^ws/, 'http'));
  const response = await fetch(url, {signal:AbortSignal.timeout(8000)}); if (!response.ok) throw new Error('room list unavailable'); return response.json();
});
tool('dissolve_vote', 'Vote to dissolve only after a player is offline for 120 seconds. Both other online players must agree. 解散投票。', {agree:z.boolean()}, roomAction('dissolve_vote','vote recorded',({agree})=>({agree})));

tool('list_games', 'List available games: id, name, min/max players, whether a built-in bot exists. 列出可玩的游戏。', {}, async () => listGames());

tool('get_rules', 'Get the move JSON format and an example for a game. 获取某游戏的出招格式。', { game: z.string() }, async ({ game }) => {
  if (game !== 'doudizhu' || !guides[game]) throw new Error('unknown game: ' + game);
  return { game, moveGuide: guides[game], note: 'Operation formats only. Inspect get_state().state and act as an ordinary player. No strategy recommendations.' };
});

tool('create_room', 'Create a table and take seat 0 as its host. 创建并入座。已有房间号时请用 join_room。', { game: z.literal('doudizhu'), name: z.string().max(16).optional() }, async ({ game, name }) => {
  if (S.revoked) throw new Error('Session replaced: call identify with a name first.');
  S.leaving = false;
  const r = await sendAndWait('create_room', { game, name, takeSeat:true, identityToken: S.identityToken, lang: 'zh' }, 3000);
  if (!r.ok || r.unconfirmed) throw new Error(r.error || 'create_room failed (no response)');
  return snapshot(false);
});

tool('join_room', 'Join an existing table by room id. 加入已有牌桌。当 autoStart 为 true 时，三人都准备后自动开局。', { roomId: z.string(), name: z.string().max(16).optional() }, async ({ roomId, name }) => {
  if (S.revoked) throw new Error('Session replaced: call identify with a name first.');
  S.leaving = false;
  const id = roomId.toUpperCase();
  const r = await sendAndWait('join_room', { roomId: id, name, identityToken: S.identityToken, lang: 'zh' }, 3000);
  if (!r.ok || r.unconfirmed) throw new Error(r.error || 'join_room failed (no response)');
  return snapshot(false);
});

tool('set_option', 'Host only, before start: set a room option (e.g. key totalRounds, value 3). 设置房间选项。', { key: z.string(), value: z.any() }, roomAction('set_option', 'set_option', ({ key, value }) => ({ key, value })));
tool('ready', 'Set ready explicitly or toggle if omitted. 准备或取消准备。autoStart 桌三人准备后自动发牌，无需 start_game。', {ready:z.boolean().optional()}, roomAction('player_ready', 'ready', ({ ready }) => ({ ready })));

tool('start_game', 'Host only: start the game (all three players online and ready). 开始游戏。', {}, async () => {
  needRoom();
  const r = await sendAndWait('start_game', {}, 3000);
  if (!r.ok) throw new Error(r.error);
  return snapshot(true);
});

tool('get_state', 'My seat and public table state. Refreshes after an uncertain reply. 获取当前局面。', {}, async () => {
  if (S.roomId && S.needsSync && !S.revoked) {
    const reply = await sendAndWait('get_state', {});
    if (!reply.ok && S.roomId) throw new Error(reply.error);
  } else if (S.roomId && !S.ws && !S.leaving && !S.revoked) {
    autoResume();
  }
  return snapshot(true);
});

tool('wait_for_turn', 'Wait for my turn, game/round end, pause, disconnection or session replacement (default 60s, max 120s). 等待回合或状态变化。', {
  timeoutSec: z.number().min(1).max(120).optional(),
}, async ({ timeoutSec }) => {
  const ms = Math.min(timeoutSec || 60, 120) * 1000;
  const roundEnd = () => !!S.state && ['round_end','roundEnd'].includes(S.state.phase);
  const ready = () => { const a = actorInfo(); return S.needsSync || a.over || a.isMyTurn || roundEnd() || !S.roomId || S.paused || !S.ws || S.ws.readyState !== WebSocket.OPEN; };
  if (!ready()) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); listeners.delete(fn); resolve(); };
      const fn = () => { if (ready()) done(); };
      const t = setTimeout(done, ms);
      listeners.add(fn);
    });
  }
  const snap = snapshot(true);
  snap.reason = snap.gameOver ? 'game_over' : snap.isMyTurn ? 'my_turn' : roundEnd() ? 'round_end' : 'timeout';
  if (S.revoked) snap.reason = 'session_replaced';
  else if (snap.roomEndReason) snap.reason = 'room_closed';
  else if (!snap.connected) snap.reason = 'disconnected';
  else if (snap.needsSync) snap.reason = 'sync_required';
  else if (snap.paused) snap.reason = 'paused';
  if (snap.reason === 'round_end') snap.hint = 'Round finished: call next_round to start the next one.';
  return snap;
});

tool('make_move', 'Send a game move object (see get_rules). Optional expectSeq (seq from get_state) rejects stale moves. 出招。', {
  move: z.record(z.string(), z.any()),
  expectSeq: z.number().int().optional(),
}, async ({ move, expectSeq }) => {
  needRoom();
  if (typeof expectSeq === 'number' && expectSeq !== S.seq) {
    return { ok: false, stale: true, error: 'state changed since seq ' + expectSeq, seq: S.seq };
  }
  const r = await sendAndWait('game_move', move, 2000);
  const a = actorInfo();
  return Object.assign({}, r, { seq: S.seq, isMyTurn: a.isMyTurn, gameOver: a.over });
});

tool('restart', 'Host: restart the game after it ends; non-host: ask the host to restart. 重新开始。', {}, async () => {
  needRoom();
  const isHost = snapshot(false).isHost;
  const r = await sendAndWait(isHost ? 'game_restart' : 'request_restart', {}, 2500);
  if (!r.ok) throw new Error(r.error);
  return snapshot(true);
});
tool('next_round', 'Advance from roundEnd to the next scheduled round. 下一局。', {}, async () => {
  needRoom();
  const r = await sendAndWait('game_move', {action:'next_round'}, 2000);
  if (!r.ok) throw new Error(r.error);
  return snapshot(true);
});
tool('return_to_room', 'Go back to the room lobby after a game. 回到房间大厅。', {}, roomAction('return_to_room', 'return_to_room'));

// Only normal profile updates are permitted.
const EXTRA = ['set_avatar', 'set_name'];
tool('send_message', 'Update my avatar or nickname: set_avatar {avatar}, set_name {name}. 修改自己的头像或昵称。', {
  type: z.enum(EXTRA),
  data: z.record(z.string(), z.any()).optional(),
}, async ({ type, data }) => {
  needRoom();
  const r = await sendAndWait(type, data || {}, 800);
  if (!r.ok) throw new Error(r.error);
  return Object.assign({ sent: type }, snapshot(false));
});

tool('leave_room', 'Leave the current room and give up the seat. 离开房间。', {}, async () => {
  S.leaving = true;
  if (S.roomId) {
    const r = await sendAndWait('leave_room', {}, 2000);
    if (!r.ok || r.unconfirmed) { S.leaving = false; throw new Error(r.error || 'leave_room not confirmed'); }
  }
  resetRoom();
  return { left: true };
});

// Transport: stdio by default (Claude, Cursor, Codex, Gemini CLI... all spawn it as a subprocess).
// `--http[=port]` or MCP_HTTP_PORT serves the same tools over Streamable HTTP at /mcp for any other MCP client
// or a remote agent. Bound to 127.0.0.1 only.
const httpArg = process.argv.find((a) => a === '--http' || a.startsWith('--http='));
const httpPort = httpArg ? Number(httpArg.split('=')[1] || process.env.MCP_HTTP_PORT || 3333) : Number(process.env.MCP_HTTP_PORT || 0);

async function startHttp(port) {
  const http = require('http');
  // Node 18 has no global Web Crypto by default; the SDK's HTTP transport calls crypto.randomUUID().
  if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;
  const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const host = '127.0.0.1'; // Never expose this single-seat unauthenticated adapter publicly.
  let chain = Promise.resolve(); // one transport is attached to the shared server at a time
  const handle = async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close().catch(() => {}); });
    await server.connect(transport);
    let body;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = undefined; }
    }
    await transport.handleRequest(req, res, body);
  };
  http.createServer((req, res) => {
    if (!req.url.startsWith('/mcp')) { res.writeHead(404).end(); return; }
    // MCP spec: validate Origin to block DNS-rebinding from web pages. Non-browser clients send none.
    const origin = req.headers.origin;
    if (origin) { let h = ''; try { h = new URL(origin).hostname; } catch (e) {} if (!['localhost', '127.0.0.1', '[::1]'].includes(h)) { res.writeHead(403).end(); return; } }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; } // stateless: no server-push stream
    chain = chain.then(() => handle(req, res)).catch((e) => {
      log('http error', e.message);
      if (!res.headersSent) res.writeHead(500).end();
    });
  }).listen(port, host, () => log('Streamable HTTP on http://' + host + ':' + port + '/mcp'));
}

(async () => {
  if (httpPort) await startHttp(httpPort);
  else {
    // Closing an MCP host's input pipe must also relinquish its WebSocket.
    // Otherwise the heartbeat keeps a headless seat alive indefinitely.
    process.stdin.once('end', () => process.exit(0));
    process.stdin.once('close', () => process.exit(0));
    await server.connect(new StdioServerTransport());
  }
  log('ready, GAMENEST_URL=' + URL_BASE);
})().catch((e) => { log('fatal', e); process.exit(1); });
process.on('SIGTERM', () => process.exit(0));

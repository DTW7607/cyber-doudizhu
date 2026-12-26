'use strict';
// GameNest landlord-only runtime. Upstream license and attribution: LICENSE/NOTICE.
const crypto = require('node:crypto');
const game = require('../games/doudizhu');
const match = require('./match');
const { occupied, vacant, seats, directoryEntry } = require('./seats');
const zh = require('../lang/server-zh');
const { StateStore } = require('./state-store');
const { Presence, finished, online } = require('./presence');
const normalizeName = v => typeof v === 'string' ? v.normalize('NFKC').replace(/\s+/gu, ' ').trim() : '';
const nameKey = v => normalizeName(v).toLowerCase();
const freshToken = () => crypto.randomBytes(32).toString('base64url');
const validName = n => n && [...n].length <= 16 && !/[<>\u0000-\u001f\u007f\p{Cf}]/u.test(n);
const mutationTypes = new Set(['identify','logout','add_bot','remove_bot','create_room','join_room','set_name','set_avatar','player_ready','start_game','set_option','set_private','game_move','leave_room','dissolve_vote','return_to_room','game_restart']);

class Tables {
  constructor(file, sockets, onFailure) {
    this.store = new StateStore(file);
    this.sockets = sockets;
    this.onFailure = onFailure;
    this.rooms = new Map();
    this.identities = new Map();
    this.byName = new Map();
    this.effects = null;
    this.failed = false;
    this.presence = new Presence();
    this.botDelay = process.env.NODE_ENV === 'test' ? Number(process.env.TEST_BOT_MS || 1000) : 1050;
    this.disconnectedRooms = new Set();
    const now = Date.now();
    const saved = this.store.load();
    let changed = false;
    saved.rooms = saved.rooms.filter(room => {
      for (const player of room.players) {
        const at = this.presence.restore(player.disconnectedAt, now);
        if (at !== player.disconnectedAt) changed = true;
        player.disconnectedAt = at;
      }
      if (!room.players.length) changed = true;
      return room.players.length > 0;
    });
    // Keep unknown top-level fields so version-1 snapshots can be extended safely.
    this.extra = Object.fromEntries(Object.entries(saved).filter(([k]) => !['version','identities','rooms'].includes(k)));
    for (const [token, identity] of saved.identities) { this.identities.set(token, identity); this.byName.set(nameKey(identity.name), identity); }
    for (const savedRoom of saved.rooms) {
      const room = { ...savedRoom, options: savedRoom.options || {}, revision: savedRoom.revision || 0,
        bots: new Map((savedRoom.bots || []).map(b => [b.index, match.createOpponent(b.index, b.difficulty)])),
        players: new Map(), readyPlayers: new Set(savedRoom.readyPlayers || []), votes: new Set(), host: null };
      for (const p of savedRoom.players) {
        const disconnected = { readyState: 3 };
        const info = { ...p };
        room.players.set(disconnected, info);
        if (p.index === savedRoom.hostIndex) room.host = disconnected;
      }
      this.rooms.set(room.id, room);
      this.disconnectedRooms.add(room);
    }
    // Drop expired seats before the first HTTP request or identity lookup.
    this.sweep(now);
    if (changed && !this.failed) this.store.save(this.snapshot());
  }
  snapshot() {
    return { ...this.extra, version: 1, identities: [...this.identities], rooms: [...this.rooms.values()].map(r => ({
      id: r.id, game: 'doudizhu', maxPlayers: 3, lang: r.lang || 'zh', phase: r.phase,
      state: r.state, options: r.options, isPrivate: !!r.isPrivate, createdAt: r.createdAt,
      revision: r.revision, readyPlayers: [...r.readyPlayers], hostIndex: r.players.get(r.host)?.index,
      ...(r.bots.size ? { bots: [...r.bots.values()].map(({index, difficulty}) => ({index, difficulty})) } : {}),
      players: [...r.players.values()].map(p => ({ name: p.name, identityId: p.identityId, index: p.index,
        avatar: p.avatar, resumeToken: p.resumeToken, disconnectedAt: p.disconnectedAt }))
    })) };
  }
  // State commits before any success message or broadcast. A write failure closes
  // the runtime without acknowledging uncommitted changes; supervisor restores the checkpoint.
  transaction(fn, persist = true) {
    if (this.failed) return;
    this.effects = [];
    try {
      fn();
      if (persist) this.store.save(this.snapshot());
      const effects = this.effects;
      this.effects = null;
      for (const effect of effects) effect();
    } catch (e) {
      this.effects = null;
      this.failed = true;
      console.error('[tables] checkpoint/handler failure:', e.message);
      this.onFailure(e);
    }
  }
  effect(fn) { if (this.effects) this.effects.push(fn); else fn(); }
  send(ws, msg) {
    const text = JSON.stringify(msg);
    this.effect(() => { if (ws.readyState === 1) { try { ws.send(text); } catch (_) {} } });
  }
  error(ws, code, message, requestId) {
    ws.lastActionError = { code, message: message || zh[code] || code };
    this.send(ws, { type: 'error', ...ws.lastActionError, ...(requestId ? { requestId } : {}) });
  }
  paused(room) {
    return room.phase === 'playing' && !finished(room) &&
      (occupied(room) < 3 || [...room.players].some(([ws, p]) => !online(ws, p)));
  }
  dissolution(room) { return this.presence.dissolution(room); }

  // The timer and entry points share the exact same transition. Checking at
  // entry prevents a reconnect just after expiry from racing a delayed timer.
  sweep(now = Date.now()) {
    if (this.failed || !this.disconnectedRooms.size) return;
    const expired = new Map();
    for (const room of this.disconnectedRooms) {
      let disconnected = false;
      for (const [ws, p] of room.players) {
        if (p.disconnectedAt == null) continue;
        disconnected = true;
        if (now < this.presence.deadline(room, p)) continue;
        if (!expired.has(room)) expired.set(room, []);
        expired.get(room).push(ws);
      }
      if (!disconnected) this.disconnectedRooms.delete(room);
      if (expired.has(room)) continue;
      const eligible = this.presence.dissolution(room, now).eligible;
      if (eligible !== !!room.lastEligible) {
        room.lastEligible = eligible;
        this.broadcast(room);
      }
    }
    if (!expired.size) return;
    this.transaction(() => {
      for (const [room, sockets] of expired) {
        // Evict a whole batch before publishing. Watchers must never see an
        // intermediate table with an already expired seat still occupied.
        for (const ws of sockets) this.vacate(ws, room);
        this.afterDeparture(room, 'expired');
      }
    });
  }

  publishDirectory() {
    const subscribers = [...this.sockets].filter(ws => ws.directory && !ws.revoked && !ws.roomId && !ws.watchRoomId);
    if (!subscribers.length) return;
    const rooms = this.list();
    for (const ws of subscribers) this.send(ws, { type: 'room_list', rooms });
  }

  players(room) {
    return seats(room, this.presence).filter(p => room.phase === 'playing' || !p.vacant);
  }
  view(room, index) {
    if (!room.state) return null;
    const view = game.playerView(room.state, index, { keepHiddenAfterWin: true });
    const paused = this.paused(room);
    return { ...view, revision: room.revision, paused, pauseReason: paused ? '等待三位玩家入座并在线' : null,
      board: view.board ? { ...view.board, paused } : view.board };
  }
  roomMessage(room, extra = {}) {
    return { players: this.players(room), phase: room.phase, options: room.options, isPrivate: !!room.isPrivate,
      paused: this.paused(room), dissolution: this.dissolution(room), serverTime: Date.now(),
      reconnectGraceMs: this.presence.grace(room), ...extra };
  }
  spectatorView(room) {
    if (room.phase !== 'playing' || !room.state) return null;
    return { ...match.publicBoard(room.state), revision: room.revision, paused: this.paused(room) };
  }
  watchMessage(ws, room, type = 'room_watched') {
    this.send(ws, this.roomMessage(room, { type, roomId: room.id, game: 'doudizhu',
      spectator: true, playerIndex: -1, yourTurn: false, state: this.spectatorView(room) }));
  }
  broadcastWatchers(room, type = 'game_state', extra = {}) {
    for (const ws of this.sockets) if (ws.watchRoomId === room.id && ws.readyState === 1 && !ws.revoked) {
      if (type === 'room_dissolved') {
        this.send(ws, { type, roomId: room.id, ...extra }); ws.watchRoomId = null;
      } else this.watchMessage(ws, room, type);
    }
  }
  broadcast(room, type = 'room_update', extra = {}) {
    for (const [ws,p] of room.players) if (online(ws,p)) this.send(ws, this.roomMessage(room, {type, ...extra}));
    this.broadcastWatchers(room, type, extra);
    this.publishDirectory();
  }
  broadcastState(room, type = 'game_state') {
    this.broadcastWatchers(room, type);
    if (type === 'game_started' || finished(room) || room.state.phase === 'roundEnd' || room.state.actions?.length === 0) {
      this.publishDirectory();
    }
    this.scheduleOpponent(room);
    for (const [ws,p] of room.players) if (online(ws,p)) {
      const state = this.view(room,p.index);
      this.send(ws, this.roomMessage(room, { type, state, match: null, yourTurn: !this.paused(room) && !finished(room) && ['bidding','playing'].includes(state.phase) && state.currentPlayer === p.index }));
    }
  }
  seat(identity) {
    if (!identity) return null;
    for (const room of this.rooms.values()) for (const [ws,info] of room.players) if (info.identityId === identity.id) return { room, ws, info };
    return null;
  }
  electHost(room) {
    if (room.host && room.players.has(room.host) && online(room.host, room.players.get(room.host))) return;
    room.host = [...room.players].find(([ws,p]) => online(ws,p))?.[0] || room.players.keys().next().value || null;
  }
  identify(ws, data) {
    if (ws.identity && this.identities.get(ws.token) === ws.identity) {
      if (data.identityToken !== undefined && data.identityToken !== ws.token) return this.error(ws,'IDENTITY_INVALID','登录已失效，请重新选择用户。');
      return ws.identity;
    }
    let identity;
    if (data.identityToken !== undefined) {
      identity = typeof data.identityToken === 'string' && this.identities.get(data.identityToken);
      if (!identity) return this.error(ws,'IDENTITY_INVALID','登录已失效，请手动重新登录。');
    } else {
      let name = normalizeName(data.name);
      if (data.guest === true) {
        do { name = '牌友' + crypto.randomBytes(3).toString('hex').toUpperCase(); }
        while (this.byName.has(nameKey(name)));
      }
      if (!validName(name)) return this.error(ws,'NAME_INVALID','请设置 1–16 个字符的昵称。');
      identity = this.byName.get(nameKey(name)) || { id: crypto.randomUUID(), name, createdAt: Date.now() };
    }
    for (const [token, other] of this.identities) if (other.id === identity.id) this.identities.delete(token);
    for (const other of this.sockets) if (other !== ws && other.identity?.id === identity.id && !other.revoked) {
      other.revoked = true;
      this.send(other,{type:'session_replaced',message:'同一用户已在其他位置登录。'});
      this.effect(() => { try { other.close(1000,'session replaced'); } catch (_) {} });
    }
    ws.identity = identity; ws.token = freshToken();
    this.identities.set(ws.token, identity); this.byName.set(nameKey(identity.name),identity);
    return identity;
  }
  identified(ws) {
    const seat = this.seat(ws.identity);
    this.send(ws,{type:'identified',name:ws.identity.name,userId:ws.identity.id,identityToken:ws.token,roomId:seat?.room.id || null,resumeToken:seat?.info.resumeToken || null});
  }
  joinMessage(ws,room,type) {
    const p = room.players.get(ws);
    this.send(ws,this.roomMessage(room,{type,roomId:room.id,game:'doudizhu',maxPlayers:3,minPlayers:3,playerIndex:p.index,
      state:room.phase === 'playing' ? this.view(room,p.index) : null,match:null,resumeToken:p.resumeToken,identityToken:ws.token,userId:ws.identity.id}));
  }
  vacate(ws,room) {
    const info = room.players.get(ws);
    ws.roomId = null;
    if (!info) return;
    room.players.delete(ws); room.readyPlayers.delete(info.index); room.votes.clear();
    const ballot = room.state?.continueVoting;
    if (ballot?.votes?.[info.index] != null) {
      ballot.votes[info.index] = null;
      ballot.continueYesVotes = ballot.votes.filter(v => v === 'yes').length;
      ballot.continueNoVotes = ballot.votes.filter(v => v === 'no').length;
      if (room.state.board) room.state.board.continueVoting = structuredClone(ballot);
    }
  }
  closeRoom(room, reason, message) {
    clearTimeout(room.botTimer);
    this.disconnectedRooms.delete(room);
    this.rooms.delete(room.id);
    for (const ws of room.players.keys()) ws.roomId = null;
    this.broadcast(room, 'room_dissolved', {
      reason, scores: room.state?.cumulativeScore || [], message,
    });
  }
  afterDeparture(room, reason) {
    if (room.players.size === 0) {
      const message = reason === 'expired' ? '所有玩家都已离线，牌桌已自动关闭。' : '牌桌已关闭。';
      return this.closeRoom(room, reason, message);
    }
    this.electHost(room);
    if (room.phase !== 'playing') room.phase = room.readyPlayers.size ? 'ready' : 'lobby';
    this.broadcast(room);
    if (room.phase === 'playing') this.broadcastState(room);
  }
  remove(ws, room) {
    this.vacate(ws, room);
    this.afterDeparture(room, 'empty');
  }
  suspend(now = Date.now()) {
    // HTTP shutdown may finish before every WebSocket close callback runs.
    // Record a common cut-off without refreshing seats that were already away.
    this.transaction(() => {
      for (const room of this.rooms.values()) {
        clearTimeout(room.botTimer);
        for (const p of room.players.values()) p.disconnectedAt ??= now;
      }
    });
  }
  disconnect(ws) {
    ws.watchRoomId = null;
    const room = this.rooms.get(ws.roomId), info = room?.players.get(ws);
    if (!info || info.disconnectedAt != null || this.failed) return;
    this.transaction(() => {
      // A heartbeat can terminate several transports in the same tick. Mark
      // the whole batch before the first broadcast, without renewing earlier
      // disconnects. Later close callbacks for this batch become no-ops.
      const now = Date.now();
      for (const [socket, player] of room.players) {
        if (socket === ws || !online(socket, player)) player.disconnectedAt ??= now;
      }
      room.votes.clear();
      this.disconnectedRooms.add(room);
      this.electHost(room);
      this.broadcast(room,'player_left');
      if (room.phase === 'playing') this.broadcastState(room);
    });
  }
  list() {
    return [...this.rooms.values()]
      .filter(r => !r.isPrivate && [...r.players].some(([ws, p]) => online(ws, p)))
      .map(room => directoryEntry(room, this.presence, this.paused(room)))
      .sort((a,b) => b.createdAt - a.createdAt);
  }

  startMatch(room) {
    room.state = match.startMatch(room.options, room.players.size, room.state);
    room.phase = 'playing';
    room.revision++;
  }

  play(room, index, data) {
    const state = room.state;
    const error = match.move(state, index, data);
    if (error) return error;
    // Built-in opponents accept a human request to extend. Other seats still
    // have to decide independently. Never vote on behalf of an absent player.
    if (data.action === 'continue_vote' && data.vote === 'yes') {
      for (const i of room.bots.keys()) {
        if (state.continueVoting) match.move(state, i, {action: 'continue_vote', vote: 'yes'});
      }
    }
    room.revision++;
    this.broadcastState(room);
    return null;
  }

  scheduleOpponent(room) {
    clearTimeout(room.botTimer);
    const state = room.state;
    if (room.phase !== 'playing' || !['bidding', 'playing'].includes(state?.phase) || this.paused(room)) return;
    const opponent = room.bots.get(state.currentPlayer);
    if (!opponent) return;
    const revision = room.revision;
    // Only schedule after the checkpoint is durable. A timer is never an
    // authority to act after a departure, restart or seat change.
    this.effect(() => {
      room.botTimer = setTimeout(() => {
        if (this.failed || this.rooms.get(room.id) !== room || room.revision !== revision ||
            this.paused(room) || room.bots.get(state.currentPlayer) !== opponent) return;
        this.transaction(() => {
          const error = match.takeOpponentTurn(state, opponent);
          if (error) throw new Error('Invalid local opponent move: ' + error);
          room.revision++;
          this.broadcastState(room);
        });
      }, this.botDelay);
      room.botTimer.unref();
    });
  }

  changeOpponent(ws, room, type, data) {
    if (room.host !== ws) return this.error(ws, 'HOST_ONLY', '只有房主可以设置 AI 牌友。');
    const index = data.index;
    if (!Number.isInteger(index) || index < 0 || index > 2) {
      return this.error(ws, 'ACTION_DISABLED', '请选择空席或已有的 AI 牌友。');
    }
    if (type === 'add_bot') {
      if (!vacant(room, index)) return this.error(ws, 'SEAT_TAKEN', '这个座位已有人，请选择空席。');
      if (room.phase === 'playing' && finished(room)) return this.error(ws, 'GAME_OVER', '请先返回准备区。');
      const level = data.difficulty ?? 'normal';
      if (!match.levels.includes(level)) return this.error(ws, 'OPTION_INVALID', '请选择有效的 AI 难度。');
      room.bots.set(index, match.createOpponent(index, level));
      if (room.phase === 'playing') {
        room.state._hasBots = true;
        room.state._realPlayerCount = room.players.size;
        room.revision++;
      }
    } else {
      if (room.phase === 'playing') return this.error(ws, 'GAME_STARTED', '牌局中不能移除 AI 牌友。');
      if (!room.bots.delete(index)) return this.error(ws, 'ACTION_DISABLED', '只能移除 AI 牌友。');
    }
    room.votes.clear();
    this.broadcast(room);
    if (room.phase === 'playing') this.broadcastState(room);
  }

  dispatch(ws,msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return;
    const {type,requestId} = msg;
    const data = msg.data == null ? {} : msg.data;
    if (typeof data !== 'object' || Array.isArray(data)) return this.error(ws,'INVALID_MESSAGE','请求格式不正确。',requestId);
    if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length > 80 || !requestId)) return this.error(ws,'INVALID_MESSAGE','请求编号不正确。');
    if (ws.revoked || (ws.identity && this.identities.get(ws.token) !== ws.identity)) return this.error(ws,'IDENTITY_INVALID','此登录已失效，请手动重新登录。',requestId);
    if (type === 'ping') return this.send(ws,{type:'pong',requestId});
    if (['identify', 'create_room', 'join_room', 'watch_room', 'subscribe_rooms', 'dissolve_vote'].includes(type)) {
      this.sweep();
    }
    const fingerprint = JSON.stringify([type,data]);
    ws.requests ||= new Map();
    if (requestId && ws.requests.has(requestId)) {
      const previous = ws.requests.get(requestId);
      if (previous.fingerprint !== fingerprint) return this.error(ws,'REQUEST_CONFLICT','同一请求编号不能用于不同操作。',requestId);
      this.send(ws,previous.result); return;
    }
    ws.lastActionError = null;
    const persist = mutationTypes.has(type) && !ws.watchRoomId;
    this.transaction(()=>{
      this.handle(ws,type,data);
      if (requestId) {
        const result = {type:'action_result',requestId,ok:!ws.lastActionError,...(ws.lastActionError || {})};
        this.send(ws,result);
        this.effect(()=>{
          ws.requests.set(requestId,{fingerprint,result});
          if (ws.requests.size>64) ws.requests.delete(ws.requests.keys().next().value);
        });
      }
    },persist);
  }
  handle(ws,type,data) {
    if (type === 'subscribe_rooms') {
      ws.directory = true;
      return this.send(ws, { type: 'room_list', rooms: this.list() });
    }
    // Watching uses an anonymous, read-only connection: no identity takeover,
    // seat allocation, ready vote or checkpoint write is needed.
    if (type === 'watch_room') {
      if (ws.roomId || this.seat(ws.identity)) return this.error(ws,'ACTIVE_ROOM','请使用独立观战页面，不要中断当前座位。');
      const id = typeof data.roomId === 'string' ? data.roomId.trim().toUpperCase() : '';
      const watched = this.rooms.get(id);
      if (!watched) return this.error(ws,'ROOM_NOT_FOUND','房间不存在。');
      ws.watchRoomId = id;
      return this.watchMessage(ws, watched);
    }
    if (ws.watchRoomId) {
      if (type === 'leave_room') { ws.watchRoomId = null; this.send(ws,{type:'left_room'}); return; }
      if (type === 'get_state') {
        const watched = this.rooms.get(ws.watchRoomId);
        if (watched) return this.watchMessage(ws, watched);
        return this.error(ws,'ROOM_NOT_FOUND','房间不存在。');
      }
      return this.error(ws,'SPECTATOR_READ_ONLY','观战模式不能参与牌局操作。');
    }
    if (type === 'join_room' && data.resumeOnly) {
      // Check before rotating a token. An expired seat must not consume a
      // still-valid identity or silently claim a fresh vacancy.
      const identity = ws.identity || this.identities.get(data.identityToken);
      if (!identity) return this.error(ws, 'IDENTITY_INVALID', '登录已失效，请重新登录。');
      const saved = this.seat(identity);
      if (!saved || saved.room.id !== data.roomId || (data.resumeToken && saved.info.resumeToken !== data.resumeToken)) {
        return this.error(ws, 'SEAT_EXPIRED', '原座位已释放，请从大厅重新入座。');
      }
    }
    if (['identify','create_room','join_room'].includes(type)) { if (!this.identify(ws,data)) return; }
    else if (!ws.identity) return this.error(ws,'IDENTITY_REQUIRED','请先登录。');
    let room = this.rooms.get(ws.roomId);
    if (room && !room.players.has(ws)) room = null;
    const fail = (code,message) => this.error(ws,code,message);
    if (type === 'identify') return this.identified(ws);
    if (type === 'logout') {
      const identity = ws.identity;
      this.identities.delete(ws.token); this.identities.set(freshToken(),identity);
      // Signing out is an explicit departure, unlike a lost connection.
      const seat = this.seat(identity);
      if (seat) this.remove(seat.ws, seat.room);
      ws.revoked = true;
      this.send(ws,{type:'logged_out'});
      // Flush the correlated result before beginning the closing handshake.
      this.effect(()=>setImmediate(()=>ws.close(1000,'logged out')));
      return;
    }
    if (type === 'set_name') {
      const name=normalizeName(data.name), existing=this.byName.get(nameKey(name));
      if (!validName(name)) return fail('NAME_INVALID','昵称必须为 1–16 个字符。');
      if (existing && existing.id !== ws.identity.id) return fail('NAME_TAKEN','昵称已被使用。');
      this.byName.delete(nameKey(ws.identity.name)); ws.identity.name=name; this.byName.set(nameKey(name),ws.identity);
      const seat=this.seat(ws.identity);
      if(seat){seat.info.name=name;this.broadcast(seat.room);}
      return this.identified(ws);
    }

    if (type === 'create_room' || type === 'join_room') {
      const seat = this.seat(ws.identity);
      const id = typeof data.roomId === 'string' ? data.roomId.trim().toUpperCase() : '';
      if (seat && (type === 'create_room' || id !== seat.room.id)) return fail('ACTIVE_ROOM','你仍在另一张牌桌，请先返回并离桌。');
      if(type === 'create_room') {
        if(data.game !== 'doudizhu') return fail('INVALID_GAME','无效的游戏类型');
        const options={bidMode:'score',playTimeLimit:0,totalRounds:3};
        if(data.options != null && (typeof data.options !== 'object' || Array.isArray(data.options))) return fail('OPTION_INVALID','房间设置不正确。');
        if(data.options){
          const rounds=data.options.totalRounds ?? data.options.maxRounds;
          if(rounds !== undefined && (!Number.isInteger(rounds)||rounds<1||rounds>30))return fail('OPTION_INVALID','局数必须是 1–30。');
          if(rounds !== undefined) options.totalRounds=rounds;
          if(data.options.bidMode !== undefined && !['score','rob'].includes(data.options.bidMode))return fail('OPTION_INVALID','叫地主方式不正确。');
          if(data.options.bidMode)options.bidMode=data.options.bidMode;
          if (data.options.isPrivate === true) options.isPrivate = true;
          if (data.options.mode === 'practice') {
            options.mode = 'practice';
            options.isPrivate = true;
            options.totalRounds = rounds ?? 1;
            options.difficulty = data.options.difficulty ?? 'normal';
            if (!match.levels.includes(options.difficulty)) return fail('OPTION_INVALID', '请选择有效的 AI 难度。');
          }
        }
        let id;
        do { id=Array.from(crypto.randomBytes(4),b=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b%32]).join(''); } while(this.rooms.has(id));
        room={id,game:'doudizhu',maxPlayers:3,lang:'zh',phase:'lobby',state:null,options,isPrivate:!!options.isPrivate,createdAt:Date.now(),revision:0,readyPlayers:new Set(),players:new Map(),bots:new Map(),votes:new Set(),host:ws};
        this.rooms.set(id,room);
      } else {
        room=this.rooms.get(id);
        if(!room)return fail('ROOM_NOT_FOUND','房间不存在。');
        if (!seat && room.phase === 'playing' && finished(room)) return fail('GAME_OVER', '本桌已结束，请等待房主返回准备区。');
        if(!seat && occupied(room)>=3)return fail('GAME_STARTED','牌桌已满，可以选择观战。');
        // Web clients ask to confirm inheriting an in-progress hand, even
        // when entering by code or when the directory changed after a click.
        if (!seat && room.phase === 'playing' && data.acceptVacancy === false) {
          return fail('CONFIRM_VACANCY', '本桌已开局，请确认是否接手空位的手牌和积分。');
        }
      }
      const old=this.seat(ws.identity);
      let info;
      if(old && old.room===room){
        info=old.info;room.players.delete(old.ws);if(room.host===old.ws)room.host=ws;
        info.disconnectedAt=null;info.name=ws.identity.name;
      }else{
        const index=[0,1,2].find(i=>vacant(room,i));
        info={index,name:ws.identity.name,identityId:ws.identity.id,avatar:'😊',resumeToken:crypto.randomUUID(),disconnectedAt:null};
      }
      room.players.set(ws,info);ws.roomId=room.id;room.votes.clear();this.electHost(room);
      if (type === 'create_room' && room.options.mode === 'practice') {
        for (const i of [1, 2]) room.bots.set(i, match.createOpponent(i, room.options.difficulty));
        room.readyPlayers.add(info.index);
        this.startMatch(room);
      }
      this.joinMessage(ws,room,type==='create_room'?'room_created':'room_joined');
      this.broadcast(room);if(room.phase==='playing')this.broadcastState(room);
      return;
    }
    if (type==='leave_room') {
      const seat = this.seat(ws.identity);
      if (seat) this.remove(seat.ws, seat.room);
      this.send(ws, {type:'left_room'});
      return;
    }
    if (!room) return fail('NOT_IN_ROOM','请先入座。');
    const info=room.players.get(ws);
    if (type === 'add_bot' || type === 'remove_bot') return this.changeOpponent(ws, room, type, data);
    if (type==='get_state') return this.joinMessage(ws,room,'room_joined');
    if (type==='player_ready') {
      if(room.phase==='playing')return fail('GAME_STARTED','牌局已开始。');
      const ready=typeof data.ready==='boolean'?data.ready:!room.readyPlayers.has(info.index);
      if(ready)room.readyPlayers.add(info.index);else room.readyPlayers.delete(info.index);
      room.phase=room.readyPlayers.size?'ready':'lobby';return this.broadcast(room);
    }
    if (type==='set_avatar') {
      const avatar=typeof data.avatar==='string'?data.avatar.replace(/[<>&"'`\u0000-\u001f\u007f]/g,'').trim():'';
      if(!avatar || avatar.length>4)return fail('AVATAR_INVALID','头像不正确。');
      info.avatar=avatar;return this.broadcast(room);
    }
    if (type==='set_option' || type==='set_private') {
      if(room.host!==ws)return fail('HOST_ONLY','只有房主可以修改设置。');
      if(room.phase==='playing')return fail('GAME_STARTED','牌局中不能修改设置。');
      const key=type==='set_private'?'isPrivate':data.key,value=type==='set_private'?data.isPrivate:data.value;
      if(['totalRounds','maxRounds'].includes(key)){
        if(!Number.isInteger(value)||value<1||value>30)return fail('OPTION_INVALID','局数必须是 1–30。');
        room.options.totalRounds=value;
      }else if(key==='isPrivate')room.isPrivate=room.options.isPrivate=!!value;
      else if(key==='bidMode' && ['score','rob'].includes(value))room.options.bidMode=value;
      else return fail('OPTION_INVALID','不支持的设置。');
      return this.broadcast(room);
    }
    if (type==='start_game' || type==='game_restart') {
      if(room.host!==ws)return fail('HOST_ONLY','只有房主可以开始。');
      if(type==='start_game' && room.phase==='playing')return fail('GAME_STARTED','牌局已开始。');
      if(type==='game_restart' && !finished(room))return fail('GAME_IN_PROGRESS','牌局尚未结束，不能重新发牌。');
      if(occupied(room)!==3)return fail('PLAYERS_REQUIRED','需要三位玩家入座。');
      if([...room.players].some(([w,p])=>!online(w,p)))return fail('PLAYERS_OFFLINE','请等待所有玩家在线。');
      if (type === 'start_game') {
        const unready = [...room.players.values()].some(p =>
          !room.readyPlayers.has(p.index) && !(p === info && data.ready === true));
        if (unready) return fail('READY_REQUIRED','请等待所有玩家准备。');
        room.readyPlayers.add(info.index);
      }
      this.startMatch(room);
      return this.broadcastState(room, 'game_started');
    }
    if(type==='request_restart'){
      if(room.host && room.host!==ws)this.send(room.host,{type:'restart_requested',by:info.name});
      return;
    }
    if(type==='return_to_room'){
      if(room.phase==='playing' && !finished(room))return fail('GAME_IN_PROGRESS','牌局尚未结束。');
      room.phase='lobby';room.readyPlayers.clear();return this.broadcast(room);
    }
    if(type==='game_move'){
      if(room.phase!=='playing' || !room.state)return fail('game_not_playing','牌局尚未开始。');
      if(this.paused(room))return fail('GAME_PAUSED','牌局已暂停，请等待三位玩家入座并在线。');
      // Finished tables remain readable, but cannot start another round with
      // a vacancy or a disconnected player, even via a pending extension vote.
      if (data.action === 'continue_vote' && finished(room)) {
        if (occupied(room) !== 3) return fail('PLAYERS_REQUIRED','座位未满，请返回准备区。');
        if ([...room.players].some(([socket,p]) => !online(socket,p))) return fail('PLAYERS_OFFLINE','请等待所有玩家在线。');
      }
      if(data.expectedRevision!==undefined && data.expectedRevision!==room.revision){this.broadcastState(room);return fail('STALE_STATE','牌局已更新，请按最新状态重试。');}
      const error = this.play(room, info.index, data);
      if (error) return fail(error);
      return;
    }
    if(type==='dissolve_vote'){
      if(!this.dissolution(room).eligible)return fail('DISSOLVE_UNAVAILABLE','需要一位玩家离线至少 120 秒，另两位在线共同同意。');
      if(data.agree===true)room.votes.add(info.index);else room.votes.delete(info.index);
      const voters=[...room.players].filter(([w,p])=>online(w,p)).map(([,p])=>p.index);
      if(voters.every(index=>room.votes.has(index))){
        this.closeRoom(room, 'offline_vote', '两位在线玩家同意解散，未完成局不计分。');
      }else this.broadcast(room);
      return;
    }
    fail('ACTION_DISABLED','不支持的操作。');
  }
}
module.exports = { Tables, normalizeName, nameKey };

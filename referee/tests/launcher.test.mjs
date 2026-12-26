import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { launch, validate } from '../start.mjs';
import { invoke, unwrap } from '../mcp-client.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const exec = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const base = { matchId: 'integration', players: ['测试甲', '测试乙', '测试丙'], summaryEvery: 5, totalRounds: 30, serverUrl: 'ws://127.0.0.1:3000' };

test('配置拒绝重名、路径越界和无效局数', () => {
  assert.throws(() => validate({ ...base, players: ['ABC', 'abc', '丙'] }), /不同/);
  assert.throws(() => validate({ ...base, matchId: '../private' }), /matchId/);
  assert.throws(() => validate({ ...base, players: ['甲/乙', '乙', '丙'] }), /选手名/);
  assert.throws(() => validate({ ...base, totalRounds: 31 }), /1–30/);
  assert.throws(() => validate({ ...base, summaryEvery: 0 }), /正整数/);
  for (const roomId of ['', '../private', false, 1234]) {
    assert.throws(() => validate({ ...base, roomId }), /roomId/);
  }
});

test('三席 MCP 预检、首次接入、同桌操作、会话隔离及退出', { timeout: 45000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'referee-test-'));
  await fs.copyFile(path.join(ROOT, '游戏要求模板.md'), path.join(root, '游戏要求模板.md'));
  const server = spawn(process.execPath, [path.join(ROOT, 'server/server.js')], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', GAMENEST_STATE_FILE: path.join(root, 'server-state.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let running;
  try {
    const port = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('本地游戏服务启动超时')), 8000);
      server.stdout.on('data', data => {
        output += data;
        const match = output.match(/listening on port (\d+)/);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      server.once('error', error => { clearTimeout(timer); reject(error); });
      server.once('exit', () => { clearTimeout(timer); reject(new Error('本地游戏服务提前退出')); });
    });
    const config = { ...base, serverUrl: `ws://127.0.0.1:${port}` };
    running = await launch(config, { root });
    assert.equal(running.manifest.status, 'ready');
    const players = running.manifest.players;
    assert.equal(new Set(players.map(p => p.pid)).size, 3);
    assert.equal(new Set(players.map(p => p.endpoint)).size, 3);
    const lobby = await fetch(`http://127.0.0.1:${port}/api/rooms`).then(r => r.json());
    assert.equal(lobby.rooms.length, 0, '预检不应创建线上身份或房间');
    for (const p of players) {
      const prompt = await fs.readFile(p.instructions, 'utf8');
      assert.ok(prompt.includes(p.endpoint));
      assert.ok(prompt.includes('本次共 30 局'));
      assert.ok(!/\{(?:name|num|totalRounds|agentDir|mcpCall|role|mcpEndpoint|serverUrl)\}/.test(prompt));
      for (const other of players) if (other !== p) assert.ok(!prompt.includes(other.endpoint));
      const config = JSON.parse(await fs.readFile(path.join(p.directory, 'mcp.json'), 'utf8'));
      assert.equal(config.mcpServers.landlord.url, p.endpoint);
    }
    const call = async (i, name, args = {}) => unwrap(await invoke(players[i].endpoint, name, args));
    for (let i = 0; i < 3; i++) assert.equal((await call(i, 'identify', { name: players[i].name })).name, players[i].name);
    const room = await call(0, 'create_room', { game: 'doudizhu' });
    await call(0, 'set_option', { key: 'totalRounds', value: 30 });
    for (const i of [1, 2]) await call(i, 'join_room', { roomId: room.roomId });
    // 每次 CLI 新建 MCP 客户端，但共用本人服务中的同一玩家会话。
    const cli = await exec(process.execPath, [path.join(ROOT, 'referee/mcp-call.mjs'), players[1].endpoint, 'get_state']);
    assert.equal(unwrap(JSON.parse(cli.stdout)).mySeat, 1);
    for (let i = 0; i < 3; i++) await call(i, 'ready');
    await call(0, 'start_game');
    for (let i = 0; i < 3; i++) {
      const snap = await call(i, 'get_state');
      assert.equal(snap.mySeat, i);
      assert.equal(snap.roomId, room.roomId);
      assert.equal(snap.options.totalRounds, 30);
      assert.equal(snap.state.hands[i].length, 17);
      snap.state.hands.forEach((hand, j) => { if (j !== i) assert.ok(hand.every(card => card === null)); });
      assert.ok(!JSON.stringify(snap).includes('identityToken'));
      const stale = await call(i, 'make_move', { move: { score: 0 }, expectSeq: -1 });
      assert.equal(stale.stale, true);
    }
    await assert.rejects(() => launch(config, { root }), /EEXIST/);
    await running.stop();
    for (let retry = 0; retry < 50; retry++) {
      const { rooms } = await fetch(`http://127.0.0.1:${port}/api/rooms`).then(r => r.json());
      if (!rooms.length) break;
      await delay(20);
    }
    const finalLobby = await fetch(`http://127.0.0.1:${port}/api/rooms`).then(r => r.json());
    assert.deepEqual(finalLobby.rooms, [], '三个 MCP 关闭后，牌桌应立即退出公开列表');
    const manifest = JSON.parse(await fs.readFile(path.join(running.runtime, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'stopped');
    for (const p of players) {
      const listening = await new Promise(resolve => {
        const socket = net.connect(Number(new URL(p.endpoint).port), '127.0.0.1');
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
      });
      assert.equal(listening, false);
    }
  } finally {
    await running?.stop();
    if (server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit'); server.kill('SIGTERM'); await exit;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('远端不可达时清理已启动的全部 MCP', { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'referee-failure-'));
  await fs.copyFile(path.join(ROOT, '游戏要求模板.md'), path.join(root, '游戏要求模板.md'));
  try {
    await assert.rejects(() => launch({ ...base, serverUrl: 'ws://127.0.0.1:1' }, { root }));
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'runtime/integration/manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'stopped');
    for (const player of manifest.players) assert.throws(() => process.kill(player.pid, 0), /ESRCH/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('裁判连接意外消失时，三个 MCP 均退出且不再占用大厅', { timeout: 30000 }, async t => {
  const { service } = await import('../../server/tests/helpers/service.js');
  const game = await service();
  let match;
  t.after(async () => {
    try { await match?.stop(); } finally { await game.close(); }
  });
  const root = game.dir;
  await fs.copyFile(path.join(ROOT, '游戏要求模板.md'), path.join(root, '游戏要求模板.md'));
  match = await launch({ ...base, serverUrl: game.origin.replace('http:', 'ws:') }, { root });
  const call = async (i, name, args) => unwrap(await invoke(match.manifest.players[i].endpoint, name, args));
  const room = await call(0, 'create_room', { game: 'doudizhu', name: base.players[0] });
  for (const i of [1, 2]) await call(i, 'join_room', { roomId: room.roomId, name: base.players[i] });
  const directory = await game.client();
  await directory.call('subscribe_rooms');
  const before = await directory.wait('room_list');
  assert.equal(before.rooms[0].playerCount, 3);
  const spectator = await game.client();
  await spectator.call('watch_room', {roomId: room.roomId});
  // Simulate the IPC EOF that the children observe when the parent vanishes.
  const exits = match.children.map(child => once(child, 'exit'));
  for (const child of match.children) child.disconnect();
  await Promise.all(exits);
  await directory.wait('room_list', m => m.rooms.length === 0);
  // A socket stops advertising online during CLOSING, before its close event.
  await spectator.wait('player_left', m => m.players.every(p => p.disconnectedAt > 0));
  assert.ok(game.snapshot().rooms[0].players.every(p => p.disconnectedAt > 0));
});

for (const isPrivate of [false, true]) test(`指定${isPrivate ? '隐藏' : '公开'}空桌时三席都加入同一房号，准备后直接发牌`, { timeout: 30000 }, async t => {
  const { service } = await import('../../server/tests/helpers/service.js');
  const game = await service();
  const root = game.dir;
  let match;
  t.after(async () => { try { await match?.stop(); } finally { await game.close(); } });
  await fs.copyFile(path.join(ROOT, '游戏要求模板.md'), path.join(root, '游戏要求模板.md'));
  const viewer = await game.client();
  await viewer.call('create_room', { game:'doudizhu', options:{isPrivate} });
  const {roomId} = await viewer.wait('room_created');
  const config = { ...base, serverUrl:game.origin.replace('http:', 'ws:'), totalRounds:3, roomId:roomId.toLowerCase() };
  match = await launch(config, {root});
  assert.equal(match.manifest.roomId, roomId);
  assert.deepEqual(game.snapshot().identities, []);
  assert.equal(game.snapshot().rooms.length, 1);
  assert.equal(game.snapshot().rooms[0].players.length, 0);
  const call = (player, name, args) => invoke(player.endpoint, name, args).then(unwrap);
  for (const [index, player] of match.manifest.players.entries()) {
    const instructions = await fs.readFile(player.instructions, 'utf8');
    assert.ok(instructions.includes(roomId) && instructions.includes('join_room'));
    assert.ok(!instructions.includes('你负责创建牌桌'));
    await call(player, 'identify', {name:player.name});
    const seat = await call(player, 'join_room', {roomId});
    assert.equal(seat.roomId, roomId);
    assert.ok(seat.autoStart);
    assert.equal(seat.mySeat, index);
    await call(player, 'ready', {ready:true});
  }
  const start = await viewer.wait('game_started');
  assert.ok(start.spectator && start.state.hands.every(h => h.every(c => c === null)));
  assert.equal(game.snapshot().rooms.length, 1);
  for (const player of match.manifest.players) await call(player, 'leave_room', {});
  await viewer.wait('room_dissolved');
  assert.deepEqual(game.snapshot().rooms, []);
});

test('指定失效房号时预检失败且不创建其他牌桌', { timeout:30000 }, async t => {
  const { service } = await import('../../server/tests/helpers/service.js');
  const game = await service();
  t.after(() => game.close());
  const root = game.dir;
  await fs.copyFile(path.join(ROOT, '游戏要求模板.md'), path.join(root, '游戏要求模板.md'));
  await assert.rejects(() => launch({ ...base, serverUrl:game.origin.replace('http:', 'ws:'), roomId:'ABCD' }, {root}), /房间号不存在/);
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'runtime/integration/manifest.json'), 'utf8'));
  assert.equal(manifest.status, 'stopped');
  assert.deepEqual((await (await fetch(game.origin + '/api/rooms')).json()).rooms, []);
});

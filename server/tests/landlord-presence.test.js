'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Tables } = require('../runtime/tables');
const { Presence } = require('../runtime/presence');
const { service } = require('./helpers/service');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddz-presence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const sockets = new Set();
  const start = () => new Tables(file, sockets, error => { throw error; });
  const tables = start();
  tables.presence = new Presence({});
  function connect(name) {
    const ws = {
      readyState: 1, inbox: [],
      send(raw) { this.inbox.push(JSON.parse(raw)); },
      close() { this.readyState = 3; tables.disconnect(this); },
      last(type) { return this.inbox.filter(m => m.type === type).at(-1); },
      call(type, data = {}) { tables.dispatch(this, { type, data }); },
    };
    sockets.add(ws);
    if (name) ws.call('identify', { name });
    return ws;
  }
  const host = connect('A');
  host.call('create_room', { takeSeat:true, game: 'doudizhu', options: { totalRounds: 1 } });
  const room = tables.rooms.get(host.roomId);
  const join = name => {
    const ws = connect(name);
    ws.call('join_room', { roomId: room.id });
    return ws;
  };
  return { host, room, join, connect, tables, file, start };
}

test('transport loss hides the table immediately, notifies watchers on expiry and preserves identity', async t => {
  const s = await service({ env: { GAMENEST_WAITING_GRACE_MS: '650' } });
  t.after(() => s.close());
  const owner = await s.client(), directory = await s.client(), watcher = await s.client();
  await directory.call('subscribe_rooms');
  assert.deepEqual((await directory.wait('room_list')).rooms, []);
  await owner.call('identify', {name: '青禾'});
  const identity = await owner.wait('identified');
  await owner.call('create_room', { takeSeat:true, game: 'doudizhu' });
  const { roomId } = await owner.wait('room_created');
  const listing = await directory.wait('room_list', m => m.rooms.length === 1);
  assert.equal(listing.rooms[0].roomId, roomId);
  await watcher.call('watch_room', { roomId });
  owner.ws.terminate();
  const left = await watcher.wait('player_left');
  assert.equal(left.players[0].expiresAt - left.players[0].disconnectedAt, 650);
  await directory.wait('room_list', m => m.rooms.length === 0);
  assert.deepEqual((await (await fetch(s.origin + '/api/rooms')).json()).rooms, []);
  assert.equal(s.snapshot().rooms.length, 1);
  // No further writes or reads are needed to make cleanup run.
  const ended = await watcher.wait('room_dissolved');
  assert.equal(ended.reason, 'expired');
  assert.deepEqual(s.snapshot().rooms, []);
  assert.deepEqual(await (await fetch(s.origin + '/api/room-exists/' + roomId)).json(), {exists:false});
  const client = await s.client();
  assert.equal((await client.call('join_room', { identityToken: identity.identityToken, roomId, resumeOnly: true })).code, 'SEAT_EXPIRED');
  assert.equal((await client.call('identify', {identityToken: identity.identityToken})).ok, true);
  assert.equal((await client.wait('identified')).roomId, null);
  assert.equal((await client.call('create_room', {takeSeat:true,game:'doudizhu'})).ok, true);
});

test('closing the final tab on an explicit logout immediately releases the saved seat', t => {
  const { host, room, tables, connect } = fixture(t);
  const token = host.token;
  host.close();
  const restored = connect();
  restored.call('identify', { identityToken: token });
  restored.call('logout');
  assert.ok(restored.last('logged_out'));
  assert.ok(!tables.rooms.has(room.id));
  assert.equal(tables.store.load().rooms.length, 0);
});

test('returning before timeout preserves seat, clears its deadline and cancels deferred cleanup', t => {
  const { host, room, tables, connect } = fixture(t);
  host.call('player_ready', { ready: true });
  const token = host.token;
  const resumeToken = room.players.get(host).resumeToken;
  host.close();
  const at = room.players.get(host).disconnectedAt;
  assert.equal(tables.list().length, 0);
  tables.sweep(at + 59_999);
  assert.equal(tables.rooms.size, 1);
  const next = connect();
  next.call('join_room', { roomId: room.id, identityToken: token, resumeToken, resumeOnly: true });
  const joined = next.last('room_joined');
  assert.equal(joined.players[0].ready, true);
  assert.equal(joined.players[0].expiresAt, null);
  tables.sweep(at + 60_001);
  assert.equal(tables.list().length, 1);
  assert.equal(tables.disconnectedRooms.size, 0);
  assert.equal(room.host, next);
  assert.equal(tables.store.load().rooms[0].players[0].disconnectedAt, null);
});

test('lost lobby seats free ready flags and host goes to an online player', t => {
  const { host, room, tables, join } = fixture(t);
  const other = join('B');
  host.call('player_ready');
  host.close();
  assert.equal(room.host, other);
  tables.sweep(room.players.get(host).disconnectedAt + 60_000);
  assert.equal(room.readyPlayers.size, 0);
  assert.equal(room.phase, 'lobby');
  assert.equal(tables.list()[0].playerCount, 1);
  const newcomer = join('C');
  assert.equal(room.players.get(newcomer).index, 0);
  assert.equal(newcomer.last('room_joined').players.find(p => p.index === 0).ready, false);
});

test('in-game timeout preserves cards, clears both ballots and allows an explicit replacement', t => {
  const { host, room, tables, join, connect } = fixture(t);
  const b = join('B'), c = join('C');
  for (const ws of [host, b, c]) ws.call('player_ready');
  host.call('start_game');
  c.call('game_move', { action: 'continue_vote', vote: 'yes' });
  const hand = structuredClone(room.state.hands[2]);
  const token = c.token;
  c.close();
  const at = room.players.get(c).disconnectedAt;
  assert.equal(tables.paused(room), true);
  tables.sweep(at + 119_999);
  assert.equal(room.players.size, 3);
  // A pending vote cannot accidentally follow a seat into a later hand.
  room.votes.add(0);
  tables.sweep(at + 180_000);
  assert.equal(room.players.size, 2);
  assert.equal(room.votes.size, 0);
  assert.equal(room.state.continueVoting.continueYesVotes, 0);
  assert.ok(tables.paused(room));
  assert.equal(tables.list()[0].canJoin, true);
  const stale = connect();
  stale.call('join_room', {roomId: room.id, identityToken: token, resumeOnly: true});
  assert.equal(stale.last('error').code, 'SEAT_EXPIRED');
  assert.equal(room.players.size, 2);
  const newcomer = join('D');
  const view = newcomer.last('room_joined');
  assert.equal(view.playerIndex, 2);
  assert.deepEqual(view.state.hands[2], hand);
  assert.ok(view.state.hands[0].every(card => card === null));
  assert.equal(view.paused, false);
  assert.equal(view.state.board.continueVoting.votes[2], null);
});

test('restart trims expired offline seats without renewing new ones, even in a private room', t => {
  const { host, join, tables, file, start } = fixture(t);
  const b = join('B');
  host.call('set_private', { isPrivate: true });
  host.close();
  b.close();
  const snapshot = tables.store.load();
  const players = snapshot.rooms[0].players;
  players[0].disconnectedAt -= 300_000;
  const deadline = players[1].disconnectedAt;
  fs.writeFileSync(file, JSON.stringify(snapshot));
  const resumed = start();
  assert.equal(resumed.store.load().rooms[0].players.length, 1);
  assert.equal(resumed.store.load().rooms[0].players[0].disconnectedAt, deadline);
  const again = start();
  again.sweep(deadline + again.presence.waitingMs);
  assert.equal(again.store.load().rooms.length, 0);
  assert.equal(again.store.load().identities.length, 2);
  assert.equal(start().rooms.size, 0);
});

test('unclean crash timestamps are checkpointed once, and all-offline playing tables expire in one batch', t => {
  const { host, join, tables, start, room } = fixture(t);
  for (const ws of [host, join('B'), join('C')]) ws.call('player_ready');
  host.call('start_game');
  assert.equal(tables.store.load().rooms[0].players[0].disconnectedAt, null);
  const recovered = start();
  const seats = recovered.store.load().rooms[0].players;
  const at = seats[0].disconnectedAt;
  assert.ok(at > 0 && seats.every(p => p.disconnectedAt === at));
  assert.equal(start().store.load().rooms[0].players[0].disconnectedAt, at);
  const writes = recovered.store.writes;
  recovered.sweep(at + recovered.presence.playingMs);
  assert.equal(recovered.rooms.has(room.id), false);
  assert.equal(recovered.store.writes, writes + 1);
  recovered.sweep(at + 600_000);
  assert.equal(recovered.store.writes, writes + 1);
});

test('simultaneous heartbeat losses publish one consistent deadline for every offline seat', t => {
  const { host, room, join, connect, tables } = fixture(t);
  const players = [host, join('B'), join('C')];
  for (const player of players) player.call('player_ready', {ready:true});
  host.call('start_game');
  const watcher = connect();
  watcher.call('watch_room', {roomId:room.id});
  for (const player of players) player.readyState = 3;
  tables.disconnect(host);
  const message = watcher.last('player_left');
  assert.ok(message.paused);
  const times = new Set();
  for (const seat of message.players) {
    assert.equal(seat.online, false);
    assert.equal(seat.expiresAt - seat.disconnectedAt, 180000);
    times.add(seat.disconnectedAt);
  }
  assert.equal(times.size, 1);
  const writes = tables.store.writes;
  for (const player of players) tables.disconnect(player);
  assert.equal(tables.store.writes, writes);
  assert.equal(watcher.inbox.filter(m => m.type === 'player_left').length, 1);
  tables.sweep(message.players[0].expiresAt);
  assert.equal(tables.rooms.size, 0);
  assert.equal(watcher.last('room_dissolved').reason, 'expired');
});

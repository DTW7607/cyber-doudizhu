'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { service, sleep } = require('./helpers/service');
const { verify } = require('../scripts/verify-migration');

async function setup(t, env = {}) {
  const s = await service({ env });
  t.after(() => s.close());
  s.directory = async () => (await (await fetch(s.origin + '/api/rooms')).json()).rooms;
  return s;
}

async function empty(s, options = {}) {
  const creator = await s.client();
  assert.ok((await creator.call('create_room', { game:'doudizhu', options })).ok);
  const created = await creator.wait('room_created');
  assert.ok(created.spectator && created.autoStart && created.canCloseEmpty);
  assert.equal(created.playerIndex, -1);
  assert.equal(created.identityToken, undefined);
  assert.equal(created.resumeToken, undefined);
  assert.deepEqual(created.players, []);
  assert.ok(created.openingToken);
  return { creator, roomId:created.roomId, openingToken:created.openingToken };
}

test('default creation reserves no seat or identity; three independent ready players start while the creator watches', async t => {
  const s = await setup(t);
  const lobby = await s.client();
  await lobby.call('subscribe_rooms');
  const { creator, roomId, openingToken } = await empty(s, {totalRounds:1});
  const entry = (await lobby.wait('room_list', m => m.rooms.length)).rooms[0];
  assert.equal(entry.roomId, roomId);
  assert.equal(entry.playerCount, 0);
  assert.equal(entry.hostName, '');
  assert.ok(entry.autoStart && entry.canJoin);
  assert.ok(entry.seats.every(p => p.vacant && !p.online));
  assert.deepEqual(await s.directory(), [entry]);
  assert.deepEqual(s.snapshot().identities, []);
  assert.deepEqual(s.snapshot().rooms[0].players, []);
  assert.ok(!JSON.stringify(entry).includes(openingToken));
  for (const type of ['identify','join_room','player_ready','start_game','game_move','set_option']) {
    assert.equal((await creator.call(type, {roomId, guest:true, ready:true})).code, 'SPECTATOR_READ_ONLY');
  }
  const players = await Promise.all([s.client(),s.client(),s.client()]);
  for (const [i, p] of players.entries()) {
    assert.ok((await p.call('join_room', {roomId, name:'选手' + i})).ok);
    const joined = await p.wait('room_joined');
    assert.equal(joined.playerIndex, i);
    assert.equal(joined.players.find(p => p.index === i).isHost, i === 0);
    assert.ok(joined.autoStart);
    assert.ok(!JSON.stringify(joined).includes(openingToken));
    if (i < 2) assert.ok((await p.call('player_ready', {ready:true})).ok);
  }
  assert.equal(s.snapshot().rooms[0].opening, undefined);
  assert.equal(s.snapshot().rooms[0].state, null);
  const full = await creator.wait('room_update', m => m.players.length === 3);
  assert.ok(full.spectator && !full.canCloseEmpty);
  assert.equal(s.snapshot().identities.length, 3);
  assert.equal((await lobby.call('join_room', {roomId,guest:true})).code, 'GAME_STARTED');
  assert.ok((await players[2].call('player_ready', {ready:true})).ok);
  const game = await creator.wait('game_started');
  assert.equal(game.state.phase, 'bidding');
  assert.ok(game.spectator && !game.yourTurn && game.state.bottomCards.every(c => c === null));
  assert.ok(game.state.hands.every(h => h.length === 17 && h.every(c => c === null)));
  for (const [i, player] of players.entries()) {
    const view = await player.wait('game_started');
    assert.ok(view.state.hands[i].every(c => c.id));
    assert.ok(view.state.hands.every((h,j) => i === j || h.every(c => c === null)));
  }
  assert.ok((await creator.call('leave_room')).ok);
  assert.equal(s.snapshot().rooms[0].players.length, 3);
  assert.ok((await players[game.state.currentPlayer].call('game_move',{score:3})).ok);
  for (const p of players) await p.call('leave_room');
  assert.deepEqual(s.snapshot().rooms, []);
});

test('an empty private table survives refresh and restart only for its original opening, then closes explicitly', async t => {
  const s = await setup(t);
  const { creator, roomId, openingToken } = await empty(s, {isPrivate:true,bidMode:'rob'});
  assert.deepEqual(await s.directory(), []);
  const observer = await s.client();
  await observer.call('watch_room', {roomId});
  const seen = await observer.wait('room_watched');
  assert.equal(seen.canCloseEmpty, false);
  assert.ok(!JSON.stringify(seen).includes(openingToken));
  await observer.call('leave_room');
  assert.equal(s.snapshot().rooms.length, 1);
  const reload = await s.client();
  await reload.call('watch_room', {roomId,openingToken});
  const view = await reload.wait('room_watched');
  assert.ok(view.canCloseEmpty && view.options.bidMode === 'rob');
  await creator.call('leave_room');
  assert.equal(s.snapshot().rooms.length, 1);
  assert.equal((await verify(s.file)).rooms, 1);
  await s.stop();
  const at = s.snapshot().rooms[0].opening.disconnectedAt;
  assert.ok(at);
  await s.start();
  assert.equal(s.snapshot().rooms[0].opening.disconnectedAt, at);
  const back = await s.client();
  await back.call('watch_room', {roomId,openingToken});
  assert.ok((await back.wait('room_watched')).canCloseEmpty);
  assert.equal(s.snapshot().rooms[0].opening.disconnectedAt, null);
  await back.call('leave_room');
  assert.deepEqual(s.snapshot().rooms, []);
  assert.deepEqual(s.snapshot().identities, []);
});

test('opening presence keeps an empty table joinable; spectators cannot keep an abandoned one alive', async t => {
  const s = await setup(t, {GAMENEST_WAITING_GRACE_MS:'650'});
  const { creator, roomId, openingToken } = await empty(s);
  const observer = await s.client();
  await observer.call('watch_room', {roomId});
  await sleep(720);
  assert.equal((await s.directory()).length, 1);
  creator.ws.terminate();
  await observer.wait('room_update', m => m.emptyExpiresAt);
  assert.deepEqual(await s.directory(), []);
  const back = await s.client();
  await back.call('watch_room', {roomId,openingToken});
  assert.ok((await back.wait('room_watched')).canCloseEmpty);
  assert.equal((await s.directory()).length, 1);
  back.ws.terminate();
  await observer.wait('room_update', m => m.emptyExpiresAt);
  const ended = await observer.wait('room_dissolved');
  assert.equal(ended.reason, 'expired');
  assert.equal(s.snapshot().rooms.length, 0);
  assert.equal((await observer.call('watch_room',{roomId,openingToken})).code, 'ROOM_NOT_FOUND');
});

test('the first occupant ends empty-table ownership; readiness waits for reconnect and cannot double-deal', async t => {
  const s = await setup(t);
  const { creator, roomId } = await empty(s);
  const [a,b,c] = await Promise.all([s.client(),s.client(),s.client()]);
  await a.call('join_room', {roomId,guest:true});
  const original = await a.wait('room_joined');
  await a.call('player_ready', {ready:true});
  a.ws.terminate();
  await creator.wait('player_left');
  for (const p of [b,c]) {
    await p.call('join_room', {roomId,guest:true});
    await p.call('player_ready', {ready:true});
  }
  assert.equal(s.snapshot().rooms[0].state, null);
  assert.equal((await verify(s.file)).resumed, 3);
  const rejoin = await s.client();
  await rejoin.call('join_room', {roomId,identityToken:original.identityToken, resumeToken:original.resumeToken, resumeOnly:true});
  const game = await creator.wait('game_started');
  const table = s.snapshot().rooms[0];
  assert.equal(game.state.revision, 1);
  assert.equal((await c.call('player_ready',{ready:true})).code, 'GAME_STARTED');
  assert.deepEqual(s.snapshot().rooms[0], table);
  for (const p of [rejoin,b,c]) await p.call('leave_room');
  assert.equal((await creator.wait('room_dissolved')).reason, 'empty');
  assert.deepEqual(s.snapshot().rooms, []);
});

test('invalid creation never allocates a player, malformed flags cannot silently take a seat', async t => {
  const s = await setup(t);
  const a = await s.client();
  for (const bad of [{takeSeat:'true'}, {options:{totalRounds:0}}, {options:{mode:'practice'}}, {options:{bidMode:'other'}}]) {
    assert.equal((await a.call('create_room', {game:'doudizhu',guest:true,...bad})).code, 'OPTION_INVALID');
  }
  assert.deepEqual(s.snapshot().identities, []);
  assert.deepEqual(s.snapshot().rooms, []);
  await a.call('identify',{name:'已有昵称'});
  const profile = s.snapshot().identities;
  await a.call('create_room',{game:'doudizhu',takeSeat:false});
  const room = await a.wait('room_created');
  assert.ok(room.spectator && room.canCloseEmpty);
  assert.deepEqual(s.snapshot().identities,profile);
  assert.deepEqual(s.snapshot().rooms[0].players, []);
});

test('a pending table has one opener; the last player leaving wins over any former opener connection', async t => {
  const s = await setup(t);
  const a = await s.client(), b = await s.client(), p = await s.client();
  const create = () => a.call('create_room',{game:'doudizhu'},'once');
  assert.ok((await create()).ok);
  const {roomId, openingToken} = await a.wait('room_created');
  assert.ok((await create()).ok);
  assert.equal((await s.directory()).length, 1);
  await b.call('watch_room',{roomId, openingToken:'wrong'});
  assert.equal((await b.wait('room_watched')).canCloseEmpty, false);
  await b.call('leave_room');
  assert.equal((await s.directory()).length, 1);
  await p.call('join_room',{roomId,guest:true});
  await b.call('watch_room',{roomId, openingToken});
  assert.equal((await b.wait('room_watched')).canCloseEmpty, false);
  await a.call('leave_room');
  await b.call('leave_room');
  assert.equal((await s.directory())[0].playerCount, 1);
  await p.call('leave_room');
  assert.deepEqual(s.snapshot().rooms, []);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { service } = require('./helpers/service');
const { validate } = require('../runtime/state-store');
const { startMatch } = require('../runtime/match');
const { verify } = require('../scripts/verify-migration');

async function setup(t, snapshot) {
  const s = await service({ snapshot });
  t.after(() => s.close());
  return s;
}

test('only independently connected players can fill seats or start a table', async t => {
  const s = await setup(t);
  const a = await s.client();
  const create = options => a.call('create_room', { takeSeat:true, guest:true, game:'doudizhu', options });
  assert.equal((await create({mode:'practice'})).code, 'OPTION_INVALID');
  assert.equal((await create({difficulty:'hard'})).code, 'OPTION_INVALID');
  assert.equal((await fetch(s.origin + '/api/exhibition')).status, 404);
  assert.deepEqual(s.snapshot().identities, []);
  assert.deepEqual(s.snapshot().rooms, []);
  assert.ok((await create({totalRounds:1})).ok);
  const {roomId, players, state} = await a.wait('room_created');
  assert.equal(players.length, 1);
  assert.ok(players[0].isHost);
  assert.equal(state, null);
  assert.equal((await a.call('add_bot', {index:1, difficulty:'normal'})).code, 'ACTION_DISABLED');
  assert.equal((await a.call('remove_bot', {index:1})).code, 'ACTION_DISABLED');
  assert.equal((await a.call('set_option', {key:'difficulty',value:'easy'})).code, 'OPTION_INVALID');
  const start = () => a.call('start_game', {ready:true});
  assert.equal((await start()).code, 'PLAYERS_REQUIRED');
  const list = async () => (await (await fetch(s.origin + '/api/rooms')).json()).rooms;
  const [entry] = await list();
  assert.equal(entry.playerCount, 1);
  assert.deepEqual(entry.seats.map(p => p.vacant), [false, true, true]);
  assert.equal(entry.botSeats, undefined);

  const join = async () => {
    const p = await s.client();
    assert.ok((await p.call('join_room', {roomId, guest:true})).ok);
    await p.wait('room_joined');
    return p;
  };
  const b = await join();
  assert.equal((await start()).code, 'PLAYERS_REQUIRED');
  const c = await join();
  assert.equal((await start()).code, 'READY_REQUIRED');
  assert.ok((await b.call('player_ready', {ready:true})).ok);
  assert.equal((await start()).code, 'READY_REQUIRED');
  assert.ok((await c.call('player_ready', {ready:true})).ok);
  assert.ok((await start()).ok);
  const seats = [a,b,c];
  const startView = await a.wait('game_started');
  const turn = startView.state.currentPlayer;
  assert.ok(startView.players.every(p => p.online && p.ready && !p.isBot));
  assert.equal(s.snapshot().rooms[0].bots, undefined);
  assert.equal((await seats[(turn+1)%3].call('game_move', {score:3})).code, 'ddz_not_your_bid');
  assert.ok((await seats[turn].call('game_move', {score:3})).ok);
  const hand = s.snapshot().rooms[0].state;
  assert.equal(hand.phase, 'playing');
  assert.equal(hand.currentPlayer, turn);
  assert.equal(hand.actions.length, 1);
  const vote = {action:'continue_vote',vote:'yes'};
  for (const p of [a,b]) assert.ok((await p.call('game_move', vote)).ok);
  const after = s.snapshot().rooms[0].state;
  assert.equal(after.continueVoting.continueYesVotes, 2);
  assert.equal(after.totalRounds, 1);
  assert.deepEqual(after.hands, hand.hands);
  assert.ok((await c.call('game_move', vote)).ok);
  assert.equal(s.snapshot().rooms[0].state.totalRounds, 4);
  for (const p of seats) assert.ok((await p.call('leave_room')).ok);
  assert.deepEqual(await list(), []);
  assert.deepEqual(s.snapshot().rooms, []);
});

function legacySnapshot() {
  const options = { mode:'practice', difficulty:'normal', bidMode:'score', totalRounds:1, isPrivate:true };
  const state = startMatch(options);
  state._hasBots = true;
  state._realPlayerCount = 1;
  state.continueVoting = {votes:['yes','yes',null], totalPlayers:3, continueYesVotes:2, continueNoVotes:0};
  state.board.continueVoting = structuredClone(state.continueVoting);
  const room = {
    id:'TEST', game:'doudizhu', maxPlayers:3, phase:'playing', revision:5, createdAt:1, isPrivate:true,
    players:[{index:0, identityId:'host', name:'Host', resumeToken:'seat', disconnectedAt:null}],
    bots:[{index:1, difficulty:'normal'}, {index:2, difficulty:'normal'}],
    readyPlayers:[0,1,2], hostIndex:0, options, state,
  };
  return {version:1, identities:[['token',{id:'host',name:'Host'}]], rooms:[room]};
}

test('legacy seats become ordinary vacancies without acting, losing hands or exposing a private table', async t => {
  const snapshot = legacySnapshot();
  const input = snapshot.rooms[0];
  assert.throws(() => validate({ ...snapshot, rooms:[{...input, bots:[{index:0, difficulty:'easy'}]}] }), /opponent/);
  const s = await setup(t, snapshot);
  const [saved] = s.snapshot().rooms;
  assert.equal(saved.bots, undefined);
  assert.equal(saved.options.mode, undefined);
  assert.equal(saved.state._options.difficulty, undefined);
  assert.equal(saved.state._hasBots, false);
  assert.deepEqual(saved.readyPlayers, [0]);
  assert.deepEqual(saved.state.continueVoting.votes, ['yes', null, null]);
  assert.equal(saved.state.continueVoting.continueYesVotes, 1);
  assert.deepEqual(saved.state.board.continueVoting, saved.state.continueVoting);
  assert.deepEqual(saved.state.hands, input.state.hands);
  assert.equal(saved.state.currentPlayer, input.state.currentPlayer);
  const roomId = saved.id;
  const a = await s.client();
  assert.ok((await a.call('join_room', {roomId,identityToken:'token',resumeOnly:true,resumeToken:'seat'})).ok);
  const joined = await a.wait('room_joined');
  assert.ok(joined.paused);
  assert.deepEqual(joined.players.map(p => p.vacant), [false,true,true]);
  assert.deepEqual((await (await fetch(s.origin + '/api/rooms')).json()).rooms, []);
  assert.equal((await a.call('game_move',{score:3})).code, 'GAME_PAUSED');
  for (const index of [1,2]) {
    const p = await s.client();
    assert.ok((await p.call('identify', {guest:true})).ok);
    assert.equal((await p.call('join_room', {roomId,acceptVacancy:false})).code, 'CONFIRM_VACANCY');
    assert.ok((await p.call('join_room', {roomId,acceptVacancy:true})).ok);
    const view = await p.wait('room_joined');
    assert.equal(view.playerIndex, index);
    assert.equal(view.paused, index !== 2);
    assert.deepEqual(view.state.hands[index], input.state.hands[index]);
    assert.ok(view.state.hands[0].every(card => card === null));
    assert.equal(view.state.revision, input.revision);
  }
  assert.equal(s.snapshot().rooms[0].players.length, 3);
  assert.deepEqual(s.snapshot().rooms[0].state, saved.state);
});

test('migration checks legacy, expired and empty tables on a disposable copy only', async t => {
  const s = await setup(t);
  const source = legacySnapshot();
  source.identities.push(['token2', {id:'old', name:'Old'}]);
  const waiting = {id:'OLD1',game:'doudizhu',phase:'lobby',hostIndex:0,options:{},state:null,
    players:[{index:0,identityId:'old',name:'Old',disconnectedAt:1}]};
  source.rooms.push(waiting, {...waiting,id:'OLD0',players:[]});
  const file = s.dir + '/fixture.json';
  fs.writeFileSync(file, JSON.stringify(source));
  const result = await verify(file);
  assert.equal(result.rooms, 1);
  assert.equal(result.resumed, 1);
  assert.equal(result.closed, 2);
  assert.equal(result.released, 1);
  assert.equal(result.vacated, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), source);
});

test('a stale return or restart cannot erase current ready confirmations or bypass them', async t => {
  const s = await setup(t);
  const host = await s.client();
  await host.call('create_room', {takeSeat:true,game:'doudizhu',guest:true});
  const {roomId} = await host.wait('room_created');
  const other = await s.client(), last = await s.client();
  for (const p of [other, last]) await p.call('join_room', {roomId,guest:true});
  for (const p of [other, last]) await p.call('player_ready', {ready:true});
  await s.stop();
  const previous = s.snapshot();
  const table = previous.rooms[0];
  table.state = startMatch(table.options);
  table.state.phase = 'over';
  table.state.winner = -2;
  table.phase = 'playing';
  fs.writeFileSync(s.file, JSON.stringify(previous));
  await s.start();
  const seats = [];
  for (const p of table.players) {
    const client = await s.client();
    const [identityToken] = previous.identities.find(([,user]) => user.id === p.identityId);
    assert.ok((await client.call('join_room', {roomId,identityToken,resumeOnly:true})).ok);
    seats.push(client);
  }
  const [a,b,c] = seats;
  assert.ok((await a.call('return_to_room')).ok);
  await b.call('player_ready',{ready:true});
  const ready = s.snapshot().rooms[0];
  assert.deepEqual(ready.readyPlayers, [1]);
  await c.call('return_to_room');
  assert.deepEqual(s.snapshot().rooms[0].readyPlayers, [1]);
  assert.equal((await a.call('game_restart')).ok, false);
  assert.equal((await c.call('request_restart')).ok, false);
  assert.equal((await a.call('start_game', {ready:true})).code, 'READY_REQUIRED');
  assert.deepEqual(s.snapshot().rooms[0], ready);
  await c.call('player_ready',{ready:true});
  assert.ok((await a.call('start_game',{ready:true})).ok);
});

for (const bidMode of ['score', 'rob']) test('empty input cannot pass a bid in ' + bidMode + ' mode', async t => {
  const s = await setup(t);
  const players = await Promise.all([s.client(), s.client(), s.client()]);
  await players[0].call('create_room', {takeSeat:true,game:'doudizhu',guest:true,options:{bidMode}});
  const {roomId} = await players[0].wait('room_created');
  for (const p of players.slice(1)) {
    await p.call('join_room',{roomId,guest:true});
    await p.call('player_ready',{ready:true});
  }
  await players[0].call('start_game',{ready:true});
  const before = s.snapshot().rooms[0];
  const actor = players[before.state.currentPlayer];
  for (const data of [{}, null]) {
    assert.equal((await actor.call('game_move', data)).ok, false);
    assert.deepEqual(s.snapshot().rooms[0], before);
  }
  assert.ok((await actor.call('game_move', {pass:true})).ok);
  assert.equal(s.snapshot().rooms[0].revision, before.revision + 1);
});

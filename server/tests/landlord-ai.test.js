'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { service, sleep } = require('./helpers/service');
const match = require('../runtime/match');
const { validate } = require('../runtime/state-store');
const { createBot } = require('../bots/doudizhu');

async function setup(t, env) {
  const s = await service({ env });
  t.after(() => s.close());
  const me = await s.client();
  await me.call('identify', { guest: true });
  const identity = await me.wait('identified');
  assert.match(identity.name, /^牌友[A-F0-9]{6}$/);
  return { s, me, identity };
}

function masked(view, seat) {
  view.hands.forEach((hand, index) => {
    if (index === seat) assert.ok(hand.every(Boolean));
    else assert.ok(hand.every(c => c === null));
  });
  if (view.phase === 'bidding') assert.ok(view.bottomCards.every(c => c === null));
}

test('one-click practice is private, uses ordinary moves and completes without manual AI management', async t => {
  const {s, me} = await setup(t, { TEST_BOT_MS: '6' });
  const options = { mode: 'practice', difficulty: 'hard', bidMode: 'score' };
  assert.equal((await me.call('create_room', {game:'doudizhu',options})).ok, true);
  const room = await me.wait('room_created');
  assert.equal(room.phase, 'playing');
  assert.equal(room.options.totalRounds, 1);
  assert.equal(room.isPrivate, true);
  assert.equal(room.players.filter(p => p.isBot && p.ready && !p.isHost).length, 2);
  assert.equal(s.snapshot().identities.length, 1);
  assert.deepEqual((await (await fetch(s.origin + '/api/rooms')).json()).rooms, []);
  const watcher = await s.client();
  await watcher.call('watch_room', {roomId: room.roomId});
  masked((await watcher.wait('room_watched')).state, -1);
  const bot = createBot(room.playerIndex);
  let over;
  for (let turn = 0; turn < 150; turn++) {
    const {state, yourTurn} = await me.wait('game_state');
    masked(state, 0);
    masked(state.board, 0);
    if (state.phase === 'over') { over = state; break; }
    if (yourTurn) {
      const data = bot.getMove(state);
      const result = await me.call('game_move', { ...data, expectedRevision: state.revision });
      assert.ok(result.ok, result.message);
    }
  }
  assert.ok(over);
  assert.equal(over.roundHistory.length, 1);
  assert.equal(over.cumulativeScore.reduce((x,y) => x + y, 0), 0);
  assert.ok(over.actions.some(a => a.kind === 'play'));
  const publicEnd = await watcher.wait('game_state', m => m.state.phase === 'over');
  masked(publicEnd.state, -1);
  assert.equal((await me.call('game_restart')).ok, true);
  const next = await me.wait('game_started');
  assert.deepEqual(next.state.cumulativeScore, over.cumulativeScore);
  assert.deepEqual(next.state.actions, []);
  await me.call('leave_room');
  await watcher.wait('room_dissolved');
  await sleep(25);
  assert.deepEqual(s.snapshot().rooms, [], 'local opponents never sustain a room');
});

test('bot timer stops during disconnect, survives recovery and never holds a table open by itself', async t => {
  const {s, me, identity} = await setup(t, { TEST_BOT_MS: '400', GAMENEST_PLAYING_GRACE_MS: '2300' });
  const options = { mode: 'practice', difficulty: 'easy', bidMode: 'rob' };
  await me.call('create_room', {game:'doudizhu',options});
  const room = await me.wait('room_created');
  if (room.state.currentPlayer === 0) await me.call('game_move', {call:true});
  const watcher = await s.client();
  await watcher.call('watch_room', {roomId:room.roomId});
  me.ws.terminate();
  const pause = await watcher.wait('game_state', m => m.paused);
  assert.notEqual(pause.state.currentPlayer, 0);
  await sleep(500);
  const saved = s.snapshot();
  assert.equal(saved.rooms[0].revision, pause.state.revision);
  assert.equal(saved.rooms[0].bots.length, 2);
  assert.throws(() => validate({ ...saved, rooms:[{...saved.rooms[0], bots:[{index:0, difficulty:'easy'}]}] }), /opponent/);
  await s.stop();
  await s.start();
  const reconnect = await s.client();
  await reconnect.call('join_room', { roomId: room.roomId, identityToken: identity.identityToken, resumeOnly: true });
  const resumed = await reconnect.wait('room_joined');
  assert.deepEqual(resumed.state.hands[0], saved.rooms[0].state.hands[0]);
  assert.equal(resumed.players[1].difficulty, 'easy');
  await reconnect.wait('game_state', m => m.state.revision > pause.state.revision);
  const view = await s.client();
  await view.call('watch_room', {roomId: room.roomId});
  reconnect.ws.terminate();
  assert.equal((await view.wait('room_dissolved')).reason, 'expired');
  assert.deepEqual(s.snapshot().rooms, []);
});

test('a host can fill vacancies with AI only by choice, with no replacement of a reserved seat', async t => {
  const {s, me} = await setup(t);
  const other = await s.client();
  await other.call('identify', {guest:true});
  await me.call('create_room', {game:'doudizhu'});
  const {roomId} = await me.wait('room_created');
  await other.call('join_room', {roomId});
  assert.equal((await other.call('add_bot', {index:2})).code, 'HOST_ONLY');
  assert.equal((await me.call('remove_bot', {index:1})).code, 'ACTION_DISABLED');
  assert.equal((await me.call('add_bot', {index:2, difficulty:'wrong'})).code, 'OPTION_INVALID');
  assert.ok((await me.call('add_bot', {index:2})).ok);
  const listing = (await (await fetch(s.origin+'/api/rooms')).json()).rooms[0];
  assert.equal(listing.humanCount, 2);
  assert.deepEqual(listing.botSeats, [2]);
  assert.equal(listing.canJoin, false);
  await me.call('remove_bot', {index:2});
  assert.equal(s.snapshot().rooms[0].bots, undefined);
  await me.call('add_bot', {index:2});
  assert.equal((await me.call('start_game', {ready:true})).code, 'READY_REQUIRED');
  await other.call('player_ready', {ready:true});
  assert.equal((await me.call('start_game', {ready:true})).ok, true);
  other.ws.terminate();
  await me.wait('game_state', m => m.paused);
  assert.equal((await me.call('add_bot', {index:1})).code, 'SEAT_TAKEN');
  const seat = await s.client();
  await seat.call('join_room', {roomId, name: (await other.wait('identified')).name});
  await seat.call('leave_room');
  const oldHand = s.snapshot().rooms[0].state.hands[1];
  assert.ok((await me.call('add_bot', {index:1, difficulty:'hard'})).ok);
  assert.deepEqual(s.snapshot().rooms[0].state.hands[1], oldHand);
  assert.ok((await me.wait('game_state', m => !m.paused && m.players[1].isBot)).players[1].ready);
  assert.equal((await me.call('remove_bot', {index:1})).code, 'GAME_STARTED');
  await me.call('leave_room');
  assert.equal(s.snapshot().rooms.length, 0);
});

test('exhibitions contain only public frames, need no login, write nothing and have a scored ending', async t => {
  const s = await service();
  t.after(() => s.close());
  const response = await fetch(s.origin + '/api/exhibition');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const {players,frames} = await response.json();
  assert.equal(players.length, 3);
  assert.ok(players.every(p => p.isBot));
  assert.equal(frames[0].phase, 'bidding');
  for (const frame of frames) {
    masked(frame, -1);
    assert.ok(!frame.board && !frame._options && !frame.actions);
  }
  assert.equal(frames.at(-1).phase, 'over');
  assert.ok(frames.at(-1).roundSettled);
  assert.equal(fs.existsSync(s.file), false);
  assert.deepEqual((await (await fetch(s.origin+'/api/rooms')).json()).rooms, []);
});

test('all difficulties and both bidding modes finish with legal, zero-sum hands', () => {
  for (const difficulty of match.levels) for (const bidMode of ['score', 'rob']) {
    const players = [0,1,2].map(i => match.createOpponent(i, difficulty));
    for (let round = 0; round < 15; round++) {
      const state = match.startMatch({bidMode, totalRounds: 1}, 0);
      for (let n = 0; n < 300 && state.phase !== 'over'; n++) {
        const i = state.currentPlayer;
        const move = match.opponentMove(state, players[i]);
        assert.equal(match.move(state, i, move), null);
      }
      assert.equal(state.phase, 'over');
      assert.equal(state.cumulativeScore.reduce((x,y) => x + y, 0), 0);
    }
  }
});

test('only a local opponent falls back to legal moves when a strategy rejects a turn', () => {
  const state = match.startMatch({ bidMode: 'score', totalRounds: 1 }, 0);
  const index = state.currentPlayer;
  const opponent = match.createOpponent(index);
  assert.equal(match.move(state, index, { score: 3 }), null);
  assert.equal(match.takeOpponentTurn(state, opponent, () => ({ cards: ['bad'] })), null);
  assert.equal(state.lastPlay.cards.length, 1);
  assert.equal(match.takeOpponentTurn(state, match.createOpponent(state.currentPlayer), () => null), null);
  assert.equal(state.passStreak, 1);
});

test('migration check resumes living tables and drops expired and empty ones on a private copy', async t => {
  const { verify } = require('../scripts/verify-migration');
  const { s, me } = await setup(t, { TEST_BOT_MS: '600000' });
  await me.call('create_room', {game:'doudizhu',options:{mode:'practice'}});
  const other = await s.client();
  await other.call('create_room', {name:'旧玩家',game:'doudizhu'});
  await s.stop();
  const source = s.snapshot();
  source.rooms[1].players[0].disconnectedAt = 1;
  source.rooms.push({...source.rooms[1], id:'OLD0', players:[]});
  const file = s.dir + '/fixture.json';
  fs.writeFileSync(file, JSON.stringify(source));
  const result = await verify(file);
  assert.equal(result.rooms, 1);
  assert.equal(result.resumed, 1);
  assert.equal(result.closed, 2);
  assert.equal(result.released, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), source);
});

'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {harness, until} = require('./helpers/page');

test('spectator page renders three hidden hands, public cards, scores and reconnects without identity', async t => {
  const {server, page} = await harness(t);
  const players = [];
  for (const name of ['UI-A','UI-B','UI-C']) {
    const player = await server.client();
    await player.call('identify', {name});
    players.push(player);
  }
  await players[0].call('create_room', {takeSeat:true,game:'doudizhu'});
  const {roomId} = await players[0].wait('room_created');
  for (const p of players.slice(1)) await p.call('join_room', {roomId});
  const {w, $, find, sockets} = await page('/watch.html?room=' + roomId);
  const count = selector => w.document.querySelectorAll(selector).length;
  await until(() => count('.gn-wait-seat') === 3);
  assert.equal($('watchWaiting').hidden, false);
  for (const p of players) await p.call('player_ready', {ready:true});
  await players[0].call('start_game');
  await until(() => count('#ddzHand .pc-back') === 17);
  assert.equal(count('#ddzOpponents .ddz-seat'), 2);
  assert.ok($('ddzSelfSeat'));
  assert.equal(count('#ddzHand [data-id], #ddzActions button, #ddzVotePanel button'), 0);
  const actor = server.snapshot().rooms[0].state.currentPlayer;
  await players[actor].call('game_move', {score:3});
  const card = server.snapshot().rooms[0].state.hands[actor][0];
  await players[actor].call('game_move', {cards:[card.id]});
  await until(() => count('.ddz-last-play .pc-card') === 1);
  assert.match(find('.ddz-last-play').textContent, new RegExp(card.rank));
  for (let i=0; i<3; i++) {
    $('watchSeat').value = String(i);
    $('watchSeat').dispatchEvent(new w.Event('change'));
    assert.equal(count('#ddzHand .pc-back'), server.snapshot().rooms[0].state.hands[i].length);
    assert.equal(count('#ddzHand [data-id], #ddzHand button, #ddzActions button, #ddzVotePanel button'), 0);
  }
  sockets[0].close();
  await until(() => sockets.length === 2 && $('watchStatus').textContent === '已连接');
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
  assert.equal(server.snapshot().identities.length, 3);
  assert.equal(server.snapshot().rooms[0].players.length, 3);
});

test('old demo links open the live directory without creating a seat, match or identity', async t => {
  const {server, page} = await harness(t);
  const {w, $, find, sockets} = await page('/watch.html?demo=1');
  await until(() => find('#roomsList .empty strong'));
  assert.equal(sockets.length, 1);
  assert.equal($('watchRoom').hidden, true);
  assert.equal($('playback'), null);
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
  assert.equal(fs.existsSync(server.file), false);
  const a = await server.client();
  assert.ok((await a.call('create_room',{takeSeat:true,game:'doudizhu',guest:true})).ok);
  const {roomId} = await a.wait('room_created');
  await until(() => find('.room-row'));
  assert.ok(find('#watch-' + roomId));
  assert.equal(find('[data-join]'), null);
  assert.equal(server.snapshot().identities.length, 1);
});

test('watching a reserved table displays expiry and returns to a live directory when it closes', async t => {
  const {server, page} = await harness(t, {GAMENEST_WAITING_GRACE_MS:'450'});
  const host = await server.client();
  await host.call('create_room', {takeSeat:true,name:'Observer test', game:'doudizhu'});
  const {roomId} = await host.wait('room_created');
  const p = await page('/watch.html');
  await until(() => p.find('.room-row'));
  p.$('watchCode').value = roomId;
  p.submit('watchForm');
  await until(() => p.find('.gn-wait-seat'));
  host.ws.terminate();
  await until(() => p.find('time[data-expire]'));
  await until(() => !p.$('watchLobby').hidden && p.find('.empty'));
  assert.match(p.$('persistentStatus').textContent, /自动关闭/);
  assert.equal(p.w.location.search, '');
  const next = await server.client();
  await next.call('create_room', {takeSeat:true,name:'Next table', game:'doudizhu'});
  await until(() => p.find('.room-row'));
  assert.equal(p.w.localStorage.length + p.w.sessionStorage.length, 0);
});

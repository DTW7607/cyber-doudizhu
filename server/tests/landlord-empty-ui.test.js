'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {harness, until, playSpringRound} = require('./helpers/page');

async function createAsWatcher(page, hidden = false) {
  const a = await page();
  a.$('openCreate').click();
  assert.ok(a.$('watchOnly').checked && !a.$('takeSeat').checked);
  assert.equal(a.$('createBtn').textContent, '开桌并观战');
  a.$('takeSeat').click();
  assert.equal(a.$('createBtn').textContent, '开桌并入座');
  a.find('#createPanel [data-close]').click();
  a.$('openCreate').click();
  assert.ok(a.$('watchOnly').checked);
  if (hidden) a.$('privateTable').click();
  a.$('roundCount').value = '1';
  let roomId;
  // JSDOM cannot navigate between documents. Carry only this tab's session
  // over to the real spectator entry point after the real create receipt.
  a.w.DDZUI.visitWatch = id => { roomId = id; };
  a.submit('createForm');
  await until(() => roomId && !a.w._gnMoveBusy, 'opening receipt');
  assert.equal(a.w.GNSession.get(), null);
  assert.equal(a.w.GNSession.getIdentity(), '');
  const session = {...a.w.sessionStorage};
  a.w.dispatchEvent(new a.w.Event('pagehide'));
  const watch = await page('/watch.html?room=' + roomId, session);
  await until(() => watch.$('watchBack').getAttribute('aria-label') === '关闭空桌');
  return {roomId, watch};
}

test('a private opening round-trips without a player and closing requires a deliberate confirmation', async t => {
  const {server, page} = await harness(t);
  const {roomId,watch} = await createAsWatcher(page, true);
  const {w, $, find, sockets} = watch;
  const count = s => w.document.querySelectorAll(s).length;
  assert.equal($('watchNumber').textContent, roomId);
  assert.equal($('watchCount').textContent, '0 / 3 人');
  assert.equal(count('.gn-wait-seat.free'), 3);
  assert.match($('watchOptions').textContent, /隐藏 · 叫分制 · 1 局/);
  assert.deepEqual((await (await fetch(server.origin + '/api/rooms')).json()).rooms, []);
  assert.deepEqual(server.snapshot().identities, []);
  const secret = server.snapshot().rooms[0].opening.token;
  const clipboard = [];
  w.navigator.clipboard = {writeText:async text => clipboard.push(text)};
  $('watchCopy').click();
  await until(() => clipboard.length === 1);
  assert.ok(clipboard[0].includes(server.origin.replace('http:', 'ws:')));
  assert.ok(clipboard[0].includes(server.origin + '/?room=' + roomId));
  assert.ok(!clipboard[0].includes(secret));
  assert.ok(!w.location.href.includes(secret));
  $('watchInvite').click();
  $('copyCode').click();
  await until(() => clipboard.length === 2);
  assert.equal(clipboard[1], roomId);
  assert.equal(find('.invite a'), null);
  find('#infoDialog [data-close]').click();
  sockets[0].terminate();
  await until(() => sockets.length === 2 && $('watchStatus').textContent === '已连接' && !$('watchWaiting').hidden);
  assert.equal($('watchBack').getAttribute('aria-label'),'关闭空桌');
  $('watchBack').click();
  find('#dialogBody [data-close]').click();
  assert.equal(server.snapshot().rooms.length,1);
  $('watchBack').click();
  $('closeOpening').click();
  await until(() => !$('watchLobby').hidden && !server.snapshot().rooms.length);
  assert.equal(w.DDZUI.openingFor(roomId), undefined);
  assert.equal(w.localStorage.length, 0);
});

test('observer creates 0/3, shares, then all three web seats including the first can ready and start on their own', async t => {
  const {server,page} = await harness(t);
  const {roomId,watch} = await createAsWatcher(page);
  const {$,find,w} = watch;
  watch.w.navigator.clipboard = { writeText: async () => { throw Error('clipboard unavailable'); } };
  $('watchCopy').click();
  await until(() => find('#watchCopyStatus textarea'));
  assert.ok(find('#watchCopyStatus textarea').value.includes('\nWebSocket '));
  const clients = await Promise.all([page(),page(),page()]);
  await until(() => clients.every(p => p.find('[data-join]')));
  assert.match(clients[0].$('roomsList').textContent,/0 \/ 3 人/);
  $('watchBack').click();
  assert.ok(find('dialog[open] #closeOpening'));
  for (const [i,p] of clients.entries()) {
    p.find('[data-join]').click();
    await until(() => !p.$('roomPanel').hidden && !p.w._gnMoveBusy);
    assert.equal(p.w.GNSession.get().playerIndex,i);
    assert.ok(!p.$('readyBtn').hidden && p.$('startGameBtn').hidden);
    await until(() => $('watchCount').textContent === (i+1) + ' / 3 人');
    assert.equal(find('dialog[open] #closeOpening'), null);
    assert.equal($('watchBack').getAttribute('aria-label'),'退出观战');
    assert.equal(w.DDZUI.openingFor(roomId), undefined);
    if (i < 2) {
      p.$('readyBtn').click();
      await until(() => !p.w._gnMoveBusy && p.$('readyBtn').textContent === '取消准备');
    }
  }
  await until(() => w.document.querySelectorAll('#watchPlayers .wait-state.ok').length === 2);
  assert.ok($('watchCopy').hidden);
  assert.ok(!find('#ddzHand'));
  assert.equal(server.snapshot().identities.length,3);
  clients[2].$('readyBtn').click();
  await until(() => find('#ddzHand .pc-back') && clients.every(p=>p.w._ddzState && !p.w._gnMoveBusy));
  assert.equal(find('#ddzHand button, #ddzActions button'),null);
  $('scoresBtn').click();
  assert.ok(find('dialog[open] .records'));
  await playSpringRound(clients, async () => {
    await until(() => find('dialog[open] .records .log p'));
    assert.match(find('.records .log').textContent, /3 分/);
    assert.ok(!find('#ddzHand [data-id]'));
  });
  await until(() => find('dialog[open] .records .log')?.children.length === 59);
  assert.match(find('.records').textContent, /地主胜/);
  const names = server.snapshot().rooms[0].players.map(p => p.name);
  for (const p of clients) {
    p.$('leaveBtn').click();
    await until(() => !p.$('hallPanel').hidden && !p.w._gnMoveBusy);
  }
  await until(() => !$('watchLobby').hidden && !$('watchSummary').hidden);
  assert.equal(server.snapshot().rooms.length, 0);
  assert.ok(names.every(name => $('summaryScores').textContent.includes(name)));
  assert.match($('summaryScores').textContent, /\+12/);
  assert.match($('summaryTitle').textContent, new RegExp(roomId));
  $('summaryRecords').click();
  assert.equal(find('dialog[open] .records .log').children.length, 59);
  assert.ok(!find('.records').textContent.includes('空位'));
  assert.equal(w.localStorage.length, 0);
});

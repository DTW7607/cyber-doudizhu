'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, until, asset } = require('./helpers/page');

async function login(p, name) {
  assert.equal(p.find('.gn-user-card'), null, 'fresh browser has no other users');
  p.$('renameBtn').click();
  p.$('identityName').value = name;
  p.submit('identityForm');
  await until(() => !p.w._gnMoveBusy && (p.w.GNSession.getIdentity() || p.$('identityError').textContent), 'identity result');
  return p;
}
async function create(p, rounds = 1) {
  p.$('openCreate').click();
  p.$('roundCount').value = String(rounds);
  p.submit('createForm');
  await until(() => !p.w._gnMoveBusy && !p.$('roomPanel').hidden, 'create table');
  return p.w.GNSession.get().roomId;
}
async function join(p, code) {
  p.$('joinCode').value = code;
  p.submit('joinForm');
  await until(() => !p.w._gnMoveBusy && !p.$('roomPanel').hidden, 'join table');
}

test('single-page identity, three humans, extension, replacement, sign-out and later login', async t => {
  const {server, page} = await harness(t);
  const failed = await login(await page(), '');
  assert.equal(failed.w.GNSession.getLoginHistory().length, 0);
  const old = await login(await page(), 'UI-A');
  const b = await login(await page(), 'UI-B');
  const c = await login(await page(), 'UI-C');
  const a = await login(await page(), 'ｕｉ－ａ');
  await until(() => old.w.sessionStorage.getItem('gn_login_blocked') === '1', 'superseded identity');
  assert.equal(old.w.GNSession.getIdentity(), '');
  assert.equal(old.$('identityPanel').hidden, false);
  assert.equal(old.w.document.querySelectorAll('.gn-user-card').length, 1);
  assert.equal(old.find('.gn-user-card').textContent, 'UI-A');
  a.$('renameBtn').click();
  a.$('identityName').value = 'UI-Renamed';
  a.submit('identityForm');
  await until(() => !a.w._gnMoveBusy && a.$('profileLabel').textContent === 'UI-Renamed');
  const first = await create(a);
  assert.ok(first);
  assert.equal(a.w.location.pathname, '/');
  a.$('leaveBtn').click();
  await until(() => !a.$('hallPanel').hidden && !a.w._gnMoveBusy);
  const id = await create(a);
  await join(b, id);
  await join(c, id);
  const {rooms} = await (await fetch(server.origin + '/api/rooms')).json();
  assert.ok(rooms.some(r => r.roomId === id && r.playerCount === 3 && !r.canJoin));
  assert.equal(a.$('readyBtn').hidden, true);
  for (const p of [b,c]) p.$('readyBtn').click();
  await until(() => !a.$('startGameBtn').disabled);
  a.$('startGameBtn').click();
  await until(() => a.$('ddzHand'));
  assert.match(a.$('ddzMeta').textContent, /1\s*\/\s*1/);
  for (const p of [a,b,c]) {
    await until(() => !p.w._gnMoveBusy && p.find('#ddzVotePanel summary'));
    p.find('#ddzVotePanel summary').click();
    p.find('#ddzVotePanel [data-action=yes]').click();
    await until(() => !p.w._gnMoveBusy);
  }
  await until(() => /1\s*\/\s*4/.test(a.$('ddzMeta').textContent));
  assert.equal(a.$('rotateDevice'), null);
  c.$('leaveBtn').click();
  c.$('confirmLeave').click();
  await until(() => !c.$('hallPanel').hidden);
  await until(() => a.find('.ddz-pause-banner'));
  assert.match(a.$('ddzActions').textContent, /暂停/);
  const vacancy = (await (await fetch(server.origin + '/api/rooms')).json()).rooms.find(r => r.roomId === id);
  assert.equal(vacancy.canJoin, true);
  const replacement = await login(await page(), 'UI-Replacement');
  replacement.$('joinCode').value = id;
  replacement.submit('joinForm');
  await until(() => !replacement.w._gnMoveBusy && replacement.$('replaceSeat'));
  assert.match(replacement.$('dialogBody').textContent, /手牌和积分/);
  assert.equal(server.snapshot().rooms[0].players.length, 2);
  replacement.find('#dialogBody [data-close]').click();
  await until(() => replacement.find('[data-join][data-replace]'));
  replacement.find('[data-join][data-replace]').click();
  assert.equal(server.snapshot().rooms[0].players.length, 2);
  replacement.$('replaceSeat').click();
  await until(() => replacement.$('ddzHand') && !a.find('.ddz-pause-banner'));
  assert.equal(a.w.document.querySelectorAll('.ddz-seat-score').length, 2);
  assert.equal(a.w.document.querySelectorAll('.ddz-turn-clock').length, 1);

  c.$('renameBtn').click();
  c.$('logoutBtn').click();
  await until(() => !c.$('identityPanel').hidden && !c.w.GNSession.getIdentity() && !c.w._gnMoveBusy);
  assert.equal(c.w.GNSession.get(), null);
  assert.equal(c.w.document.querySelectorAll('.gn-user-card').length, 1);
  assert.match(c.$('identityError').textContent, /已登出/);
  c.w.eval(asset('js/session-store.js'));
  assert.equal(c.w.GNSession.getIdentity(), '', 'refresh must not auto-login after logout');
  c.find('.gn-user-card').click();
  await until(() => !c.$('hallPanel').hidden && c.w.GNSession.getIdentity());
});

test('three independent web seats must bid, play and pass explicitly through settlement and rematch', async t => {
  const {server, page} = await harness(t);
  const pages = await Promise.all([page(),page(),page()]);
  const [host,b,c] = pages;
  assert.ok(!host.$('hallPanel').hidden && host.$('identityPanel').hidden);
  assert.equal(host.w.GNSession.getIdentity(), '');
  const roomId = await create(host);
  assert.equal(host.$('startGameBtn').hidden, true);
  assert.equal(host.$('inviteBtn').hidden, false);
  assert.match(host.$('waitingStatus').textContent, /还差 2 位/);
  assert.equal(host.w.document.querySelectorAll('.gn-wait-seat.free').length, 2);
  await join(b, roomId.toLowerCase());
  await until(() => c.find('[data-join]'));
  c.find('[data-join]').click();
  await until(() => !c.$('roomPanel').hidden && !c.w._gnMoveBusy);
  await until(() => !host.$('startGameBtn').hidden);
  assert.equal(host.$('inviteBtn').hidden, true);
  assert.equal(host.$('startGameBtn').disabled, true);
  for (const p of [b,c]) p.$('readyBtn').click();
  await until(() => !host.$('startGameBtn').disabled);
  host.$('startGameBtn').click();
  await until(() => pages.every(p => p.w._ddzState && !p.w._gnMoveBusy));
  assert.equal(server.snapshot().rooms.length, 1);
  assert.equal(server.snapshot().identities.length, 3);
  const choice = (p, key) => p.find('[data-action="' + key + '"]');
  const landlord = host.w._ddzState.currentPlayer;
  async function act(p, key) {
    const revision = p.w._ddzState.revision;
    const action = choice(p, key);
    assert.ok(action && !action.disabled, key);
    action.click();
    await until(() => pages.every(q => !q.w._gnMoveBusy && q.w._ddzState.revision > revision), key + ' broadcast');
  }
  await act(pages[landlord], 'bid3');
  for (let n = 0; n < 58; n++) {
    const turn = host.w._ddzState.currentPlayer;
    const p = pages[turn];
    if (turn === landlord) {
      assert.equal(choice(p,'play').disabled, true);
      p.find('#ddzHand .ddz-card').click();
      assert.equal(p.find('#ddzHand .ddz-card').getAttribute('aria-pressed'), 'true');
      await act(p, 'play');
    } else {
      await act(p, 'pass');
    }
  }
  for (const p of pages) {
    assert.equal(p.w._ddzState.phase, 'over');
    assert.equal(p.w.document.querySelectorAll('.ddz-deltas strong').length, 3);
    assert.equal(p.w._ddzState.roundHistory.length, 1);
    assert.equal(p.w._ddzState.roundHistory[0].spring, 'spring');
  }
  host.$('scoresBtn').click();
  assert.equal(host.find('.records .log').children.length, 59);
  host.find('#infoDialog [data-close]').click();
  await act(host, 'again');
  assert.equal(host.w._ddzState.phase, 'bidding');
  assert.equal(host.w._ddzState.roundHistory.length, 1);
  host.$('leaveBtn').click();
  host.find('#dialogBody [data-close]').click();
  assert.ok(!host.$('roomPanel').hidden);
  for (const p of pages) {
    p.$('leaveBtn').click();
    p.$('confirmLeave').click();
    await until(() => !p.$('hallPanel').hidden && !p.w._gnMoveBusy);
    assert.equal(p.w.GNSession.get(), null);
  }
  assert.equal(server.snapshot().rooms.length, 0);
});

test('waiting room invitations, disconnect, resume and expiry update all views', async t => {
  const {server, page} = await harness(t, {GAMENEST_WAITING_GRACE_MS:'1400'});
  const lobby = await page();
  const p = await page();
  const id = await create(p, 3);
  await until(() => lobby.find('[data-join]'));
  p.$('inviteBtn').click();
  assert.equal(p.find('.invite .code').textContent, id);
  assert.equal(p.find('.invite img'), null, 'a loopback QR cannot work from another device');
  assert.match(p.find('.invite').textContent, /仅限本机/);
  const clipboard = [];
  p.w.navigator.clipboard = {writeText: async text => { clipboard.push(text); }};
  p.$('shareLinkBtn').click();
  await until(() => p.$('copyState').textContent === '已复制');
  assert.deepEqual(clipboard, [server.origin + '/?room=' + id]);
  assert.match(p.find('.invite').textContent, /仅限本机/);
  p.find('#infoDialog [data-close]').click();
  p.$('editRoom').click();
  p.$('roundCount').value = '2';
  p.$('bidMode').value = 'rob';
  p.$('privateTable').click();
  p.submit('createForm');
  await until(() => !p.w._gnMoveBusy && !lobby.find('[data-join]'));
  assert.match(p.$('gameOptions').textContent, /隐藏 · 叫抢制 · 2 局/);
  const friend = await page('/?room=' + id);
  assert.equal(friend.$('joinCode').value, id);
  assert.equal(friend.w.location.search, '');
  assert.equal(friend.w.GNSession.getIdentity(), '');
  assert.equal(server.snapshot().rooms[0].players.length, 1);
  assert.ok(!friend.$('watchCodeBtn').hidden);
  friend.submit('joinForm');
  await until(() => !friend.w._gnMoveBusy && !friend.$('roomPanel').hidden);
  await until(() => p.w.document.querySelectorAll('.gn-wait-seat.free').length === 1);
  assert.equal(p.find('[data-add], [data-remove]'), null);
  assert.equal(friend.find('[data-add], [data-remove]'), null);
  assert.match(p.$('waitingStatus').textContent, /还差 1 位/);
  friend.sockets.at(-1).terminate();
  await until(() => p.find('time[data-expire]'));
  assert.match(p.find('.offline').textContent, /留座/);
  await until(() => friend.sockets.length === 2 && !friend.w._gnMoveBusy && !p.find('time[data-expire]'));
  assert.equal(friend.w.GNSession.get().roomId, id);
  friend.w.dispatchEvent(new friend.w.Event('pagehide'));
  await until(() => server.snapshot().rooms[0].players.length === 1, 'server releasing expired seat');
  friend.w.dispatchEvent(new friend.w.Event('pageshow'));
  await until(() => !friend.$('hallPanel').hidden && !friend.w._gnMoveBusy);
  assert.match(friend.$('persistentStatus').textContent, /过期/);
  assert.equal(friend.w.GNSession.get(), null);
  assert.equal(server.snapshot().rooms[0].players.length, 1, 'no silent reclaim of a released seat');
  p.$('leaveBtn').click();
  await until(() => !p.w._gnMoveBusy && server.snapshot().rooms.length === 0);
});

test('QR and share URL retain the public scheme behind an HTTPS reverse proxy', async t => {
  const {server} = await harness(t);
  const qr = require('qrcode');
  const link = server.origin + '/api/share-url?room=ab23';
  const to = server.origin.replace('http:', 'https:') + '/?room=AB23';
  const headers = {'x-forwarded-proto':'https, http'};
  assert.equal((await (await fetch(link)).json()).url, server.origin + '/?room=AB23');
  assert.equal((await (await fetch(link,{headers})).json()).url, to);
  const response = await fetch(server.origin + '/qr?room=AB23', {headers});
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.compare(Buffer.from(await response.arrayBuffer()),
    await qr.toBuffer(to, {width:256,margin:2})), 0);
  assert.equal((await fetch(server.origin + '/qr?room=bad%2Fid')).status, 400);
});

test('inline code entry reports errors and supports a corrected join without claiming any other seat', async t => {
  const {server, page} = await harness(t);
  const p = await page();
  p.submit('joinForm');
  assert.match(p.$('joinError').textContent, /有效的房间号/);
  assert.equal(p.$('joinCode').getAttribute('aria-invalid'), 'true');
  assert.equal(p.w.GNSession.getIdentity(), '');
  p.$('joinCode').value = 'NOPE';
  p.submit('joinForm');
  await until(() => !p.w._gnMoveBusy && p.$('joinError').textContent.includes('不存在'));
  assert.equal(server.snapshot().rooms.length, 0);
  assert.equal(p.$('hallPanel').hidden, false);
  const host = await page();
  const id = await create(host);
  p.$('joinCode').value = id;
  p.$('joinCode').dispatchEvent(new p.w.Event('input'));
  assert.equal(p.$('joinError').textContent, '');
  p.submit('joinForm');
  p.submit('joinForm');
  await until(() => !p.w._gnMoveBusy && !p.$('roomPanel').hidden);
  assert.equal(server.snapshot().rooms[0].players.length, 2);
  assert.equal(p.$('joinCode').value, '');
  p.$('roomBadge').click();
  assert.equal(p.find('.invite a[href^="/agent/"]'), null);
  assert.equal(p.find('.invite a').getAttribute('href'), '/watch.html?room=' + id);
  const copied = [];
  p.w.navigator.clipboard = {writeText: async text => { copied.push(text); }};
  p.$('copyCode').click();
  assert.deepEqual(copied, [id]);
});

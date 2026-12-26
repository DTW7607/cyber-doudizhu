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
  p.$('openJoin').click();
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
  replacement.$('openJoin').click();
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

test('one click from an anonymous lobby through legal hints, scoring, rematch and confirmed exit', async t => {
  const {server, page} = await harness(t, {TEST_BOT_MS:'16'});
  const p = await page();
  assert.ok(!p.$('hallPanel').hidden && p.$('identityPanel').hidden);
  assert.equal(p.w.GNSession.getIdentity(), '');
  p.$('practiceSettings').click();
  p.find('input[value="hard"]').click();
  p.$('practiceBid').value = 'rob';
  p.submit('practiceForm');
  assert.match(p.$('practiceSummary').textContent, /高手难度 · 叫抢制 · 1 局/);
  p.$('quickStart').click();
  p.$('quickStart').click();
  await until(() => p.$('ddzHand') && !p.w._gnMoveBusy);
  assert.equal(server.snapshot().rooms.length, 1);
  assert.equal(server.snapshot().identities.length, 1);
  assert.equal(p.w._ddzState.bidMode, 'rob');
  const choice = action => p.find('[data-action="' + action + '"]');
  for (let n = 0; n < 100; n++) {
    await until(() => !p.w._gnMoveBusy && (choice('again') || choice('call') || choice('rob') || choice('hint') || choice('pass')), 'human decision');
    if (choice('again')) break;
    if (choice('call')) choice('call').click();
    else if (choice('rob')) choice('rob').click();
    else if (choice('hint')) {
      choice('hint').click();
      assert.equal(choice('play').disabled, false);
      choice('play').click();
    } else {
      assert.match(p.$('ddzPrompt').textContent, /没有能压过的牌|王炸最大/);
      choice('pass').click();
    }
  }
  assert.equal(p.w._ddzState.phase, 'over');
  assert.equal(p.w.document.querySelectorAll('.ddz-deltas strong').length, 3);
  assert.equal(p.w._ddzState.roundHistory.length, 1);
  p.$('scoresBtn').click();
  assert.ok(p.find('.records .log').children.length);
  p.find('#infoDialog [data-close]').click();
  choice('again').click();
  await until(() => !p.w._gnMoveBusy && p.w._ddzState.phase !== 'over');
  assert.equal(p.w._ddzState.roundHistory.length, 1);
  p.$('leaveBtn').click();
  assert.ok(p.$('confirmLeave'));
  p.find('#dialogBody [data-close]').click();
  assert.ok(!p.$('roomPanel').hidden);
  p.$('leaveBtn').click();
  p.$('confirmLeave').click();
  await until(() => !p.$('hallPanel').hidden && !p.w._gnMoveBusy);
  assert.equal(p.w.GNSession.get(), null);
  assert.equal(server.snapshot().rooms.length, 0);
});

test('waiting room invitations, AI management, disconnect, resume and expiry update all views', async t => {
  const {server, page} = await harness(t, {GAMENEST_WAITING_GRACE_MS:'1400'});
  const lobby = await page();
  const p = await page();
  const id = await create(p, 3);
  await until(() => lobby.find('[data-join]'));
  p.$('inviteBtn').click();
  assert.equal(p.find('.invite .code').textContent, id);
  assert.match(p.find('.invite img').src, new RegExp('/qr\\?room=' + id));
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
  friend.submit('joinForm');
  await until(() => !friend.w._gnMoveBusy && !friend.$('roomPanel').hidden);
  assert.equal(friend.find('[data-add]'), null);
  p.find('[data-add]').click();
  p.$('confirmBot').click();
  await until(() => p.find('[data-remove]') && !p.w._gnMoveBusy);
  assert.match(p.$('waitingSlots').textContent, /标准 AI/);
  p.find('[data-remove]').click();
  await until(() => !p.find('[data-remove]') && !p.w._gnMoveBusy);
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

test('AI invitation builds the correct local MCP configuration and a token-free room instruction', async t => {
  const {server, page} = await harness(t);
  const p = await page();
  const id = await create(p);
  p.$('inviteBtn').click();
  const guide = p.find('.invite a[href^="/agent/"]');
  assert.equal(guide.search, '?room=' + id);
  const ai = await page('/agent/index.html' + guide.search);
  const copied = [];
  ai.w.navigator.clipboard = {writeText: async text => { copied.push(text); }};
  assert.equal(ai.$('endpoint').textContent, server.origin.replace('http:', 'ws:'));
  assert.equal(ai.$('agentRoom').value, id);
  assert.equal(ai.sockets.length, 0);
  assert.equal(ai.w.localStorage.length, 0);
  ai.$('scriptPath').value = '/my project/斗地主/server/mcp/server.js';
  ai.$('scriptPath').dispatchEvent(new ai.w.Event('input'));
  ai.find('button[data-copy=config]').click();
  const config = JSON.parse(copied[0]).mcpServers.doudizhu;
  assert.equal(config.args[0], ai.$('scriptPath').value);
  assert.equal(config.env.GAMENEST_URL, server.origin.replace('http:', 'ws:'));
  ai.$('copySeat').click();
  assert.ok(copied[1].includes(id) && copied[1].includes('join_room'));
  assert.ok(!copied.join('').includes(p.w.GNSession.getIdentity()));
  assert.ok(!copied.join('').includes(p.w.GNSession.get().resumeToken));
  ai.$('agentRoom').value = '<bad>';
  ai.$('agentRoom').dispatchEvent(new ai.w.Event('input'));
  assert.equal(ai.$('copySeat').disabled, true);
});

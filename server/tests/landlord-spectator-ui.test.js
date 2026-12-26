'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {JSDOM,VirtualConsole}=require('jsdom'),WS=require('ws');
const {service,sleep}=require('./helpers/service');
async function until(fn){for(let i=0;i<150;i++){if(fn())return;await sleep(20);}assert.ok(fn(),'UI update timed out');}
test('spectator page renders three hidden hands, public cards, scores and reconnects without identity',async()=>{
 const s=await service(),sockets=[],errors=[];let dom;
 try{
  const players=[];for(const name of ['UI-A','UI-B','UI-C']){const c=await s.client();await c.call('identify',{name});players.push(c);}
  await players[0].call('create_room',{game:'doudizhu'});const room=await players[0].wait('room_created');for(const p of players.slice(1))await p.call('join_room',{roomId:room.roomId});
  const vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e.message));
  dom=new JSDOM(fs.readFileSync(path.resolve('public/watch.html'),'utf8'),{url:s.origin+'/watch.html?room='+room.roomId,runScripts:'outside-only',virtualConsole:vc});const w=dom.window;
  w.WebSocket=class extends WS{constructor(...args){super(...args);sockets.push(this);}};w.fetch=(u,o)=>fetch(new URL(u,w.location.href),o);
  w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});w.requestAnimationFrame=fn=>w.setTimeout(fn,16);
  for(const script of w.document.querySelectorAll('script[src]'))w.eval(fs.readFileSync(path.resolve('public'+script.getAttribute('src')),'utf8'));
  await until(()=>w.document.querySelectorAll('.gn-wait-seat').length===3);assert.equal(w.document.getElementById('watchWaiting').hidden,false);
  for(const p of players)await p.call('player_ready',{ready:true});await players[0].call('start_game');await until(()=>w.document.querySelectorAll('#ddzHand .pc-back').length===17);assert.equal(w.document.querySelectorAll('#ddzOpponents .ddz-seat').length,2);assert.ok(w.document.getElementById('ddzSelfSeat'));assert.equal(w.document.querySelectorAll('#ddzHand [data-id]').length,0);
  assert.equal(w.document.querySelectorAll('#ddzActions button,#ddzVotePanel button').length,0);assert.equal(w.localStorage.length,0);assert.equal(w.sessionStorage.length,0);
  const state=s.snapshot().rooms[0].state;await players[state.currentPlayer].call('game_move',{score:3});const card=s.snapshot().rooms[0].state.hands[state.currentPlayer][0];await players[state.currentPlayer].call('game_move',{cards:[card.id]});
  await until(()=>w.document.querySelectorAll('.ddz-last-play .pc-card').length===1);assert.match(w.document.querySelector('.ddz-last-play').textContent,new RegExp(card.rank));
  for(let i=0;i<3;i++){w.document.getElementById('watchSeat').value=String(i);w.document.getElementById('watchSeat').dispatchEvent(new w.Event('change'));assert.equal(w.document.querySelectorAll('#ddzHand .pc-back').length,s.snapshot().rooms[0].state.hands[i].length);assert.equal(w.document.querySelectorAll('#ddzHand [data-id],#ddzHand button,#ddzActions button,#ddzVotePanel button').length,0);}
  sockets[0].close();await until(()=>sockets.length===2 && /已连接/.test(w.document.getElementById('watchStatus').textContent));
  assert.equal(s.snapshot().identities.length,3);assert.equal(s.snapshot().rooms[0].players.length,3);assert.deepEqual(errors,[]);
 }finally{if(dom){dom.window.GNDisposeWatch();dom.window.close();}for(const ws of sockets)ws.terminate();await s.close();}
});

test('exhibition controls use the public timeline and never connect as a player', async t => {
  const { harness } = require('./helpers/page');
  const { server, page } = await harness(t);
  const { w, $, find, sockets } = await page('/watch.html?demo=1');
  await until(() => $('ddzHand') && !$('playback').hidden);
  assert.equal(sockets.length, 0);
  assert.equal($('watchStatus').textContent, '播放中');
  $('togglePlay').click();
  assert.equal($('watchStatus').textContent, '已暂停');
  $('next').click();
  assert.equal($('seek').value, '1');
  $('previous').click();
  assert.equal($('seek').value, '0');
  $('watchSeat').value = '2';
  $('watchSeat').dispatchEvent(new w.Event('change'));
  assert.match($('ddzSelfSeat').textContent, /小满/);
  $('speed').value = '4';
  $('speed').dispatchEvent(new w.Event('change'));
  $('togglePlay').click();
  await until(() => Number($('seek').value) > 0);
  $('seek').value = $('seek').max;
  $('seek').dispatchEvent(new w.Event('input'));
  assert.ok(find('.ddz-result'));
  assert.equal($('togglePlay').getAttribute('aria-label'), '重播');
  assert.equal(find('#ddzHand [data-id], #ddzActions button, #ddzVotePanel button'), null);
  $('scoresBtn').click();
  const actions = find('.log').children.length;
  assert.ok(actions > 5);
  find('#infoDialog [data-close]').click();
  $('togglePlay').click();
  $('scoresBtn').click();
  assert.equal(find('.log'), null, 'seeking back must not leak future actions');
  find('#infoDialog [data-close]').click();
  $('newDemo').click();
  await until(() => $('watchStatus').textContent === '播放中');
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
  assert.equal(fs.existsSync(server.file), false);
});

test('watching a reserved table displays expiry and returns to a live directory when it closes', async t => {
  const { harness } = require('./helpers/page');
  const {server, page} = await harness(t, {GAMENEST_WAITING_GRACE_MS:'450'});
  const host = await server.client();
  await host.call('create_room', {name:'Observer test', game:'doudizhu'});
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
  await next.call('create_room', {name:'Next table', game:'doudizhu'});
  await until(() => p.find('.room-row'));
  assert.equal(p.w.localStorage.length + p.w.sessionStorage.length, 0);
});

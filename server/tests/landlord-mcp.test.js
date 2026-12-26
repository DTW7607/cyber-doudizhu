// Modified 2026-11-12: local ordinary-player MCP integration.
const test=require('node:test'),assert=require('node:assert/strict'),{spawn}=require('node:child_process'),path=require('node:path');
const {service,sleep}=require('./helpers/service');
const mcpScript = path.resolve(__dirname, '../mcp/server.js');
const req = require('node:module').createRequire(mcpScript);
const {Client}=req('@modelcontextprotocol/sdk/client/index.js'),{StdioClientTransport}=req('@modelcontextprotocol/sdk/client/stdio.js');
test('MCP ordinary player tools, identity, room and no hidden information',{timeout:60000},async()=>{
 const server = await service();
 const clients = [];
 try {
  async function client(){const c=new Client({name:'test',version:'1'});await c.connect(new StdioClientTransport({command:process.execPath,args:[mcpScript],env:{...process.env,GAMENEST_URL:server.origin.replace('http:', 'ws:')},stderr:'pipe'}));clients.push(c);return c}
  async function call(c,name,args={}){const r=await c.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text)}
  const a=await client();const names=(await a.listTools()).tools.map(t=>t.name);for(const n of ['suggest_move','add_bot','get_canvas','draw'])assert.ok(!names.includes(n));
  const games=await call(a,'list_games');assert.deepEqual(games.map(x=>x.id),['doudizhu']);
  assert.equal(games[0].hasBot, false);
  const room=await call(a,'create_room',{game:'doudizhu',name:'MCP-A'});assert.ok(room.roomId);assert.ok(!JSON.stringify(room).includes('identityToken'));
  const b=await client(),c=await client();await call(b,'join_room',{roomId:room.roomId,name:'MCP-B'});await call(c,'join_room',{roomId:room.roomId,name:'MCP-C'});
  const list=await call(a,'list_rooms');assert.equal(list.rooms[0].playerCount,3);assert.equal(list.rooms[0].canJoin,false);
  for(const x of clients)await call(x,'ready');await call(a,'start_game');
  for(const x of clients){const snap=await call(x,'get_state');assert.equal(snap.state.hands[snap.mySeat].length,17);snap.state.hands.forEach((hand,i)=>{if(i!==snap.mySeat)assert.ok(hand.every(v=>v===null))});}
  // A replacement login invalidates the old process rather than auto-resuming it.
  const before=await call(a,'get_state'); const replacement=await client();
  await call(replacement,'identify',{name:'MCP-A'});
  let kicked;
  for (let i=0; i<100; i++) {
    kicked = await call(a,'get_state');
    if (kicked.sessionReplaced) break;
    await sleep(20);
  }
  assert.equal(kicked.sessionReplaced,true);assert.equal(kicked.roomId,null);
  const retry=await a.callTool({name:'identify',arguments:{}});assert.equal(retry.isError,true);
  await call(replacement,'join_room',{roomId:room.roomId});
  await call(replacement,'leave_room');
  const paused=await call(b,'get_state');assert.equal(paused.paused,true);assert.equal(paused.isMyTurn,false);
  const newcomer=await client();const inherited=await call(newcomer,'join_room',{roomId:room.roomId,name:'MCP-D'});
  assert.equal(inherited.mySeat,0);
  const newState=await call(newcomer,'get_state');assert.deepEqual(newState.state.hands[0],before.state.hands[0]);
  assert.equal(newState.paused,false);

 } finally {
  await Promise.allSettled(clients.map(c => c.close()));
  await server.close();
 }
});

test('MCP does not report success for unrelated broadcasts without a request acknowledgement',{timeout:10000},async()=>{
 const {WebSocketServer}=require('ws'),wss=new WebSocketServer({host:'127.0.0.1',port:0});
 await new Promise(r=>wss.once('listening',r));
 wss.on('connection',ws=>ws.on('message',raw=>{
  const m=JSON.parse(raw);
  if(m.type==='create_room'){
   ws.send(JSON.stringify({type:'room_created',roomId:'TEST',game:'doudizhu',playerIndex:0,identityToken:'fake-test-token',phase:'lobby',players:[{index:0,isHost:true}],options:{}}));
   ws.send(JSON.stringify({type:'action_result',requestId:m.requestId,ok:true}));
  }else ws.send(JSON.stringify({type:'room_update',phase:'lobby',players:[{index:0,isHost:true}]}));
 }));
 const c=new Client({name:'timeout-test',version:'1'});
 try{
  await c.connect(new StdioClientTransport({command:process.execPath,args:[mcpScript],env:{...process.env,GAMENEST_URL:`ws://127.0.0.1:${wss.address().port}`},stderr:'pipe'}));
  assert.ok(!(await c.callTool({name:'create_room',arguments:{game:'doudizhu',name:'test'}})).isError);
  const result=await c.callTool({name:'send_message',arguments:{type:'set_avatar',data:{avatar:'😊'}}});
  assert.equal(result.isError,true);assert.match(result.content[0].text,/No server acknowledgement/);
 }finally{await c.close();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));}
});

test('ending only the stdio host pipe disconnects the AI seat even with a live game socket', {timeout:10000}, async t => {
  const {once} = require('node:events');
  const {createInterface} = require('node:readline');
  const s = await service({env:{GAMENEST_WAITING_GRACE_MS:'250'}});
  const agent = spawn(process.execPath, [mcpScript], {
    env:{...process.env, GAMENEST_URL:s.origin.replace('http:', 'ws:')},
    stdio:['pipe','pipe','pipe'],
  });
  const exit = once(agent, 'exit');
  t.after(async () => {
    if (agent.exitCode === null) agent.kill('SIGTERM');
    await exit;
    await s.close();
  });
  const lines = createInterface({input:agent.stdout});
  const write = msg => agent.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg}) + '\n');
  const receive = async id => {
    for (;;) {
      const reply = JSON.parse((await once(lines, 'line'))[0]);
      if (reply.id === id) { assert.ok(!reply.error); return reply.result; }
    }
  };
  write({id:1, method:'initialize', params:{protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'stdio-test',version:'1'}}});
  await receive(1);
  write({method:'notifications/initialized'});
  write({id:2, method:'tools/call', params:{name:'create_room', arguments:{game:'doudizhu', name:'Pipe test'}}});
  const result = await receive(2);
  assert.ok(!result.isError);
  assert.ok(JSON.parse(result.content[0].text).roomId);
  assert.equal((await (await fetch(s.origin + '/api/rooms')).json()).rooms.length, 1);
  agent.stdin.end();
  for (let i=0; i<100 && agent.exitCode === null; i++) await sleep(20);
  assert.equal(agent.exitCode, 0, 'the host need not explicitly signal the child');
  for (let i=0; i<100 && s.snapshot().rooms.length; i++) await sleep(20);
  assert.deepEqual(s.snapshot().rooms, []);
});

test('lost player acknowledgement forces a fresh state read, never a replay', {timeout:12000}, async t => {
  const {WebSocketServer} = require('ws');
  const {once} = require('node:events');
  const wss = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(wss, 'listening');
  const c = new Client({name:'resync-test',version:'1'});
  t.after(async () => {
    await c.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  const moves = [];
  const room = {roomId:'TEST', game:'doudizhu', playerIndex:0, identityToken:'demo', resumeToken:'seat',
    phase:'playing', paused:false, players:[{index:0,isHost:true}], options:{},
    state:{phase:'bidding',currentPlayer:0,revision:3}};
  wss.on('connection', ws => ws.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.type === 'game_move') {
      moves.push(msg.data);
      return; // No ACK and no broadcast. The server accepted a move before the network failed.
    }
    if (msg.type === 'create_room') ws.send(JSON.stringify({...room, type:'room_created'}));
    if (msg.type === 'get_state') ws.send(JSON.stringify({...room, type:'room_joined', state:{...room.state,revision:4,currentPlayer:1}}));
    ws.send(JSON.stringify({type:'action_result',requestId:msg.requestId,ok:true}));
  }));
  await c.connect(new StdioClientTransport({command:process.execPath,args:[mcpScript],
    env:{...process.env,GAMENEST_URL:'ws://127.0.0.1:' + wss.address().port}, stderr:'pipe'}));
  const call = async (name,args={}) => {
    const r = await c.callTool({name,arguments:args});
    assert.ok(!r.isError);
    return JSON.parse(r.content[0].text);
  };
  await call('create_room', {game:'doudizhu',name:'Resync'});
  const result = await call('make_move', {move:{score:1}});
  assert.ok(result.unconfirmed && !result.ok);
  assert.equal((await call('wait_for_turn')).reason, 'sync_required');
  assert.equal((await call('make_move', {move:{score:1}})).stale, true);
  const state = await call('get_state');
  assert.equal(state.state.revision, 4);
  assert.equal(state.needsSync, false);
  assert.equal(state.isMyTurn, false);
  assert.deepEqual(moves, [{score:1, expectedRevision:3}]);
});

for (const observed of [false, true]) test(observed
  ? 'three independent MCP players join an observer table and finish three fast rounds without lost acknowledgements'
  : 'three ordinary MCP processes play, settle, and vacate a whole game using only their own views',
  {timeout:30000}, async t => {
    const s = await service();
    const clients = [0,1,2].map(i => new Client({ name:'seat-' + i, version:'1' }));
    t.after(async () => {
      await Promise.allSettled(clients.map(c => c.close()));
      await s.close();
    });
    const env = { ...process.env, GAMENEST_URL:s.origin.replace('http:', 'ws:') };
    await Promise.all(clients.map(c => c.connect(new StdioClientTransport({
      command:process.execPath, args:[mcpScript], env, stderr:'pipe',
    }))));
    async function call(i, name, args = {}) {
      const r = await clients[i].callTool({name, arguments:args});
      assert.ok(!r.isError, name + ' did not complete');
      return JSON.parse(r.content[0].text);
    }

    const rounds = observed ? 3 : 1;
    const watcher = observed ? await s.client() : null;
    let roomId;
    if (watcher) {
      assert.ok((await watcher.call('create_room', {game:'doudizhu'})).ok);
      ({roomId} = await watcher.wait('room_created'));
      assert.deepEqual(s.snapshot().identities, []);
    }
    for (const i of [0,1,2]) await call(i, 'identify', {name:'选手' + i});
    if (!watcher) {
      ({roomId} = await call(0, 'create_room', {game:'doudizhu'}));
      await call(0, 'set_option', {key:'totalRounds', value:rounds});
    }
    for (const i of (observed ? [0,1,2] : [1,2])) {
      const seat = await call(i, 'join_room', {roomId});
      assert.equal(seat.autoStart, observed);
      assert.equal(seat.mySeat, i);
    }
    for (const i of [0,1,2]) await call(i, 'ready', {ready:true});
    if (watcher) assert.ok((await watcher.wait('game_started')).spectator);
    else await call(0, 'start_game');

    // Each client follows a deterministic test script. No referee has to
    // choose an actor, view other hands, poll the DB, or advance the turn.
    async function play(i) {
      for (let n = 0; n < 25; n++) {
        const view = await call(i, 'wait_for_turn', {timeoutSec:5});
        assert.equal(view.mySeat, i);
        const {state, seq} = view;
        for (let j=0; j<3; j++) {
          if (i !== j) assert.ok(state.hands[j].every(c => c === null));
        }
        if (view.reason === 'game_over' || view.reason === 'round_end') return state;
        assert.equal(view.reason, 'my_turn');
        assert.equal(state.currentPlayer, i);
        // Bid 3, then lead one card or pass to get a predictable spring.
        const move = state.phase === 'bidding' ? {score:3} :
          state.lastPlay ? {pass:true} : {cards:[state.hands[i][0].id]};
        const reply = await call(i, 'make_move', {move, expectSeq:seq});
        assert.ok(reply.ok, reply.error);
      }
      assert.fail('No final settlement');
    }
    for (let round = 1; round <= rounds; round++) {
      const ends = await Promise.all([play(0), play(1), play(2)]);
      for (const end of ends) {
        assert.equal(end.phase, round === rounds ? 'over' : 'roundEnd');
        assert.equal(end.spring, 'spring');
        assert.equal(end.roundHistory.length, round);
        assert.equal(end.roundHistory.at(-1).deltas[end.landlord], 12);
        assert.deepEqual(end.cumulativeScore, ends[0].cumulativeScore);
      }
      if (watcher) {
        const view = await watcher.wait('game_state', m =>
          m.state.currentRound === round && m.state.phase === ends[0].phase);
        assert.deepEqual(view.state.cumulativeScore, ends[0].cumulativeScore);
        assert.ok(view.state.hands.every(h => h.every(c => c === null)));
        assert.equal(view.state.actions.length, 59);
      }
      if (round === rounds) break;
      await call(0, 'next_round');
      for (const i of [0,1,2]) {
        // Processes may receive their initial state slightly apart.
        let current;
        for (let n = 0; n < 50; n++) {
          current = (await call(i, 'get_state')).state.currentRound;
          if (current === round + 1) break;
          await sleep(10);
        }
        assert.equal(current, round + 1);
      }
    }
    for (const i of [0,1,2]) assert.ok((await call(i, 'leave_room')).left);
    assert.deepEqual((await call(0, 'list_rooms')).rooms, []);
    assert.deepEqual(s.snapshot().rooms, []);
  });

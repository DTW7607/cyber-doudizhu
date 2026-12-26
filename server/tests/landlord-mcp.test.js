// Modified 2026-11-12: local ordinary-player MCP integration.
const test=require('node:test'),assert=require('node:assert/strict'),{spawn}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const req=require('node:module').createRequire(path.resolve('mcp/package.json'));
const {Client}=req('@modelcontextprotocol/sdk/client/index.js'),{StdioClientTransport}=req('@modelcontextprotocol/sdk/client/stdio.js');
test('MCP ordinary player tools, identity, room and no hidden information',{timeout:60000},async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ddz-mcp-')); const port=19532;
 const server=spawn(process.execPath,['server.js'],{env:{...process.env,HOST:'127.0.0.1',PORT:String(port),GAMENEST_STATE_FILE:path.join(dir,'state.json')},stdio:'ignore'}); const clients=[];
 try {
  for(let i=0;i<50;i++){try{if((await fetch(`http://127.0.0.1:${port}/api/rooms`)).ok)break}catch{} await new Promise(r=>setTimeout(r,100))}
  async function client(){const c=new Client({name:'test',version:'1'});await c.connect(new StdioClientTransport({command:process.execPath,args:['mcp/server.js'],env:{...process.env,GAMENEST_URL:`ws://127.0.0.1:${port}`},stderr:'pipe'}));clients.push(c);return c}
  async function call(c,name,args={}){const r=await c.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text)}
  const a=await client();const names=(await a.listTools()).tools.map(t=>t.name);for(const n of ['suggest_move','add_bot','get_canvas','draw'])assert.ok(!names.includes(n));
  const games=await call(a,'list_games');assert.deepEqual(games.map(x=>x.id),['doudizhu']);
  const room=await call(a,'create_room',{game:'doudizhu',name:'MCP-A'});assert.ok(room.roomId);assert.ok(!JSON.stringify(room).includes('identityToken'));
  const b=await client(),c=await client();await call(b,'join_room',{roomId:room.roomId,name:'MCP-B'});await call(c,'join_room',{roomId:room.roomId,name:'MCP-C'});
  const list=await call(a,'list_rooms');assert.equal(list.rooms[0].playerCount,3);assert.equal(list.rooms[0].canJoin,false);
  for(const x of clients)await call(x,'ready');await call(a,'start_game');
  for(const x of clients){const snap=await call(x,'get_state');assert.equal(snap.state.hands[snap.mySeat].length,17);snap.state.hands.forEach((hand,i)=>{if(i!==snap.mySeat)assert.ok(hand.every(v=>v===null))});}
  // A replacement login invalidates the old process rather than auto-resuming it.
  const before=await call(a,'get_state'); const replacement=await client();
  await call(replacement,'identify',{name:'MCP-A'});
  await new Promise(r=>setTimeout(r,100));
  const kicked=await call(a,'get_state');assert.equal(kicked.sessionReplaced,true);assert.equal(kicked.roomId,null);
  const retry=await a.callTool({name:'identify',arguments:{}});assert.equal(retry.isError,true);
  await call(replacement,'join_room',{roomId:room.roomId});
  await call(replacement,'leave_room');
  const paused=await call(b,'get_state');assert.equal(paused.paused,true);assert.equal(paused.isMyTurn,false);
  const newcomer=await client();const inherited=await call(newcomer,'join_room',{roomId:room.roomId,name:'MCP-D'});
  assert.equal(inherited.mySeat,0);
  const newState=await call(newcomer,'get_state');assert.deepEqual(newState.state.hands[0],before.state.hands[0]);
  assert.equal(newState.paused,false);

 }finally{for(const c of clients)await c.close();server.kill('SIGTERM');await new Promise(r=>server.once('exit',r));fs.rmSync(dir,{recursive:true,force:true})}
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
  await c.connect(new StdioClientTransport({command:process.execPath,args:['mcp/server.js'],env:{...process.env,GAMENEST_URL:`ws://127.0.0.1:${wss.address().port}`},stderr:'pipe'}));
  assert.ok(!(await c.callTool({name:'create_room',arguments:{game:'doudizhu',name:'test'}})).isError);
  const result=await c.callTool({name:'send_message',arguments:{type:'set_avatar',data:{avatar:'😊'}}});
  assert.equal(result.isError,true);assert.match(result.content[0].text,/No server acknowledgement/);
 }finally{await c.close();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));}
});

test('ending only the stdio host pipe disconnects the AI seat even with a live game socket', {timeout:10000}, async t => {
  const {service,sleep} = require('./helpers/service');
  const {once} = require('node:events');
  const {createInterface} = require('node:readline');
  const s = await service({env:{GAMENEST_WAITING_GRACE_MS:'250'}});
  const agent = spawn(process.execPath, ['mcp/server.js'], {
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
  await c.connect(new StdioClientTransport({command:process.execPath,args:['mcp/server.js'],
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

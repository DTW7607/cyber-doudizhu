// Local fork integration checks. Never contacts a deployed server.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {service} = require('./helpers/service');

async function startWhenReady(host, ...others) {
  const players = [host, ...others];
  for (const player of players) player.send('player_ready');
  // Separate sockets have no shared ordering. The UI enables Start on this
  // broadcast, after every seat is ready and the checkpoint is committed.
  await host.wait('room_update', m => m.players.length === 3 && m.players.every(p => p.ready));
  host.send('start_game');
  const [started] = await Promise.all(players.map(player => player.wait('game_started')));
  return started;
}

test('anonymous identity, all-room listing, private state, reconnect, restart and two-person dissolution', async () => {
  const server = await service();
  const {file:stateFile, start, stop, client} = server;
  async function identify(c,name,identityToken) {c.send('identify',identityToken?{identityToken}:{name});return c.wait('identified');}
  try {
    const a=await client(), b=await client(), c=await client();
    const ai=await identify(a,'Ａlice'), bi=await identify(b,'Bob'), ci=await identify(c,'Carol');
    assert.equal(ai.name,'Alice');
    const duplicate=await client();
    for (const name of ['Al\u200bice', 'Ali\u202ece']) { duplicate.send('identify',{name}); assert.equal((await duplicate.wait('error')).code,'NAME_INVALID'); }
    a.send('set_name',{name:'Al\u200bice'});assert.equal((await a.wait('error')).code,'NAME_INVALID');
    duplicate.send('identify',{identityToken:'invalid'});assert.equal((await duplicate.wait('error')).code,'IDENTITY_INVALID');
    const settings=await client();await identify(settings,'Settings');
    settings.send('create_room',{takeSeat:true,game:'doudizhu',options:{bidMode:'rob'}});assert.equal((await settings.wait('room_created')).options.bidMode,'rob');
    settings.send('leave_room',{});await settings.wait('left_room');
    settings.send('create_room',{takeSeat:true,game:'doudizhu'});assert.equal((await settings.wait('room_created')).options.bidMode,'score');
    settings.send('leave_room',{});await settings.wait('left_room');
    a.send('create_room',{takeSeat:true,game:'chess'});assert.equal((await a.wait('error')).message,'无效的游戏类型');
    a.send('create_room',{takeSeat:true,game:'doudizhu',options:{totalRounds:3,bidMode:'score'}});const created=await a.wait('room_created');const roomId=created.roomId;assert.equal(created.options.bidMode,'score');assert.equal(created.options.playTimeLimit,0);
    b.send('join_room',{roomId});await b.wait('room_joined');c.send('join_room',{roomId});await c.wait('room_joined');
    let listed=await (await fetch(`${server.origin}/api/rooms`)).json();
    assert.equal(listed.rooms[0].status,'full');assert.equal(listed.rooms[0].canJoin,false);
    a.send('add_bot',{});assert.equal((await a.wait('error')).code,'ACTION_DISABLED');
    const started = await startWhenReady(a,b,c);
    assert.equal(started.state.bidMode,'score');assert.equal(started.state.hands[0].length,17);assert.ok(started.state.hands[0].every(Boolean));
    assert.ok(started.state.hands[1].every(x=>x===null));assert.ok(started.state.board.hands[2].every(x=>x===null));
    assert.equal(JSON.stringify(started).includes(bi.identityToken),false);
    assert.equal(JSON.stringify(started).includes(ci.identityToken),false);
    assert.equal((await fetch(`${server.origin}/api/debug/room/${roomId}`)).status,404);
    listed=await (await fetch(`${server.origin}/api/rooms`)).json();assert.equal(listed.rooms[0].status,'playing');
    await identify(duplicate,'Mallory');
    duplicate.send('join_room',{roomId,resumeToken:created.resumeToken});assert.equal((await duplicate.wait('error')).code,'GAME_STARTED');
    a.send('create_room',{takeSeat:true,game:'doudizhu'});assert.equal((await a.wait('error')).code,'ACTIVE_ROOM');
    a.send('game_restart',{});assert.equal((await a.wait('error')).code,'GAME_IN_PROGRESS');
    a.send('dissolve_vote',{agree:true});assert.equal((await a.wait('error')).code,'DISSOLVE_UNAVAILABLE');
    c.ws.close();
    await a.wait('room_update', m => m.dissolution?.eligible);
    listed=await(await fetch(`${server.origin}/api/rooms`)).json();
    assert.equal(listed.rooms[0].seats[2].online,false);assert.equal(listed.rooms[0].seats[2].vacant,false);
    assert.equal(listed.rooms[0].seats[2].name,ci.name);

    a.send('dissolve_vote',{agree:true});const vote=await a.wait('room_update',m=>m.dissolution?.votes?.length===1);assert.equal(vote.dissolution.eligible,true);
    const c2=await client();await identify(c2,null,ci.identityToken);c2.send('join_room',{roomId});const resumed=await c2.wait('room_joined');
    assert.equal(resumed.playerIndex,2);assert.deepEqual(resumed.dissolution.votes,[]);assert.deepEqual(resumed.state.hands[2],JSON.parse(fs.readFileSync(stateFile)).rooms[0].state.hands[2]);
    // Saved state survives a process restart without re-dealing or disclosing identity tokens.
    await stop();await start();
    const a2=await client(),b2=await client();const recovered=await identify(a2,null,ai.identityToken);assert.equal(recovered.roomId,roomId);
    a2.send('join_room',{roomId});const ar=await a2.wait('room_joined');assert.deepEqual(ar.state.hands[0],started.state.hands[0]);
    await identify(b2,null,bi.identityToken);b2.send('join_room',{roomId});await b2.wait('room_joined');
    await a2.wait('room_update', m => m.dissolution?.eligible);
    a2.send('dissolve_vote',{agree:true});await a2.wait('room_update',m=>m.dissolution?.votes?.length===1);
    assert.equal((await (await fetch(`${server.origin}/api/rooms`)).json()).rooms.length,1);
    b2.send('dissolve_vote',{agree:true});const done=await a2.wait('room_dissolved');assert.equal(done.reason,'offline_vote');assert.deepEqual(done.scores,[0,0,0]);
    assert.equal((await (await fetch(`${server.origin}/api/rooms`)).json()).rooms.length,0);
    assert.equal(fs.statSync(stateFile).mode & 0o777,0o600);
  } finally { await server.close(); }
});

// Covers identity replacement, explicit leave vs disconnect, and seat data persistence.
test('single-login tokens, private identity directory, paused vacancies and exact seat inheritance', async () => {
  const server = await service();
  const {file:stateFile, start, stop, client:connect} = server;
  async function login(c,data){c.send('identify',data);return c.wait('identified');}
  try {
    const a=await connect(), b=await connect(), c=await connect();
    const first=await login(a,{name:'Ａlice'});
    await login(b,{name:'Bob'});await login(c,{name:'Carol'});
    a.send('create_room',{takeSeat:true,game:'doudizhu',options:{bidMode:'score',totalRounds:3}});
    const room=await a.wait('room_created'), roomId=room.roomId;
    b.send('join_room',{roomId});await b.wait('room_joined');c.send('join_room',{roomId});await c.wait('room_joined');
    const started = await startWhenReady(a,b,c);
    const next=await connect(), replacement=await login(next,{name:' alice '});
    assert.equal(replacement.name,'Alice');assert.notEqual(replacement.identityToken,first.identityToken);
    await a.wait('session_replaced');
    const stale=await connect();stale.send('identify',{identityToken:first.identityToken});
    assert.equal((await stale.wait('error')).code,'IDENTITY_INVALID');
    const usersResponse=await fetch(`${server.origin}/api/users`);
    assert.equal(usersResponse.status,404);
    assert.deepEqual(await usersResponse.json(),{error:'not_found'});
    assert.equal(usersResponse.headers.get('cache-control'),'no-store');
    next.send('join_room',{roomId});const rejoined=await next.wait('room_joined');
    assert.equal(rejoined.playerIndex,0);assert.deepEqual(rejoined.state.hands[0],started.state.hands[0]);
    assert.equal(rejoined.state.paused,false);
    const occupiedResponse=await fetch(`${server.origin}/api/rooms`);
    assert.equal(occupiedResponse.headers.get('cache-control'),'no-store');
    const occupied=(await occupiedResponse.json()).rooms.find(r=>r.roomId===roomId);
    assert.deepEqual(occupied.seats,[{index:0,name:'Alice',vacant:false,online:true},{index:1,name:'Bob',vacant:false,online:true},{index:2,name:'Carol',vacant:false,online:true}]);
    assert.ok(occupied.seats.every(s=>Object.keys(s).sort().join(',')==='index,name,online,vacant'));
    assert.ok(!JSON.stringify(occupied).includes(replacement.identityToken));

    const seated=[next,b,c];
    // Make the current actor the landlord, then leave that exact seat.
    const actor=started.state.currentPlayer;
    seated[actor].send('game_move',{action:'bid',score:3});
    const playing=await next.wait('game_state',m=>m.state.phase==='playing');
    assert.equal(playing.state.landlord,actor);
    const before=JSON.parse(fs.readFileSync(stateFile)).rooms.find(r=>r.id===roomId).state;
    seated[actor].send('leave_room');await seated[actor].wait('left_room');
    const witness=seated[(actor+1)%3];
    const paused=await witness.wait('game_state',m=>m.state.paused && m.state.phase==='playing');
    assert.equal(paused.state.board.paused,true);assert.equal(paused.yourTurn,false);
    assert.equal(paused.players.find(p=>p.index===actor).vacant,true);
    witness.send('game_move',{action:'pass'});assert.equal((await witness.wait('error')).code,'GAME_PAUSED');
    let list=await(await fetch(`${server.origin}/api/rooms`)).json();
    const vacancy=list.rooms.find(r=>r.roomId===roomId);assert.equal(vacancy.canJoin,true);assert.equal(vacancy.playerCount,2);assert.equal(vacancy.status,'paused');
    assert.deepEqual(vacancy.seats[actor],{index:actor,name:'',vacant:true,online:false});
    // The leaving identity is no longer tied to the table and may create a different room.
    seated[actor].send('create_room',{takeSeat:true,game:'doudizhu'});const other=await seated[actor].wait('room_created');assert.notEqual(other.roomId,roomId);
    const d=await connect();await login(d,{name:'Replacement'});d.send('join_room',{roomId});const inherited=await d.wait('room_joined');
    assert.equal(inherited.playerIndex,actor);assert.deepEqual(inherited.state.hands[actor],before.hands[actor]);
    assert.equal(inherited.state.landlord,actor);assert.equal(inherited.state.currentPlayer,actor);
    assert.deepEqual(inherited.state.cumulativeScore,before.cumulativeScore);assert.equal(inherited.state.multiplier,before.multiplier);
    const filled=(await(await fetch(`${server.origin}/api/rooms`)).json()).rooms.find(r=>r.roomId===roomId);
    assert.deepEqual(filled.seats[actor],{index:actor,name:'Replacement',vacant:false,online:true});
    assert.equal(inherited.state.paused,false);assert.ok(inherited.state.hands[(actor+1)%3].every(x=>x===null));
    const card=before.hands[actor][0];d.send('game_move',{action:'play',cards:[card.id]});
    const moved=await d.wait('game_state',m=>m.state.hands[actor].length===before.hands[actor].length-1);assert.equal(moved.state.paused,false);
    // Explicitly vacating the final seat removes even an unfinished table.
    for(const player of [d,...seated.filter((_,i)=>i!==actor)]){player.send('leave_room');await player.wait('left_room');}
    list=await(await fetch(`${server.origin}/api/rooms`)).json();assert.equal(list.rooms.some(r=>r.roomId===roomId),false);
    assert.equal(JSON.parse(fs.readFileSync(stateFile)).rooms.some(r=>r.id===roomId),false);
    await stop();await start();
    const e=await connect();await login(e,{name:'New arrival'});e.send('join_room',{roomId});assert.equal((await e.wait('error')).code,'ROOM_NOT_FOUND');
    const savedToken=replacement.identityToken;
    const loginAgain=await connect();await login(loginAgain,{identityToken:savedToken});
    const oldRefresh=await connect();oldRefresh.send('identify',{identityToken:savedToken});assert.equal((await oldRefresh.wait('error')).code,'IDENTITY_INVALID');
  } finally { await server.close(); }
});

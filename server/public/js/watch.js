/* Spectators subscribe to public table state without opening a player session. */
(function () {
  'use strict';
  const ui = window.DDZUI;
  const { $, escape } = ui;
  const board = window.gameRenderers.get('doudizhu');
  const query = new URLSearchParams(location.search);
  let roomId = ui.roomCode(query.get('room') || '');
  let transport, mounted = false, current, seat = 0;
  function reset() {
    if (mounted) board.destroy();
    mounted = false;
    document.body.classList.remove('playing');
    $('watchPlayers').replaceChildren();
    $('watchStage').hidden = $('scoresBtn').hidden = $('watchSeat').hidden = true;
    ui.syncClock();
  }
  function lobby(message) {
    ui.close();
    reset();
    $('watchRoom').hidden = true;
    $('watchLobby').hidden = false;
    document.title = '观战 · 赛博斗地主';
    current = null;
    roomId = '';
    seat = 0;
    if (location.search) history.replaceState(null, '', '/watch.html');
    ui.notice(message);
    if (transport?.live) transport.request('subscribe_rooms').catch(failed);
  }
  function failed(error) {
    if (error.code === 'OFFLINE') return;
    lobby(error.code === 'ROOM_NOT_FOUND' ? '牌桌已关闭或房间号有误。' : error.message);
  }
  function render(m, perspectiveOnly = false) {
    current = m;
    $('watchLobby').hidden = true;
    $('watchRoom').hidden = false;
    const title = '观战 ' + roomId;
    $('watchTitle').textContent = title;
    document.title = title + ' · 赛博斗地主';
    $('watchStatus').textContent = '已连接';
    if (!m.state || m.phase !== 'playing') {
      if (mounted) reset();
      $('watchWaiting').hidden = false;
      ui.waiting($('watchPlayers'), m.players);
      $('watchWaitText').textContent = '牌局开始后将自动进入观战。离线留座 ' + Math.ceil(m.reconnectGraceMs / 1000) + ' 秒。';
    } else {
      if (!mounted) {
        $('watchPlayers').replaceChildren();
        $('watchWaiting').hidden = true;
        $('watchStage').hidden = $('scoresBtn').hidden = $('watchSeat').hidden = false;
        document.body.classList.add('playing');
        board.init($('boardArea'), { watching: true });
        mounted = true;
      }
      const choices = m.players.map(p => `<option value="${p.index}">${escape(p.name)}视角</option>`).join('');
      if ($('watchSeat')._choices !== choices) {
        $('watchSeat').innerHTML = $('watchSeat')._choices = choices;
        $('watchSeat').value = String(seat);
      }
      board.render(m.state, $('boardArea'), seat, m);
    }
    if (!perspectiveOnly) ui.syncClock(m.serverTime);
  }
  function receive(m) {
    if (m.type === 'room_list') {
      if (!roomId) ui.directory(m.rooms, true);
    } else if (m.type === 'room_dissolved') lobby(m.message || '牌桌已关闭。');
    else if (m.type === 'error') failed(m);
    else if (m.roomId === roomId && m.spectator) render(m);
  }
  function subscribe() {
    $('watchBtn').disabled = $('refreshRooms').disabled = false;
    ui.network(true);
    if (roomId) transport.request('watch_room', {roomId}).catch(failed);
    else transport.request('subscribe_rooms').catch(failed);
  }
  function offline() {
    $('watchBtn').disabled = $('refreshRooms').disabled = true;
    $('watchStatus').textContent = '重连中';
    ui.network(false, transport.retry);
  }

  $('watchSeat').onchange = () => { seat = Number($('watchSeat').value); if (current) render(current, true); };
  $('scoresBtn').onclick = () => {
    ui.records(current.players, current.state);
  };
  $('watchForm').onsubmit = e => {
    e.preventDefault();
    const code = ui.roomCode($('watchCode').value);
    if (!code) return ui.notice('请输入有效的房间号。');
    roomId = code;
    history.replaceState(null, '', '/watch.html?room=' + encodeURIComponent(code));
    subscribe();
  };
  $('refreshRooms').onclick = () => transport.request('subscribe_rooms').then(() => ui.toast('已刷新牌桌')).catch(failed);
  window.GNDisposeWatch = () => {
    transport.dispose();
    reset();
    ui.dispose();
  };

  if (roomId) {
    $('watchLobby').hidden = true;
    $('watchRoom').hidden = false;
    $('watchWaiting').hidden = true;
    $('watchTitle').textContent = '观战 ' + roomId;
  }
  $('watchBtn').disabled = $('refreshRooms').disabled = true;
  if (query.has('room') && !roomId) ui.notice('房间号无效，请核对后重试。');
  transport = new TableConnection({ open:subscribe, down:offline, message:receive });
  transport.connect();
})();

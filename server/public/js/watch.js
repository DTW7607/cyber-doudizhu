/* Watching is always anonymous. A local replay needs neither a seat nor a socket. */
(function () {
  'use strict';
  const ui = window.DDZUI;
  const { $, icon, escape } = ui;
  const board = window.gameRenderers.get('doudizhu');
  const query = new URLSearchParams(location.search);
  const demo = query.get('demo') === '1';
  let roomId = ui.roomCode(query.get('room') || '');
  let transport, mounted = false, current, seat = 0;
  let frames = [], cursor = 0, timer, auto = false, controller;

  function reset() {
    if (mounted) board.destroy();
    mounted = false;
    document.body.classList.remove('playing', 'replay');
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
    const title = demo ? 'AI 表演赛' : '观战 ' + roomId;
    $('watchTitle').textContent = title;
    document.title = title + ' · 赛博斗地主';
    if (!demo) $('watchStatus').textContent = '已连接';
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
        document.body.classList.toggle('replay', demo);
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

  function controls() {
    const last = frames.length - 1;
    const title = auto ? '暂停' : cursor === last ? '重播' : '播放';
    $('togglePlay').title = title;
    $('togglePlay').setAttribute('aria-label', title);
    $('togglePlay').innerHTML = icon(auto ? 'pause' : cursor === last ? 'rotate-ccw' : 'play');
    $('watchStatus').textContent = auto ? '播放中' : cursor === last ? '已结束' : '已暂停';
    $('seek').value = cursor;
    $('seek').setAttribute('aria-valuetext', (cursor ? '第 ' + cursor + ' 步' : '发牌') + '，共 ' + last + ' 步');
    $('progress').textContent = cursor + ' / ' + last;
    $('previous').disabled = cursor === 0;
    $('next').disabled = cursor === last;
  }
  function jump(to, playing = false) {
    clearTimeout(timer);
    if (!frames.length) return;
    cursor = Math.min(frames.length - 1, Math.max(0, to));
    auto = playing && cursor < frames.length - 1;
    const actions = [];
    for (const frame of frames.slice(0, cursor + 1)) {
      if (frame.action?.kind === 'redeal') actions.length = 0;
      if (frame.action) actions.push(frame.action);
    }
    render({ ...current, state:{ ...frames[cursor], actions } });
    controls();
    if (auto) timer = setTimeout(() => jump(cursor + 1, true), 1550 / Number($('speed').value));
  }
  async function newDemo() {
    clearTimeout(timer);
    auto = false;
    controller?.abort();
    controller = new AbortController();
    const pending = controller;
    const timeout = setTimeout(() => pending.abort(), 12000);
    $('watchStatus').textContent = '发牌中';
    $('playback').hidden = true;
    $('newDemo').disabled = true;
    try {
      const res = await fetch('/api/exhibition', {cache:'no-store', signal:pending.signal});
      if (!res.ok) throw Error('加载失败');
      const replay = await res.json();
      if (controller !== pending) return;
      if (!replay.frames?.length) throw Error('没有牌谱');
      frames = replay.frames;
      current = { players:replay.players, phase:'playing' };
      $('seek').max = frames.length - 1;
      $('playback').hidden = false;
      $('watchBack').href = '/';
      jump(0, !document.hidden && !$('infoDialog').open);
    } catch {
      if (controller !== pending) return;
      if (frames.length) {
        $('playback').hidden = false;
        controls();
        ui.toast('暂时无法发牌，请稍后重试。');
      } else {
        $('watchStatus').textContent = '加载失败';
        ui.sheet('未能加载表演赛', '<p>请检查网络连接后重试。</p><button class="btn primary block" id="tryDemo">重试</button><a class="btn plain block" href="/">返回大厅</a>');
        $('tryDemo').onclick = () => { ui.close(); newDemo(); };
        $('infoDialog').onclose = () => {
          if (!frames.length && !controller) location.href = '/watch.html';
        };
      }
    } finally {
      clearTimeout(timeout);
      if (controller === pending) { controller = null; $('newDemo').disabled = false; }
    }
  }

  $('watchSeat').onchange = () => { seat = Number($('watchSeat').value); if (current) render(current, true); };
  $('scoresBtn').onclick = () => {
    if (demo && auto) jump(cursor);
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
  $('togglePlay').onclick = () => jump(cursor === frames.length - 1 ? 0 : cursor, !auto);
  $('seek').oninput = e => jump(Number(e.target.value));
  $('speed').onchange = () => jump(cursor, auto);
  $('previous').onclick = () => jump(cursor - 1);
  $('next').onclick = () => jump(cursor + 1);
  $('newDemo').onclick = newDemo;
  const hide = () => { if (auto) jump(cursor); };
  const visibility = () => { if (document.hidden) hide(); };
  const rulesButton = document.querySelector('#watchRoom [data-rules]');
  window.GNDisposeWatch = () => {
    const pending = controller;
    controller = null;
    pending?.abort();
    window.removeEventListener('pagehide', hide);
    document.removeEventListener('visibilitychange', visibility);
    rulesButton.removeEventListener('click', hide);
    clearTimeout(timer);
    transport?.dispose();
    reset();
    ui.dispose();
  };

  if (demo || roomId) {
    $('watchLobby').hidden = true;
    $('watchRoom').hidden = false;
    $('watchWaiting').hidden = true;
    $('watchTitle').textContent = demo ? 'AI 表演赛' : '观战 ' + roomId;
  }
  if (demo) {
    rulesButton.addEventListener('click', hide);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', visibility);
    newDemo();
  } else {
    $('watchBtn').disabled = $('refreshRooms').disabled = true;
    if (query.has('room') && !roomId) ui.notice('房间号无效，请核对后重试。');
    transport = new TableConnection({ open:subscribe, down:offline, message:receive });
    transport.connect();
  }
})();

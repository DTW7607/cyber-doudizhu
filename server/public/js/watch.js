/* Spectators subscribe to public table state without opening a player session. */
(function () {
  'use strict';
  const ui = window.DDZUI;
  const { $, escape } = ui;
  const board = window.gameRenderers.get('doudizhu');
  const query = new URLSearchParams(location.search);
  let roomId = ui.roomCode(query.get('room') || '');
  let transport, mounted = false, current, seat = 0, result;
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
    const currentId = roomId;
    ui.clearOpening(roomId);
    $('watchCopyStatus').replaceChildren();
    current = null;
    roomId = '';
    seat = 0;
    if (location.search) history.replaceState(null, '', '/watch.html');
    const ended = result?.roomId && result.roomId === currentId;
    $('watchSummary').hidden = !ended;
    if (ended) {
      $('summaryTitle').textContent = '牌桌 ' + result.roomId + ' · 最终积分';
      $('summaryScores').textContent = result.players.map(p => p.name + ' ' + ui.signed(result.state.cumulativeScore[p.index])).join('　');
    }
    ui.notice(message);
    if (transport?.live) transport.request('subscribe_rooms').catch(failed);
  }
  function failed(error) {
    if (error.code === 'OFFLINE') return;
    lobby(error.code === 'ROOM_NOT_FOUND' ? '牌桌已关闭或房间号有误。' : error.message);
  }
  function renderWaiting(m) {
    const count = m.players.length;
    const absent = m.players.filter(p => !p.online).length;
    const unready = m.players.filter(p => !p.ready && (m.autoStart || !p.isHost)).length;
    $('watchWaiting').hidden = false;
    $('watchWaitTitle').textContent = absent ? '等待重连' : count < 3 ? '等待入座' : unready ? '等待准备' : '等待开局';
    $('watchCount').textContent = count + ' / 3 人';
    $('watchNumber').textContent = roomId;
    $('watchOptions').textContent = [m.isPrivate ? '隐藏' : '公开', ui.bids[m.options.bidMode], m.options.totalRounds + ' 局'].join(' · ');
    $('watchInvite').hidden = $('watchCopy').hidden = count === 3;
    $('copyWatchLink').hidden = count !== 3;
    if (count === 3) $('watchCopyStatus').replaceChildren();
    ui.waiting($('watchPlayers'), m.players, -1, m.autoStart);
    $('watchWaitText').textContent = absent ? '正在等待离线玩家重连。'
      : m.autoStart ? (count === 3 ? `还差 ${unready} 位玩家准备，即可自动开局。` : '三位玩家准备后自动开局。')
      : count < 3 ? '等待玩家入座，开局后自动进入观战。' : unready ? '等待其余玩家准备。' : '等待房主开始对局。';
    const policy = $('watchPolicy');
    if (m.emptyExpiresAt) {
      policy.innerHTML = `开桌者已离线，空桌将在 <time data-expire="${Number(m.emptyExpiresAt)}"></time> 后关闭。`;
    } else {
      policy.textContent = m.canCloseEmpty ? '首位玩家入座前，请保持此页打开。'
        : '你正在观战，不占座位。退出不会影响玩家。';
    }
  }

  function render(m, perspectiveOnly = false) {
    // External clients can leave immediately after the final move. Keep
    // the last public scores on this page even after the service frees the table.
    if (m.state?.phase === 'over') {
      if (!result || m.players.every(p => !p.vacant)) result = {roomId, players:m.players, state:m.state};
    } else if (m.state || result?.roomId !== roomId) result = null;
    current = m;
    $('watchLobby').hidden = true;
    $('watchRoom').hidden = false;
    const title = '观战 ' + roomId;
    const playing = !!m.state && m.phase === 'playing';
    $('watchTitle').textContent = playing ? title : '仅观战';
    if (!m.canCloseEmpty) {
      ui.clearOpening(roomId);
      if ($('closeOpening')?.closest('dialog[open]')) ui.close();
    }
    const exitText = m.canCloseEmpty ? '关闭空桌' : '退出观战';
    $('watchBack').setAttribute('aria-label', exitText);
    $('watchBack').querySelector('span').textContent = exitText;
    document.title = title + ' · 赛博斗地主';
    $('watchStatus').textContent = '已连接';
    if (!playing) {
      if (mounted) reset();
      renderWaiting(m);
    } else {
      if (!mounted) {
        ui.close();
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
      if (!perspectiveOnly) ui.refreshRecords(m.players, m.state);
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
    if (roomId) transport.request('watch_room', {roomId, openingToken:ui.openingFor(roomId)}).catch(failed);
    else transport.request('subscribe_rooms').catch(failed);
  }
  function offline() {
    $('watchBtn').disabled = $('refreshRooms').disabled = true;
    $('watchStatus').textContent = '重连中';
    ui.network(false, transport.retry);
  }

  $('summaryRecords').onclick = () => { if (result) ui.records(result.players, result.state); };
  $('copyWatchLink').onclick = async () => {
    if (!current) return;
    const status = $('watchCopyStatus');
    if (await ui.copy(location.origin + '/watch.html?room=' + encodeURIComponent(roomId), status)) {
      status.replaceChildren();
      ui.toast(ui.isLocal() ? '已复制本机观战链接' : '已复制观战链接');
    }
  };
  $('watchInvite').onclick = () => { if (current) ui.invite(current, true); };
  $('watchCopy').onclick = async () => {
    if (!current) return;
    const server = location.origin.replace(/^http/, 'ws');
    const details = [
      '房间号 ' + roomId,
      'WebSocket ' + server,
      '入座链接 ' + location.origin + '/?room=' + encodeURIComponent(roomId),
      '牌桌协议 ' + location.origin + '/agent/',
      ui.bids[current.options.bidMode] + ' · ' + current.options.totalRounds + ' 局',
      current.autoStart ? '请分别入座并准备，三位玩家准备后自动开局。' : '入座并准备后，等待房主开局。',
    ];
    const status = $('watchCopyStatus');
    if (await ui.copy(details.join('\n'), status)) {
      status.replaceChildren();
      ui.toast(ui.isLocal() ? '已复制接入信息，仅限本机使用' : '已复制房间号、服务器地址和入座链接');
    }
  };
  $('watchBack').onclick = () => {
    if (!current?.canCloseEmpty) return location.assign('/watch.html');
    ui.sheet('关闭空桌？', `<p>现在还没有玩家入座。关闭后，房间号 ${escape(roomId)} 将失效。</p>
      <button class="btn block destructive" id="closeOpening">关闭空桌</button>
      <button class="btn block plain" data-close>继续等待</button>`);
    const button = $('closeOpening');
    button.onclick = async () => {
      if (!current?.canCloseEmpty || button.disabled) return;
      button.disabled = true;
      try {
        await transport.request('leave_room');
        lobby(current?.canCloseEmpty ? '空桌已关闭。' : '已退出观战。');
      } catch (error) {
        button.disabled = false;
        ui.showError(error.message);
      }
    };
  };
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

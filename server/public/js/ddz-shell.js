/* Player session controller. Read-only viewers have a separate entry point. */
(function () {
  'use strict';
  const ui = window.DDZUI;
  const { $, icon, escape } = ui;
  const session = window.GNSession;
  const board = window.gameRenderers.get('doudizhu');
  const transport = new TableConnection({ open: connected, message: receive, down: disconnected });
  let token = session.getIdentity();
  let profile = null, room = null, identitySeat = null;
  let busy = false, ready = false, mounted = false, wasMyTurn = false;
  let pendingInvite = new URLSearchParams(location.search).get('room');
  let practice = { difficulty: 'normal', bidMode: 'score', totalRounds: 1 };
  const me = () => room?.players.find(p => p.index === room.playerIndex);
  const inPlay = () => room?.phase === 'playing' && room.state;
  const canAct = () => ready && !busy && transport.live;
  const request = (type, data) => transport.request(type, data);

  function syncControls() {
    const locked = !canAct();
    window._gnMoveBusy = locked;
    for (const item of document.querySelectorAll('[data-online], [data-join], [data-add], [data-remove]')) item.disabled = locked;
    for (const id of ['leaveBtn', 'refreshRooms', 'logoutBtn', 'editRoom']) $(id).disabled = locked;
    $('quickStart').setAttribute('aria-busy', String(busy && !room));
    if (room) {
      const hostReady = room.players.length === 3 && room.players.every(p => p.online && (p.isHost || p.ready));
      $('startGameBtn').disabled = locked || !hostReady;
      if (mounted) board.updateControls();
    }
  }
  function offlineOr(error) {
    if (error.code === 'OFFLINE') return;
    if (error.code === 'IDENTITY_INVALID') return signOut('登录已失效，请重新选择身份。');
    if (['SEAT_EXPIRED','ROOM_NOT_FOUND','NOT_IN_ROOM'].includes(error.code) && room) {
      return hall('原座位已释放，你可以重新开局或加入其他牌桌。');
    }
    ui.showError(error.message);
  }
  async function run(task) {
    if (!canAct()) return;
    busy = true;
    syncControls();
    const dialog = document.querySelector('dialog[open]');
    const error = dialog?.querySelector('.error');
    if (error) error.textContent = '';
    try { await task(); }
    catch (e) { offlineOr(e); }
    finally { busy = false; syncControls(); }
  }

  function clearBoard() {
    if (mounted) board.destroy();
    window.gamePlayers = [];
    window._ddzState = null;
    mounted = wasMyTurn = false;
    $('boardArea').replaceChildren();
    $('waitingSlots').replaceChildren();
  }
  function hall(message, clearSeat = true) {
    clearBoard();
    room = identitySeat = null;
    if (clearSeat) session.clear();
    ui.close();
    $('roomPanel').hidden = true;
    $('hallPanel').hidden = false;
    document.body.classList.remove('playing');
    document.title = '赛博斗地主';
    ui.notice(message);
    ui.syncClock();
    syncControls();
    if (transport.live) request('subscribe_rooms').catch(offlineOr);
    if (pendingInvite) showInvite();
  }
  function profileSheet(message = '') {
    $('identityTitle').textContent = profile ? '个人资料' : '选择昵称';
    $('identityName').value = profile?.name || '';
    $('identitySubmit').textContent = profile ? '保存昵称' : '使用此昵称';
    $('identityError').textContent = message;
    $('identityHelp').textContent = profile ? '修改昵称将保留当前身份。' : '同名会登录已有身份，并让原设备下线。请只使用自己的昵称。';
    $('logoutBtn').hidden = !profile;
    const recent = profile ? [] : session.getLoginHistory();
    $('userDirectory').hidden = !recent.length;
    $('userCards').replaceChildren();
    for (const user of recent) {
      const button = document.createElement('button');
      button.textContent = user.name;
      button.className = 'gn-user-card';
      button.dataset.online = '';
      button.onclick = () => login(user.name);
      $('userCards').append(button);
    }
    ui.open($('identityPanel'), message ? null : $('identityName'));
  }
  function signOut(message) {
    session.invalidateIdentity(token);
    token = '';
    profile = null;
    $('profileLabel').textContent = '游客';
    // The old server connection is revoked. Start an anonymous lobby on a
    // fresh one instead of sending another command to the revoked socket.
    transport.drop();
    hall('', false);
    profileSheet(message);
    transport.connect();
  }
  function remember(m) {
    if (m.identityToken) {
      token = m.identityToken;
      session.saveIdentity(token);
    }
    if (m.type !== 'identified') return;
    profile = { name: m.name, id: m.userId };
    identitySeat = m.roomId ? { roomId: m.roomId, resumeToken: m.resumeToken } : null;
    $('profileLabel').textContent = m.name;
    session.saveName(m.name);
    session.rememberLogin(m.name, m.userId);
  }
  async function resume() {
    try {
      await request('join_room', { ...identitySeat, resumeOnly: true });
    } catch (e) {
      if (e.code !== 'SEAT_EXPIRED' && e.code !== 'ROOM_NOT_FOUND') throw e;
      hall('原座位已释放，你可以重新开局或加入其他牌桌。');
    }
  }
  function login(name) {
    return run(async () => {
      if (!session.validName(name)) return ui.showError('请设置 1–16 个字的昵称。');
      await request(profile ? 'set_name' : 'identify', { name });
      ui.close();
      if (identitySeat) await resume();
      else { session.clear(); ui.notice(''); }
    });
  }
  function disconnected() {
    ready = false;
    syncControls();
    ui.network(false, transport.retry);
  }
  async function connected() {
    let available = false;
    try {
      const hadSeat = !!room || !!(token && session.get()?.roomId);
      if (token) {
        await request('identify', { identityToken: token });
        if (identitySeat) {
          await resume();
          if (room && pendingInvite && room.roomId !== ui.roomCode(pendingInvite)) {
            ui.toast('已恢复原牌桌。离桌后可以加入邀请的牌桌。');
          } else if (room) forgetInvite();
        } else if (hadSeat) {
          hall('原座位已过期，已为你返回大厅。');
        }
      }
      if (!room) await request('subscribe_rooms');
      available = true;
    } catch (error) {
      offlineOr(error);
      available = error.code === 'IDENTITY_INVALID';
    } finally {
      ready = available && transport.live;
      if (ready) {
        ui.network(true);
        if (!room && pendingInvite && $('identityPanel').hidden) showInvite();
      }
      syncControls();
    }
  }

  function receive(m) {
    if (m.type === 'room_list') { ui.directory(m.rooms); syncControls(); return; }
    if (m.type === 'session_replaced') return signOut('同一昵称已在其他位置登录。');
    if (m.type === 'logged_out') {
      session.logout();
      return signOut('已登出，可重新选择昵称。');
    }
    if (m.type === 'error') return offlineOr(m);
    if (m.type === 'left_room') return hall('');
    if (m.type === 'room_dissolved') return hall(m.message || '牌桌已关闭。');
    if (m.type === 'restart_requested') return ui.toast(m.by + ' 想再来一局');
    remember(m);
    if (m.type === 'identified') return;
    if (['room_created','room_joined'].includes(m.type)) {
      ui.close();
      ui.notice('');
      session.set(m);
      identitySeat = { roomId: m.roomId, resumeToken: m.resumeToken };
      room = m;
      $('hallPanel').hidden = true;
      $('roomPanel').hidden = false;
      document.title = (m.options.mode === 'practice' ? '挑战 AI' : '牌桌 ' + m.roomId) + ' · 赛博斗地主';
    } else if (room && ['room_update','player_left','game_started','game_state'].includes(m.type)) {
      if (m.type === 'game_started') clearBoard();
      room = { ...room, ...m };
      if (room.state) room.state.paused = room.paused;
    } else return;
    render();
  }
  function render() {
    const practice = room.options.mode === 'practice';
    const badge = $('roomBadge');
    badge.innerHTML = practice ? icon('bot') + '挑战 AI' : `<span class="code">${escape(room.roomId)}</span>${icon('share-2')}`;
    badge.title = practice ? 'AI 对局详情' : '查看房间号与邀请链接';
    $('scoresBtn').hidden = !inPlay();
    $('waitingRoom').hidden = !!inPlay();
    $('gameStage').hidden = !inPlay();
    document.body.classList.toggle('playing', !!inPlay());
    if (inPlay()) {
      if (!mounted) {
        ui.close();
        board.init($('boardArea'), {
          leave, invite, addBot,
          vote: agree => run(() => request('dissolve_vote', { agree })),
          again: () => run(async () => {
            if (me().isHost) return request('game_restart');
            await request('request_restart');
            ui.toast('已请房主再来一场');
          }),
          returnToRoom: () => run(() => request('return_to_room')),
        });
        mounted = true;
      }
      window.gamePlayers = room.players;
      window._ddzState = room.state;
      board.render(room.state, $('boardArea'), room.playerIndex, room);
      const myTurn = !room.paused && room.state.currentPlayer === room.playerIndex &&
        ['bidding','playing'].includes(room.state.phase);
      if (myTurn && !wasMyTurn) playCue();
      wasMyTurn = myTurn;
    } else {
      if (mounted) clearBoard();
      const p = me();
      ui.waiting($('waitingSlots'), room.players, p.index);
      $('gameOptions').textContent = [room.isPrivate ? '隐藏' : '公开', ui.bids[room.options.bidMode] || '叫分制', room.options.totalRounds + ' 局'].join(' · ');
      $('editRoom').hidden = !p.isHost;
      $('readyBtn').hidden = p.isHost;
      $('readyBtn').textContent = p.ready ? '取消准备' : '准备';
      $('readyBtn').className = p.ready ? 'btn neutral' : 'btn primary';
      $('startGameBtn').hidden = !p.isHost;
      const absent = room.players.some(p => !p.online);
      const unready = room.players.some(p => !p.ready && !p.isHost);
      $('waitingStatus').textContent = absent ? '等待离线玩家回来，超时后会释放座位。'
        : room.players.length < 3 ? (p.isHost ? '还有空位，可以邀请好友或添加 AI。' : '等待其他玩家入座。')
        : unready ? '所有牌友准备后，房主就能开局。'
        : p.isHost ? '牌友已就位，可以开局了。' : '已就位，等待房主开始。';
      $('seatPolicy').textContent = `断线后留座 ${Math.ceil(room.reconnectGraceMs / 1000)} 秒，主动离桌会立即让出座位。`;
    }
    ui.syncClock(room.serverTime);
    syncControls();
  }

  function settings() {
    $('practiceForm').elements.difficulty.value = practice.difficulty;
    $('practiceBid').value = practice.bidMode;
    $('practiceRounds').value = practice.totalRounds;
    ui.open($('settingsPanel'));
  }
  function summary() {
    $('practiceSummary').textContent = `${ui.difficulties[practice.difficulty]}难度 · ${ui.bids[practice.bidMode]} · ${practice.totalRounds} 局`;
  }
  function validOptions(o) {
    return Object.hasOwn(ui.bids, o?.bidMode) && Number.isInteger(o.totalRounds) && o.totalRounds >= 1 && o.totalRounds <= 30;
  }
  function openTable(type, data) {
    return run(async () => {
      if (!profile) await request('identify', { guest: true });
      if (identitySeat) return resume();
      try { await request(type, data); }
      catch (e) {
        if (e.code === 'CONFIRM_VACANCY') return confirmReplacement(data.roomId);
        throw e;
      }
    });
  }
  function confirmReplacement(id) {
    ui.sheet('接替空位？', `<p>你将接手牌桌 ${escape(id)} 上空位的手牌和积分。</p>
      <button class="btn primary block" id="replaceSeat" data-online>接替入座</button>
      <button class="btn plain block" data-close>取消</button>`);
    $('replaceSeat').onclick = () => join(id, true);
  }
  function join(roomId, acceptVacancy = false) {
    const code = ui.roomCode(roomId);
    if (!code) return ui.showError('请输入有效的房间号。');
    return openTable('join_room', { roomId: code, acceptVacancy });
  }
  function forgetInvite() {
    if (pendingInvite == null) return;
    pendingInvite = null;
    const url = new URL(location.href);
    url.searchParams.delete('room');
    history.replaceState(null, '', url);
  }
  function showInvite() {
    const code = ui.roomCode(pendingInvite || '');
    forgetInvite();
    if (!code) return ui.notice('房间号无效，请核对邀请链接。');
    $('joinCode').value = code;
    showJoin();
  }
  function showJoin() {
    $('joinForm').querySelector('.error').textContent = '';
    ui.open($('joinPanel'), $('joinCode'));
  }
  function tableOptions(edit = false) {
    $('createForm').dataset.edit = String(edit);
    $('createTitle').textContent = edit ? '牌桌设置' : '创建牌桌';
    $('createBtn').textContent = edit ? '保存设置' : '创建牌桌';
    $('roundCount').value = edit ? room.options.totalRounds : 3;
    $('bidMode').value = edit ? room.options.bidMode : 'score';
    $('privateTable').checked = edit && room.isPrivate;
    $('createForm').querySelector('.error').textContent = '';
    ui.open($('createPanel'));
  }
  function saveRoom() {
    const options = { totalRounds: Number($('roundCount').value), bidMode: $('bidMode').value, isPrivate: $('privateTable').checked };
    if (!validOptions(options)) return ui.showError('请选择有效的叫牌方式和 1–30 局。');
    if ($('createForm').dataset.edit !== 'true') return openTable('create_room', { game: 'doudizhu', options });
    run(async () => {
      for (const [key, value] of Object.entries(options)) {
        const previous = key === 'isPrivate' ? room.isPrivate : room.options[key];
        if (previous !== value) await request('set_option', { key, value });
      }
      ui.close();
    });
  }

  function invite() {
    if (room.options.mode === 'practice') {
      return ui.sheet('挑战 AI', `<p>${ui.difficulties[room.options.difficulty]}难度 · ${ui.bids[room.options.bidMode]} · ${room.state.totalRounds} 局</p>
        <p class="note">练习桌不会在大厅公开列出。断线后留座 ${room.reconnectGraceMs / 1000} 秒。</p>`);
    }
    const id = room.roomId, url = location.origin + '/?room=' + encodeURIComponent(id);
    const local = /^(?:localhost\.?|127\..*|0\.0\.0\.0|\[::1\])$/i.test(location.hostname);
    ui.sheet('邀请好友', `<div class="invite">
      <img src="/qr?room=${encodeURIComponent(id)}" width="200" alt="扫码加入本桌">
      <p class="code">${escape(id)}</p>
      ${local ? '<p class="note">当前链接和二维码仅限本机。跨设备邀请请用局域网或公网地址打开大厅。</p>' : ''}
      <p class="note" id="copyState" role="status">${local ? '' : '扫码或输入房间号，加入同一张牌桌。'}</p>
      <div class="row"><button class="btn neutral" id="copyCode">复制房间号</button>
      <button class="btn primary" id="shareLinkBtn">${icon('link')}${navigator.share ? '分享邀请' : '复制链接'}</button></div>
      <div class="row">
        <a class="btn plain" href="/agent/?room=${encodeURIComponent(id)}" target="_blank" rel="noopener">${icon('code-xml')}AI 接入</a>
        <a class="btn plain" href="/watch.html?room=${encodeURIComponent(id)}" target="_blank" rel="noopener">${icon('eye')}打开观战页</a>
      </div>
    </div>`);
    $('dialogBody').querySelector('img').onerror = event => {
      event.target.hidden = true;
      if (event.target.isConnected) $('copyState').textContent = '二维码加载失败，请复制链接或房间号。';
    };
    $('copyCode').onclick = () => ui.copy(id, $('copyState'));
    $('shareLinkBtn').onclick = async () => {
      if (navigator.share) {
        try { await navigator.share({ title: '一起斗地主', url }); return; }
        catch (e) { if (e.name === 'AbortError') return; }
      }
      await ui.copy(url, $('copyState'));
    };
  }
  function addBot(index) {
    ui.sheet('添加 AI 牌友', `<p class="note">${inPlay() ? 'AI 将接替本座位的余牌和积分，本局结束前不能移除。' : 'AI 会自动准备。开局前可以移除，腾出座位给好友。'}</p>
      <label for="botLevel">AI 难度</label>
      <select id="botLevel"><option value="easy">轻松</option><option value="normal" selected>标准</option><option value="hard">高手</option></select>
      <button id="confirmBot" class="btn primary block" data-online>确认添加</button>`);
    $('confirmBot').onclick = () => run(async () => {
      await request('add_bot', {index, difficulty: $('botLevel').value});
      ui.close();
    });
  }
  function leave() {
    if (!inPlay() || room.state.phase === 'over') return doLeaveRoom();
    const alone = room.players.every(p => p.index === room.playerIndex || p.isBot || p.vacant);
    ui.sheet('离开牌桌？', `<p>${alone ? '离桌后本桌将关闭，当前对局无法恢复。'
      : '离桌后会立即让出座位，其他人可以接手你的牌和积分。'}</p>
      <button class="btn destructive block" id="confirmLeave" data-online>确认离桌</button>
      <button class="btn plain block" data-close>继续对局</button>`);
    $('confirmLeave').onclick = doLeaveRoom;
  }
  function doLeaveRoom() { return run(() => request('leave_room')); }
  function move(data) {
    if (!inPlay() || room.paused) return;
    return run(() => request('game_move', { ...data, expectedRevision: room.state.revision }));
  }
  window.makeGameMove = move;
  window.doLeaveRoom = doLeaveRoom;

  let soundOn = false, audio;
  function playCue() {
    if (!soundOn || !audio) return;
    const tone = audio.createOscillator(), volume = audio.createGain();
    tone.frequency.value = 660;
    volume.gain.setValueAtTime(.07, audio.currentTime);
    volume.gain.exponentialRampToValueAtTime(.001, audio.currentTime + .18);
    tone.connect(volume);
    volume.connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + .2);
  }
  function syncSound() {
    const button = $('muteBtn');
    button.innerHTML = icon(soundOn ? 'volume-2' : 'volume-x');
    button.title = (soundOn ? '关闭' : '开启') + '回合提示音';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(soundOn));
  }
  function enableAudio() {
    if (!soundOn) return;
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) { soundOn = false; syncSound(); return; }
    audio ||= new Context();
    audio.resume().catch(() => {});
  }

  try {
    soundOn = localStorage.getItem('gn_sound') === 'on';
    const options = JSON.parse(localStorage.getItem('ddz_practice'));
    if (validOptions(options) && Object.hasOwn(ui.difficulties, options.difficulty)) practice = options;
  } catch {}
  syncSound();
  summary();
  document.addEventListener('pointerdown', enableAudio, { once: true });
  document.addEventListener('keydown', enableAudio, { once: true });
  $('muteBtn').onclick = () => {
    soundOn = !soundOn;
    enableAudio();
    try { localStorage.setItem('gn_sound', soundOn ? 'on' : 'off'); } catch {}
    syncSound();
    playCue();
  };
  $('practiceSettings').onclick = settings;
  $('practiceForm').onsubmit = e => {
    e.preventDefault();
    const options = { difficulty: e.target.elements.difficulty.value, bidMode: $('practiceBid').value, totalRounds: Number($('practiceRounds').value) };
    if (!validOptions(options)) return ui.showError('请选择 1–30 局。');
    practice = options;
    try { localStorage.setItem('ddz_practice', JSON.stringify(practice)); } catch {}
    summary();
    ui.close();
  };
  $('quickStart').onclick = () => openTable('create_room', { game:'doudizhu', options:{ ...practice, mode:'practice' } });
  $('renameBtn').onclick = () => profileSheet();
  $('identityForm').onsubmit = e => { e.preventDefault(); login($('identityName').value); };
  $('logoutBtn').onclick = () => run(() => request('logout'));
  $('openCreate').onclick = () => tableOptions();
  $('editRoom').onclick = () => tableOptions(true);
  $('createForm').onsubmit = e => { e.preventDefault(); saveRoom(); };
  $('openJoin').onclick = showJoin;
  $('joinForm').onsubmit = e => { e.preventDefault(); join($('joinCode').value); };
  $('watchCodeBtn').onclick = () => {
    const code = ui.roomCode($('joinCode').value);
    if (code) location.href = '/watch.html?room=' + encodeURIComponent(code);
    else ui.showError('请输入有效的房间号。');
  };
  $('roomsList').onclick = event => {
    const button = event.target.closest('[data-join]');
    if (!button) return;
    const id = button.dataset.join;
    if (button.hasAttribute('data-replace')) return confirmReplacement(id);
    return join(id);
  };
  $('refreshRooms').onclick = () => run(async () => { await request('subscribe_rooms'); ui.toast('已刷新牌桌'); });
  $('waitingSlots').onclick = e => {
    const item = e.target.closest('button');
    if (!item) return;
    if (item.hasAttribute('data-add')) addBot(Number(item.dataset.add));
    if (item.hasAttribute('data-remove')) run(() => request('remove_bot', {index: Number(item.dataset.remove)}));
  };
  $('inviteBtn').onclick = $('roomBadge').onclick = invite;
  $('readyBtn').onclick = () => run(() => request('player_ready', { ready: !me().ready }));
  $('startGameBtn').onclick = () => run(() => request('start_game', { ready: true }));
  $('scoresBtn').onclick = () => ui.records(room.players, room.state);
  $('leaveBtn').onclick = leave;

  window.GNDisposeApp = () => {
    transport.dispose();
    ui.dispose();
    clearBoard();
    audio?.close();
  };
  syncControls();
  transport.connect();
})();

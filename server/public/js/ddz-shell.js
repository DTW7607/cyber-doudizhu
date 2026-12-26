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
  const me = () => room?.players.find(p => p.index === room.playerIndex);
  const inPlay = () => room?.phase === 'playing' && room.state;
  const canAct = () => ready && !busy && transport.live;
  const request = (type, data) => transport.request(type, data);

  function syncControls() {
    const locked = !canAct();
    window._gnMoveBusy = locked;
    for (const item of document.querySelectorAll('[data-online], [data-join]')) item.disabled = locked;
    for (const id of ['leaveBtn', 'refreshRooms', 'logoutBtn', 'editRoom']) $(id).disabled = locked;
    $('hallPanel').setAttribute('aria-busy', String(busy && !room));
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
    if (!room && !document.querySelector('dialog[open]') && ['ROOM_NOT_FOUND','GAME_STARTED','GAME_OVER'].includes(error.code)) {
      return joinError(error.message);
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
      syncControls();
      if (ready) {
        ui.network(true);
        if (!room && pendingInvite && $('identityPanel').hidden) showInvite();
      }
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
      joinError('');
      $('joinCode').value = '';
      document.title = '牌桌 ' + m.roomId + ' · 赛博斗地主';
    } else if (room && ['room_update','player_left','game_started','game_state'].includes(m.type)) {
      if (m.type === 'game_started') clearBoard();
      room = { ...room, ...m };
      if (room.state) room.state.paused = room.paused;
    } else return;
    render();
  }
  function render() {
    const badge = $('roomBadge');
    badge.innerHTML = `${inPlay() ? '' : '<span>房号</span>'}<span class="code">${escape(room.roomId)}</span>${icon('share-2')}`;
    badge.setAttribute('aria-label', '房间号 ' + room.roomId + '，查看邀请链接');
    $('scoresBtn').hidden = !inPlay();
    $('waitingRoom').hidden = !!inPlay();
    $('gameStage').hidden = !inPlay();
    document.body.classList.toggle('playing', !!inPlay());
    if (inPlay()) {
      if (!mounted) {
        ui.close();
        board.init($('boardArea'), {
          leave, invite,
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
      const vacant = 3 - room.players.length;
      $('inviteBtn').hidden = !p.isHost || !vacant;
      $('startGameBtn').hidden = !p.isHost || !!vacant;
      const absent = room.players.filter(p => !p.online).length;
      const unready = room.players.filter(p => !p.ready && !p.isHost).length;
      $('seatCount').textContent = `${room.players.length} / 3 人`;
      $('waitingStatus').textContent = absent ? `等待 ${absent} 位玩家重连，超时后将释放座位。`
        : vacant ? `还差 ${vacant} 位玩家入座。`
        : !p.isHost && !p.ready ? '三人已到齐，请确认准备。'
        : unready ? `等待 ${unready} 位玩家准备。`
        : p.isHost ? '其他玩家已准备，可以开局。' : '已准备，等待房主开局。';
      $('seatPolicy').textContent = `断线后留座 ${Math.ceil(room.reconnectGraceMs / 1000)} 秒，主动离桌立即释放座位。`;
    }
    ui.syncClock(room.serverTime);
    syncControls();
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
        if (type === 'join_room' && e.code === 'GAME_STARTED') $('joinCode').value = data.roomId;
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
  function joinError(message) {
    $('joinError').textContent = message;
    if (message) $('joinCode').setAttribute('aria-invalid', 'true');
    else $('joinCode').removeAttribute('aria-invalid');
  }
  function codeFromField() {
    const code = ui.roomCode($('joinCode').value);
    if (!code) {
      joinError('请输入有效的房间号。');
      $('joinCode').focus();
    }
    return code;
  }
  function join(roomId, acceptVacancy = false) {
    const code = ui.roomCode(roomId);
    if (!code) return;
    joinError('');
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
    joinError('');
    $('joinBtn').focus({preventScroll:true});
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
    if ($('createForm').dataset.edit !== 'true') return openTable('create_room', { game: 'doudizhu', takeSeat: true, options });
    run(async () => {
      for (const [key, value] of Object.entries(options)) {
        const previous = key === 'isPrivate' ? room.isPrivate : room.options[key];
        if (previous !== value) await request('set_option', { key, value });
      }
      ui.close();
    });
  }

  function invite() {
    const id = room.roomId, url = location.origin + '/?room=' + encodeURIComponent(id);
    const local = /^(?:localhost\.?|127\..*|0\.0\.0\.0|\[::1\])$/i.test(location.hostname);
    const title = room.players.filter(p => !p.vacant).length < 3 ? '邀请入座' : '分享牌桌';
    ui.sheet(title, `<div class="invite">
      ${local ? '' : `<img src="/qr?room=${encodeURIComponent(id)}" width="200" alt="扫码查看本桌">`}
      <p class="code">${escape(id)}</p>
      <p class="note">${local ? '当前链接仅限本机。跨设备分享请用局域网或公网地址打开大厅。' : '扫码或输入房间号，选择入座或观战。'}</p>
      <p class="note" id="copyState" role="status"></p>
      <div class="row"><button class="btn ${local ? 'primary' : 'neutral'}" id="copyCode">复制房间号</button>
      <button class="btn ${local ? 'neutral' : 'primary'}" id="shareLinkBtn">${icon('link')}${local ? '复制本机链接' : navigator.share ? '分享链接' : '复制链接'}</button></div>
      <a class="btn plain" href="/watch.html?room=${encodeURIComponent(id)}" target="_blank" rel="noopener">${icon('eye')}打开观战页</a>
    </div>`);
    const qr = $('dialogBody').querySelector('img');
    if (qr) qr.onerror = () => {
      qr.hidden = true;
      if (qr.isConnected) $('copyState').textContent = '二维码加载失败，请复制链接或房间号。';
    };
    $('copyCode').onclick = () => ui.copy(id, $('copyState'));
    $('shareLinkBtn').onclick = async () => {
      if (!local && navigator.share) {
        try { await navigator.share({ title: '一起斗地主', url }); return; }
        catch (e) { if (e.name === 'AbortError') return; }
      }
      await ui.copy(url, $('copyState'));
    };
  }
  function leave() {
    if (!inPlay() || room.state.phase === 'over') return doLeaveRoom();
    const alone = room.players.every(p => p.index === room.playerIndex || p.vacant);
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
  } catch {}
  syncSound();
  $('entryCards').innerHTML = ['c', 'h', 's'].map(suit => CardUI.render({rank: 'A', suit})).join('');
  document.addEventListener('pointerdown', enableAudio, { once: true });
  document.addEventListener('keydown', enableAudio, { once: true });
  $('muteBtn').onclick = () => {
    soundOn = !soundOn;
    enableAudio();
    try { localStorage.setItem('gn_sound', soundOn ? 'on' : 'off'); } catch {}
    syncSound();
    playCue();
  };
  $('renameBtn').onclick = () => profileSheet();
  $('identityForm').onsubmit = e => { e.preventDefault(); login($('identityName').value); };
  $('logoutBtn').onclick = () => run(() => request('logout'));
  $('openCreate').onclick = () => tableOptions();
  $('editRoom').onclick = () => tableOptions(true);
  $('createForm').onsubmit = e => { e.preventDefault(); saveRoom(); };
  $('joinCode').oninput = () => joinError('');
  $('joinForm').onsubmit = e => { e.preventDefault(); join(codeFromField()); };
  $('watchCodeBtn').onclick = () => {
    const code = codeFromField();
    if (code) location.href = '/watch.html?room=' + encodeURIComponent(code);
  };
  $('roomsList').onclick = event => {
    const button = event.target.closest('[data-join]');
    if (!button) return;
    const id = button.dataset.join;
    if (button.hasAttribute('data-replace')) return confirmReplacement(id);
    return join(id);
  };
  $('refreshRooms').onclick = () => run(async () => { await request('subscribe_rooms'); ui.toast('已刷新牌桌'); });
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

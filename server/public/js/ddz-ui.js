/* Shared presentation for players and anonymous spectators. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  const icon = name => `<svg class="icon icon-${name}" aria-hidden="true" focusable="false"><use href="/assets/icons.svg#${name}"></use></svg>`;
  const signed = n => n > 0 ? '+' + n : String(n ?? 0);
  const bids = { score:'叫分制', rob:'叫抢制' };
  const types = {
    single:'单张', pair:'对子', triple:'三张', triple_one:'三带一', triple_two:'三带二',
    straight:'顺子', consecutive_pairs:'连对', plane:'飞机', plane_wings_1:'飞机带单',
    plane_wings_2:'飞机带对', four_two:'四带二', four_two_pairs:'四带两对', bomb:'炸弹', rocket:'王炸',
  };
  const status = { waiting:'待入座', full:'已满座', paused:'已暂停', playing:'对局中', finished:'已结束' };
  const labels = { pass:'不出', call:'叫地主', noCall:'不叫', rob:'抢地主', noRob:'不抢', redeal:'无人叫地主，重新发牌' };
  const roomCode = value => {
    const code = value.trim().toUpperCase();
    return /^[A-Z0-9]{1,8}$/.test(code) ? code : '';
  };
  const actionText = action => {
    if (!action) return '';
    if (action.kind === 'bid') return action.score ? action.score + ' 分' : '不叫';
    if (action.kind === 'play') return types[action.type] || '出牌';
    return labels[action.kind] || '';
  };
  let toastTimer, clockOffset = 0, clockTimer;
  const toast = text => {
    clearTimeout(toastTimer);
    const el = $('shellToast');
    el.hidden = !text;
    el.textContent = text || '';
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  };
  const notice = text => {
    const el = $('persistentStatus');
    el.textContent = text || '';
    el.hidden = !text;
  };

  function close(panel = document.querySelector('dialog[open]')) {
    if (!panel) return;
    if (panel.close) panel.close();
    else panel.removeAttribute('open');
    panel.hidden = true;
    const trigger = panel._trigger;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  }
  function open(panel, focus) {
    const existing = document.querySelector('dialog[open]');
    if (existing && existing !== panel) close(existing);
    if (existing !== panel) {
      panel._trigger = document.activeElement;
      panel.hidden = false;
      if (panel.showModal) panel.showModal();
      else panel.setAttribute('open','');
      panel.scrollTop = 0;
    }
    if (focus) focus.focus({ preventScroll: true });
  }
  function sheet(title, html) {
    $('infoDialog').querySelector('.error')?.remove();
    $('dialogTitle').textContent = title;
    $('dialogBody').innerHTML = html;
    open($('infoDialog'));
  }
  function showError(text) {
    const panel = document.querySelector('dialog[open]');
    if (!panel) return toast(text);
    let error = panel.querySelector('.error');
    if (!error) {
      error = document.createElement('p');
      error.className = 'error';
      error.setAttribute('role', 'alert');
      panel.append(error);
    }
    error.textContent = text;
    error.scrollIntoView?.({ block: 'nearest' });
  }
  function updateClock() {
    clearTimeout(clockTimer);
    const items = document.querySelectorAll('time[data-expire]');
    let active = false;
    for (const item of items) {
      const seconds = Math.max(0, Math.ceil((Number(item.dataset.expire) - Date.now() - clockOffset) / 1000));
      item.textContent = seconds > 0 ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : '同步中';
      if (seconds) active = true;
    }
    if (active) clockTimer = setTimeout(updateClock, 500);
  }
  function syncClock(serverTime) {
    if (serverTime) clockOffset = serverTime - Date.now();
    updateClock();
  }
  function away(player) {
    return player.expiresAt ? `留座 <time data-expire="${Number(player.expiresAt)}"></time>` : '已离线';
  }
  function network(online, retry) {
    const el = $('connectionState');
    el.hidden = online;
    if (online) el.replaceChildren();
    else {
      el.innerHTML = '连接中断，正在重连…<button>立即重试</button>';
      el.querySelector('button').onclick = retry;
    }
  }
  function directory(rooms, watchOnly = false) {
    $('roomCount').textContent = rooms.length ? String(rooms.length) : '';
    const list = $('roomsList');
    if (!rooms.length) {
      list.innerHTML = `<div class="empty">${icon('gallery-horizontal-end')}<strong>暂无公开牌桌</strong>
        <span>${watchOnly ? '有房间号可直接观战。' : '新开的公开牌桌会自动显示在这里。'}</span></div>`;
      return;
    }
    const focused = list.contains(document.activeElement) ? document.activeElement.id : '';
    list.innerHTML = rooms.map(room => {
      const id = escape(room.roomId);
      const seats = room.seats.filter(p => !p.vacant).map(p => {
        const name = p.name + (!p.online ? '（离线）' : '');
        return `<span>${icon('user-round')}<b class="ellipsis" title="${escape(name)}">${escape(name)}</b></span>`;
      }).join('');
      const action = room.status === 'paused' ? '接替' : '入座';
      const progress = room.currentRound ? `第 ${room.currentRound}/${room.totalRounds} 局` : `${room.totalRounds || 3} 局`;
      return `<article class="room-row">
        <div class="room-id"><strong>${id}</strong><span class="tag ${room.canJoin ? 'open' : ''}">${status[room.status] || '等待中'}</span>
        <small>${Number(room.playerCount)} / 3 人 · ${bids[room.bidMode] || '叫分制'} · ${escape(progress)}</small></div>
        <div class="room-seats">${seats}</div>
        <div class="row room-ctas">
          <a class="btn ${watchOnly ? 'secondary' : 'plain'}" href="/watch.html?room=${encodeURIComponent(room.roomId)}" id="watch-${id}" aria-label="观战 ${id}">观战</a>
          ${room.canJoin && !watchOnly ? `<button class="btn primary" id="join-${id}" data-join="${id}" ${room.status === 'paused' ? 'data-replace' : ''} aria-label="${action} ${id}">${action}</button>` : ''}
        </div></article>`;
    }).join('');
    if (focused) $(focused)?.focus({ preventScroll: true });
  }
  function waiting(target, players, me = -1, autoStart = false) {
    target.innerHTML = [0,1,2].map(index => {
      const p = players.find(p => p.index === index && !p.vacant);
      const own = me === index;
      const style = !p ? 'free' : own ? 'own' : '';
      const avatar = !p ? 'armchair' : p.isHost ? 'crown' : 'user-round';
      const sub = !p ? '等待入座' : (p.isHost ? '房主' : '玩家') + (own ? ' · 我' : '');
      let detail;
      if (!p) detail = '';
      else if (!p.online) detail = `<span class="wait-state offline">${away(p)}</span>`;
      else if (p.ready || (p.isHost && !autoStart)) detail = `<span class="wait-state ok">${p.isHost && !p.ready ? '在线' : '已准备'}</span>`;
      else detail = '<span class="wait-state">未准备</span>';
      return `<div class="panel gn-wait-seat ${style}">
        <span class="avatar">${icon(avatar)}</span>
        <span class="wait-name"><strong class="ellipsis" title="${escape(p?.name)}">${escape(p?.name || '空位')}</strong><small>${sub}</small></span>
        ${detail}</div>`;
    }).join('');
    updateClock();
  }

  function rules() {
    sheet('玩法规则', `<div class="rules">
      <p>三人一桌，地主独自对抗两位农民。任意一人先出完手牌，所在一方获胜。</p>
      <h3>决定地主</h3>
      <ul><li>叫分制下，依次叫 1–3 分或不叫，只能加分。最高分成为地主，叫 3 分立即确定。</li>
      <li>叫抢制下，先叫地主，再由有资格的玩家抢地主。叫地主从 3 倍起，每抢一次翻倍。</li>
      <li>无人叫牌会重新发牌。地主获得 3 张底牌并先出。</li></ul>
      <h3>出牌与选牌</h3>
      <p>点按或划过手牌选择，再点一次可取消。「提示」会依次选中可出的组合，由你确认出牌。键盘可用方向键移到另一张牌，空格键选中。</p>
      <ul><li>大小顺序为 3 到 A、2、小王、大王。跟牌须同牌型、同长度且更大，连续两家不出后，上一手重新领出。</li>
      <li>可出单张、对子、三张、三带一、三带二、顺子、连对、飞机及四带二（两张或两对）。顺子至少五张，连对至少三对，飞机至少两组三张，可带等组数的单张或对子。顺子、连对及飞机主体不含 2 和王。</li>
      <li>炸弹可压其他普通牌型，王炸最大。</li></ul>
      <h3>计分与续局</h3>
      <p>底分 1。叫分确定初始倍数，炸弹、王炸、春天和反春天各翻倍，最高 128 倍。地主得失是每名农民的两倍。最后一局三人都同意，可追加 3 局。积分跟随本桌座位。</p>
      <h3>离线与离桌</h3>
      <p>开桌默认仅观战，三位玩家各自入座并准备后自动开局。选择「入座参与」开桌时，另两位准备后由房主开局。</p>
      <p>临时断线会留座，超时自动释放，三人未到齐时对局暂停。主动离桌立即让出座位，其他人可接手余牌和本桌积分。最后一个座位释放后，牌桌自动关闭。</p>
    </div>`);
  }

  function refreshRecords(players, state) {
    const panel = $('infoDialog');
    if (!panel?.open || !panel.querySelector('.records')) return;
    const log = panel.querySelector('.log');
    // Keep the top live. If someone scrolled down to earlier plays, preserve
    // their place when a new entry is inserted at the front of the log.
    const offset = log?.scrollTop > 0 ? log.scrollHeight - log.scrollTop : null;
    const scroll = panel.scrollTop;
    records(players, state);
    const next = panel.querySelector('.log');
    if (offset !== null && next) next.scrollTop = Math.max(0, next.scrollHeight - offset);
    panel.scrollTop = scroll;
  }
  function records(players, state) {
    const name = i => escape(players.find(p => p.index === i)?.name || '空位');
    const scores = (state?.cumulativeScore || [0, 0, 0]).map((score,i) =>
      `<tr><td>${name(i)}</td><td>${signed(score)}</td></tr>`).join('');
    const history = (state?.roundHistory || []).slice().reverse().map(r =>
      `<tr><td>${Number(r.round)} · ${r.winner === -2 ? '地主' : '农民'}胜</td>${r.deltas.map(n => `<td>${signed(n)}</td>`).join('')}</tr>`).join('');
    const log = (state?.actions || []).slice().reverse().map(a =>
      `<p><span class="ellipsis">${name(a.index)}</span><span>${actionText(a)} ${escape(a.cards?.join(' '))}</span></p>`).join('');
    sheet('对局记录', `<div class="records">
      <table><thead><tr><th>座位</th><th>本桌积分</th></tr></thead><tbody>${scores}</tbody></table>
      <section><h3>本局出牌</h3>${log ? `<div class="log">${log}</div>` : '<p class="note">本局还没有记录。</p>'}</section>
      ${history ? `<section><h3>历史计分</h3><table><thead><tr><th>局次</th><th>${name(0)}</th><th>${name(1)}</th><th>${name(2)}</th></tr></thead><tbody>${history}</tbody></table></section>` : ''}
    </div>`);
  }

  const isLocal = () => /^(?:localhost\.?|127\..*|0\.0\.0\.0|\[::1\])$/i.test(location.hostname);
  function invite(room, watching = false) {
    const id = room.roomId, url = location.origin + '/?room=' + encodeURIComponent(id);
    const local = isLocal();
    const title = room.players.filter(p => !p.vacant).length < 3 ? '邀请入座' : '分享牌桌';
    sheet(title, `<div class="invite">
      ${local ? '' : `<img src="/qr?room=${encodeURIComponent(id)}" width="200" alt="扫码查看本桌">`}
      <p class="code">${escape(id)}</p>
      <p class="note">${local ? '当前链接仅限本机。跨设备分享请用局域网或公网地址打开大厅。' : '扫码或输入房间号，选择入座或观战。'}</p>
      <p class="note" id="copyState" role="status"></p>
      <div class="row"><button class="btn ${local ? 'primary' : 'neutral'}" id="copyCode">复制房间号</button>
      <button class="btn ${local ? 'neutral' : 'primary'}" id="shareLinkBtn">${icon('link')}${local ? '复制本机链接' : navigator.share ? '分享链接' : '复制链接'}</button></div>
      ${watching ? '' : `<a class="btn plain" href="/watch.html?room=${encodeURIComponent(id)}" target="_blank" rel="noopener">${icon('eye')}打开观战页</a>`}
    </div>`);
    const qr = $('dialogBody').querySelector('img');
    if (qr) qr.onerror = () => {
      qr.hidden = true;
      if (qr.isConnected) $('copyState').textContent = '二维码加载失败，请复制链接或房间号。';
    };
    $('copyCode').onclick = () => copy(id, $('copyState'));
    $('shareLinkBtn').onclick = async () => {
      if (!local && navigator.share) {
        try { await navigator.share({ title: '一起斗地主', url }); return; }
        catch (e) { if (e.name === 'AbortError') return; }
      }
      await copy(url, $('copyState'));
    };
  }

  // The initial empty-table claim is scoped to this tab. Never put it in a
  // share URL, player storage, or the public invitation text.
  const openingKey = 'ddz_empty_opening';
  function saveOpening(roomId, token) {
    try { sessionStorage.setItem(openingKey, JSON.stringify({roomId,token})); }
    catch { history.replaceState({opening:{roomId,token}}, ''); }
  }
  function openingFor(roomId) {
    let saved = history.state?.opening;
    try { saved ||= JSON.parse(sessionStorage.getItem(openingKey)); } catch {}
    return saved?.roomId === roomId ? saved.token : undefined;
  }
  function clearOpening(roomId) {
    if (!openingFor(roomId)) return;
    if (history.state?.opening) history.replaceState(null, '');
    try { sessionStorage.removeItem(openingKey); } catch {}
  }
  function visitWatch(roomId) {
    const url = '/watch.html?room=' + encodeURIComponent(roomId);
    if (history.state?.opening?.roomId === roomId) {
      history.replaceState(history.state, '', url);
      location.reload();
    } else location.assign(url);
  }

  async function copy(value, status) {
    try {
      await navigator.clipboard.writeText(value);
      status.textContent = '已复制';
      return true;
    } catch {
      const multiline = value.includes('\n');
      const field = document.createElement(multiline ? 'textarea' : 'input');
      if (multiline) field.rows = 6;
      field.readOnly = true;
      field.value = value;
      field.setAttribute('aria-label', '长按或按快捷键复制');
      status.textContent = '请选择并复制下方内容';
      status.append(field);
      field.focus();
      field.select();
      return false;
    }
  }

  for (const placeholder of document.querySelectorAll('[data-icon]')) placeholder.outerHTML = icon(placeholder.dataset.icon);
  for (const panel of document.querySelectorAll('dialog')) {
    panel.addEventListener('cancel', event => { event.preventDefault(); close(panel); });
    panel.addEventListener('click', event => {
      if (event.target.closest('[data-close]')) close(panel);
      else if (event.target === panel) {
        const r = panel.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close(panel);
      }
    });
  }
  for (const btn of document.querySelectorAll('[data-rules]')) btn.onclick = rules;
  function dispose() { clearTimeout(toastTimer); clearTimeout(clockTimer); }
  window.DDZUI = { $, escape, icon, signed, bids, types, actionText, roomCode,
    invite, isLocal, saveOpening, openingFor, clearOpening, visitWatch,
    toast, notice, showError, network, close, open, sheet, copy, directory, syncClock, away, records, refreshRecords, waiting, dispose };
})();

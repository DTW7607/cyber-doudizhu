/* Shared presentation for players, anonymous spectators and replays. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  const icon = name => `<svg class="icon icon-${name}" aria-hidden="true" focusable="false"><use href="/assets/icons.svg#${name}"></use></svg>`;
  const signed = n => n > 0 ? '+' + n : String(n ?? 0);
  const difficulties = { easy:'轻松', normal:'标准', hard:'高手' };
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
    $('roomCount').textContent = rooms.length || '';
    const list = $('roomsList');
    if (!rooms.length) {
      list.innerHTML = `<div class="empty">${icon('armchair')}<strong>暂无公开牌桌</strong>
        <span>${watchOnly ? '有房间号可以直接观战，也可以看 AI 表演赛。' : '创建一桌邀请好友，或输入房间号加入'}</span></div>`;
      return;
    }
    const focused = list.contains(document.activeElement) ? document.activeElement.id : '';
    list.innerHTML = rooms.map(room => {
      const id = escape(room.roomId);
      const seats = room.seats.filter(p => !p.vacant).map(p => {
        const bot = room.botSeats?.includes(p.index);
        const name = (bot ? 'AI · ' : '') + p.name + (!p.online ? '（离线）' : '');
        return `<span>${icon(bot ? 'bot' : 'user-round')}<b class="ellipsis" title="${escape(name)}">${escape(name)}</b></span>`;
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
  function waiting(target, players, me = -1) {
    const host = players.some(p => p.index === me && p.isHost);
    target.innerHTML = [0,1,2].map(index => {
      const p = players.find(p => p.index === index && !p.vacant);
      const own = me === index;
      const style = !p ? 'free' : p.isBot ? 'ai' : own ? 'own' : '';
      const avatar = !p ? 'armchair' : p.isBot ? 'bot' : p.isHost ? 'crown' : 'user-round';
      const sub = !p ? '等待入座' : p.isBot ? difficulties[p.difficulty] + ' AI' :
        (p.isHost ? '房主' : '牌友') + (own ? ' · 我' : '');
      let detail;
      if (!p) detail = host ? `<button class="btn secondary" data-add="${index}">${icon('plus')}添加 AI</button>` : '';
      else if (p.isBot && host) detail = `<button class="btn neutral" data-remove="${index}">移除 AI</button>`;
      else if (!p.online) detail = `<span class="wait-state offline">${away(p)}</span>`;
      else if (p.ready || p.isHost) detail = `<span class="wait-state ok">${p.isHost && !p.ready ? '在线' : '已准备'}</span>`;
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
      <p>临时断线会留座，超时自动释放，三人未到齐时对局暂停。主动离桌立即让出座位，其他人可接手余牌和本桌积分。所有真人离桌后本桌关闭。</p>
    </div>`);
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

  async function copy(value, status) {
    try {
      await navigator.clipboard.writeText(value);
      status.textContent = '已复制';
    } catch {
      const field = document.createElement('input');
      field.readOnly = true;
      field.value = value;
      field.setAttribute('aria-label', '长按或按快捷键复制');
      status.textContent = '请选择并复制下方内容';
      status.append(field);
      field.focus();
      field.select();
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
  window.DDZUI = { $, escape, icon, signed, difficulties, bids, types, actionText, roomCode,
    toast, notice, showError, network, close, open, sheet, copy, directory, syncClock, away, records, waiting, dispose };
})();

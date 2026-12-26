/* Shared table view. Spectators have no action dispatcher or interactive hand. */
(function () {
  'use strict';
  const { $, escape, icon, signed, types, actionText, away } = window.DDZUI;
  const { detectType, canBeat, suggestions } = window.DDZRules;
  const { Hand, compare, readable } = window.DDZHand;
  let root, state, self, hand, options, players, table;
  let hintKey, hints, hintIndex;
  const person = index => players.find((p,i) => (p.index ?? i) === index) || { vacant: true, name:'空位' };
  const name = index => index === self && !options.watching ? '你' : person(index).name;
  const bidding = () => state.phase === 'bidding';
  const settled = () => ['roundEnd', 'over'].includes(state.phase);
  const fullTable = () => players.length === 3 && players.every(p => !p.vacant && p.online !== false);
  const blocked = () => options.watching || state.paused || window._gnMoveBusy;
  const myTurn = () => !options.watching && !state.paused && !settled() && state.currentPlayer === self;
  const target = () => state.lastPlay && state.lastPlay.player !== self ? state.lastPlay.play : null;
  const send = move => { if (!blocked()) window.makeGameMove(move); };

  function init(container, config = {}) {
    if (root) destroy();
    root = container;
    options = config;
    root.className = 'ddz-board' + (config.watching ? ' ddz-watching' : '');
    root.innerHTML = `<div class="ddz-top">
        <div id="ddzOpponents"></div>
        <section class="ddz-kitty" aria-label="底牌"><div id="ddzMeta"></div><div id="ddzBottom"></div></section>
      </div>
      <section id="ddzCenter" class="ddz-center" aria-label="桌面"></section>
      <div class="ddz-toolbar">
        <div id="ddzSelfSeat"></div>
        <section class="ddz-decision" aria-label="当前操作">
          <p id="ddzPrompt" role="status" aria-live="polite" aria-atomic="true"></p>
          <div id="ddzActions"></div>
        </section>
        <div id="ddzVotePanel"></div>
      </div>
      <div id="ddzHand" class="ddz-hand" role="group" aria-label="手牌"></div>`;
    hand = new Hand($('ddzHand'), updateControls);
    if (!config.watching) root.addEventListener('click', action);
  }
  function destroy() {
    if (!root) return;
    root.removeEventListener('click', action);
    hand.destroy();
    root.replaceChildren();
    root = hand = options = state = players = table = hintKey = hints = null;
  }
  function role(index) {
    return bidding() ? '' : state.landlord === index ? '地主' : '农民';
  }
  function portrait(index) {
    const p = person(index);
    if (p.vacant || bidding()) return `<span class="ddz-avatar">${icon(p.vacant ? 'armchair' : p.isBot ? 'bot' : 'user-round')}</span>`;
    const type = state.landlord === index ? 'landlord' : 'farmer';
    return `<img class="ddz-avatar" src="/assets/${type}.webp" alt="" width="68" height="68">`;
  }
  function seat(index, own = false) {
    const p = person(index);
    const active = !settled() && !state.paused && state.currentPlayer === index;
    const count = state.hands[index].length;
    const score = state.cumulativeScore?.[index] || 0;
    const displayName = own && !options.watching ? '我' : p.name;
    const side = role(index);
    const info = p.vacant ? '等待入座' : p.online === false ? '已离线' : side || (p.isHost ? '房主' : '牌友');
    const recent = (state.actions || []).findLast?.(a => a.index === index);
    const choice = bidding() && recent?.kind !== 'redeal' ? actionText(recent) : state.passed?.[index] ? '不出' : '';
    return `<div class="ddz-seat ${active ? 'active' : ''} ${own ? 'self' : ''} ${side === '地主' ? 'landlord' : ''}">
      ${portrait(index)}
      <div class="ddz-person">
        <div class="ddz-name">${p.isBot ? '<span class="ddz-ai">AI</span>' : ''}<strong class="ellipsis" title="${escape(p.name)}">${escape(displayName)}</strong></div>
        <div class="ddz-role"><span>${info}</span> <span class="${own ? 'ddz-self-score' : 'ddz-seat-score'}"><b>${signed(score)}</b> 分</span></div>
      </div>
      <span class="ddz-remaining ${count <= 2 ? 'low' : ''}" aria-label="剩余 ${count} 张">${icon('gallery-horizontal-end')}${count} 张</span>
      ${choice && !own ? `<span class="ddz-choice">${choice}</span>` : ''}
    </div>`;
  }

  function cardsHTML(cards, hidden = false) {
    const description = hidden ? '底牌未公开' : cards.map(readable).join('、');
    return `<div class="pc-group" style="--count:${cards.length}" role="img" aria-label="${escape(description)}">${cards.map(c =>
      CardUI.render(c, { faceDown:hidden, jokerLabel:c?.rank || '', attrs:'aria-hidden="true"' })).join('')}</div>`;
  }

  function top() {
    $('ddzOpponents').innerHTML = seat((self + 1) % 3) + seat((self + 2) % 3);
    $('ddzSelfSeat').innerHTML = seat(self, true);
    $('ddzMeta').innerHTML = `<span>第 ${state.currentRound || 1} / ${state.totalRounds || 1} 局</span><strong>×${state.gameMultiplier || 1}</strong>`;
    const bottom = state.bottomCards?.length ? state.bottomCards : [null, null, null];
    $('ddzBottom').innerHTML = cardsHTML(bottom, bidding() || !bottom.every(Boolean));
  }

  function paused() {
    const absent = players.filter(p => p.vacant || p.online === false);
    const note = absent.map(p => p.vacant ? '等待牌友入座' : `${escape(p.name)} 已离线 · ${away(p)}`);
    const open = absent.find(p => p.vacant);
    const dissolution = table?.dissolution;
    const agreed = dissolution?.votes?.includes(self);
    let tools = '';
    if (!options.watching && open) {
      tools += '<button class="felt-btn" data-action="invite">邀请好友</button>';
      if (person(self).isHost) tools += `<button class="felt-btn play" data-action="add" data-seat="${open.index}">添加 AI</button>`;
    }
    if (!options.watching && dissolution?.eligible) tools += `<button class="felt-btn" data-action="dissolve">${agreed ? '撤回同意' : '同意解散'}（${dissolution.votes.length}/2）</button>`;
    return `<div class="ddz-pause-banner" role="status"><h2>对局暂停</h2><p>${note.join('<br>') || '等待三人在线'}</p>
      ${tools ? `<div class="felt-row">${tools}</div>` : ''}</div>`;
  }
  function result() {
    const round = state.roundHistory?.at(-1);
    const landlordWon = (state.roundWinner ?? state.winner) === -2;
    const win = landlordWon === (self === state.landlord);
    const outcome = landlordWon ? '地主胜' : '农民胜';
    const spring = state.spring === 'spring' ? ' · 春天' : state.spring ? ' · 反春天' : '';
    const headline = options.watching ? outcome : win ? '你赢了' : '本局落败';
    const text = options.watching ? '本局结算' : outcome;
    const scores = (round?.deltas || []).map((delta, i) =>
      `<span><span class="ellipsis">${escape(name(i))}</span><strong>${signed(delta)}</strong></span>`).join('');
    return `<section class="ddz-result" role="status"><h2>${headline}</h2><p>${text} · ${state.gameMultiplier} 倍${spring}</p>
      <div class="ddz-deltas">${scores}</div></section>`;
  }
  function center() {
    if (state.paused) return paused();
    if (settled()) return result();
    if (bidding()) {
      let title, desc;
      if (state.bidMode === 'score') {
        title = state.currentBid ? '当前 ' + state.currentBid + ' 分' : '叫分';
        desc = state.currentBid ? '叫更高的分或不叫' : '最高 3 分，分高者当地主';
      } else {
        title = state.callPhase === 'rob' ? '抢地主' : '叫地主';
        desc = state.callPhase === 'rob' ? '抢地主后倍数翻倍' : '叫地主从 3 倍起';
      }
      const last = state.actions?.at(-1);
      if (last?.kind === 'redeal') desc = '无人叫地主，已重新发牌';
      else if (last) desc = escape(name(last.index)) + ' · ' + actionText(last);
      return `<div class="ddz-bidding"><h2>${title}</h2><p>${desc}</p></div>`;
    }
    const last = state.lastPlay;
    if (!last) {
      const recent = state.actions?.at(-1);
      const notice = recent?.kind === 'pass' ? '两家不出' : '地主先出牌';
      return `<div class="ddz-bidding"><h2>${notice}</h2><p>由${escape(name(state.currentPlayer))}自由出牌</p></div>`;
    }
    return `<div class="ddz-last-play ${last.cards.length > 9 ? 'overlap' : last.cards.length > 5 ? 'mobile-overlap' : ''}"><p>${escape(name(last.player))} · ${types[last.play.type]}</p>${cardsHTML(last.cards.slice().sort(compare))}</div>`;
  }
  function noReply() {
    if (!myTurn() || bidding() || !target()) return false;
    hints ||= suggestions(hand.cards, target());
    return !hints.length;
  }
  function validity() {
    const chosen = hand.chosen;
    if (!chosen.length) return { text: target() ? '请跟' + types[target().type] + '，或不出' : '选择要出的牌' };
    const play = detectType(chosen);
    if (!play) return { text:'牌型不成立，调整一下选牌' };
    if (!canBeat(play, target())) {
      const last = target();
      const shape = last.length ? '相同长度的' + types[last.type] : '更大的' + types[last.type];
      return { text:last.type === 'bomb' ? '需要更大的炸弹或王炸' : '请出' + shape + '或炸弹' };
    }
    return { valid:true, text:types[play.type] + ' · 已选 ' + chosen.length + ' 张' };
  }
  function prompt() {
    if (state.paused || settled()) return '';
    const mine = myTurn();
    const turn = state.currentPlayer;
    const who = mine ? '轮到你' : escape(name(turn));
    const what = bidding() ? state.bidMode === 'score' ? '叫分' : state.callPhase === 'rob' ? '抢地主' : '叫地主' : '出牌';
    let sub = '';
    if (mine && !bidding()) sub = noReply() ? (target().type === 'rocket' ? '王炸最大' : '没有能压过的牌') : validity().text;
    if (!mine && !options.watching && !bidding()) sub = hand.selection.size ? '已预选 ' + hand.selection.size + ' 张' : '可提前选牌';
    return `<span class="ddz-turn-clock" data-player-index="${turn}">${icon('clock-3')}${who}${mine ? '' : '正在'}${what}</span>${sub ? `<span class="ddz-feedback">${sub}</span>` : ''}`;
  }
  function control(key, label, style = '', disabled = false) {
    return `<button class="felt-btn ${style}" data-action="${key}" ${blocked() || disabled ? 'disabled' : ''}>${label}</button>`;
  }
  function controls() {
    if (options.watching) return '';
    if (state.paused) return '<span class="sr-only">暂停出牌</span>';
    if (state.phase === 'roundEnd') return control('next', '下一局', 'play');
    if (state.phase === 'over') {
      const host = person(self).isHost;
      const back = table?.options?.mode !== 'practice' ? control('waiting', '返回准备区') : '';
      const restart = state.totalRounds === 1 ? '再来一局' : '再来一场';
      return control('leave', '返回大厅') + back + (fullTable() ? control('again', host ? restart : '请求再来', 'play') : '');
    }
    if (!myTurn()) return '';
    if (bidding()) {
      if (state.bidMode === 'score') {
        const scores = [1,2,3].filter(n => n > state.currentBid);
        return control('bid0', '不叫') + scores.map(n => control('bid'+n, n+' 分', 'bid')).join('');
      }
      if (state.callPhase === 'rob') return control('noRob','不抢') + control('rob','抢地主','play');
      return control('noCall','不叫') + control('call','叫地主','play');
    }
    if (noReply()) return control('pass', '不出', 'play');
    return (target() ? control('pass','不出') : '') +
      control('hint', icon('lightbulb') + '提示') +
      (hand.selection.size ? control('reset', '重选') : '') + control('play', '出牌', 'play', !validity().valid);
  }
  function votePanel() {
    if (options.watching || state.totalRounds !== state.currentRound || state.paused || !fullTable()) return '';
    const tally = state.continueVoting, yes = tally?.continueYesVotes || 0;
    const mine = tally?.votes?.[self];
    return `<details class="ddz-vote"><summary>${yes ? '加局 ' + yes + '/3' : '加局'}${icon('plus')}</summary>
      <div class="ddz-vote-content">
        <strong>追加 3 局</strong><p>已同意 ${yes}/3，三人同意后生效。AI 会跟随赞成票。</p>
        <div class="row">${control('yes', mine === 'yes' ? '已同意' : '同意', 'play', mine === 'yes')}${control('no', '不同意', '', mine === 'no')}</div>
      </div></details>`;
  }
  function replace(el, html, keepDetails = false) {
    if (el._markup === html) return;
    const focus = el.contains(document.activeElement) ? document.activeElement.dataset.action : '';
    const expanded = keepDetails && el.querySelector('details[open]');
    el.innerHTML = el._markup = html;
    if (expanded && el.firstElementChild) el.firstElementChild.open = true;
    if (focus) el.querySelector('[data-action="' + focus + '"]')?.focus({ preventScroll:true });
  }
  function updateControls() {
    if (!state || !root) return;
    replace($('ddzPrompt'), prompt());
    replace($('ddzActions'), controls());
    replace($('ddzVotePanel'), votePanel(), true);
  }
  function render(next, container, seatIndex, currentRoom) {
    if (root !== container) init(container);
    state = next;
    self = seatIndex;
    players = currentRoom?.players || window.gamePlayers || [];
    table = currentRoom;
    root.classList.toggle('my-turn', myTurn());
    root.classList.toggle('is-settled', settled());
    root.classList.toggle('is-paused', !!state.paused);
    const deal = [self, state.currentRound, state.dealNumber || 0].join('/');
    hand.update(state.hands[self], deal, state.phase, options.watching);
    top();
    replace($('ddzCenter'), center());
    const key = [deal, state.revision, state.currentPlayer, state.lastPlay?.cards.map(c=>c.id).join('-')].join(':');
    if (key !== hintKey) { hintKey = key; hints = null; hintIndex = 0; }
    updateControls();
    DDZUI.syncClock();
  }

  function hint() {
    if (!myTurn() || blocked() || bidding()) return;
    hints ||= suggestions(hand.cards, target());
    if (!hints.length) return;
    hand.mark(hints[hintIndex % hints.length]);
    hintIndex++;
  }
  function play() {
    if (myTurn() && !bidding() && validity().valid) send({ cards: hand.chosen.map(c => c.id) });
  }
  function pass() {
    if (myTurn() && !bidding() && target()) send({ pass:true });
  }
  function action(event) {
    const button = event.target.closest('button[data-action]');
    if (!button || button.disabled || options.watching) return;
    const key = button.dataset.action;
    const invoke = {
      hint, play, pass, reset:() => hand.mark([]),
      call:() => send({call:true}), noCall:() => send({pass:true}),
      rob:() => send({rob:true}), noRob:() => send({passRob:true}),
      next:() => send({action:'next_round'}),
      leave:options.leave, again:options.again, waiting:options.returnToRoom,
      add:() => options.addBot(Number(button.dataset.seat)), invite:options.invite,
      dissolve:() => options.vote(!table.dissolution.votes.includes(self)),
    };
    if (key === 'yes' || key === 'no') {
      button.closest('details').open = false;
      return send({ action:'continue_vote', vote:key });
    }
    if (/^bid[0-3]$/.test(key)) return send({score:Number(key.slice(-1))});
    invoke[key]?.();
  }
  window.gameRenderers ||= new Map();
  window.gameRenderers.set('doudizhu', { init, render, updateControls, destroy });
  window._ddzPlay = play;
  window._ddzPass = pass;
  window._ddzToggleCard = id => hand?.toggle(id);
})();

/* Responsive hand. Pointer and keyboard events share one selection model.
 * Cards stay mounted across other players' moves to keep focus and gestures. */
(function () {
  'use strict';
  function layout(width, height, count) {
    const compact = height <= 500 && width >= 440;
    const minStrip = compact ? 20 : 26;
    const goal = compact ? Math.max(40, Math.min(58, height * .139)) :
      Math.min(104, Math.max(54, Math.min(width * .15, height * .132)));
    const card = Math.min(width, Math.round(goal));
    const maxPerRow = Math.max(1, Math.floor((width - card) / minStrip) + 1);
    const rows = Math.max(1, Math.ceil(count / maxPerRow));
    const perRow = Math.ceil(count / rows);
    const step = Math.floor(100 * Math.min(card * .73, (width - card) / Math.max(1, perRow - 1))) / 100;
    return { card, step, rows, perRow, compact };
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = { layout };
    return;
  }

  const { rankVal } = window.DDZRules;
  const { escape } = window.DDZUI;
  const suits = { s:'黑桃', h:'红桃', d:'方块', c:'梅花' };
  const readable = c => (suits[c.suit] || '') + c.rank;
  const compare = (a,b) => rankVal(b.rank) - rankVal(a.rank) || a.id.localeCompare(b.id);

  class Hand {
    constructor(element, onChange) {
      this.el = element;
      this.onChange = onChange;
      this.selection = new Set();
      this.cards = [];
      this.resize = () => this.draw();
      this.listeners = {
        pointerdown:e => this.start(e), pointermove:e => this.drag(e), pointerup:e => this.stop(e),
        lostpointercapture:e => this.stop(e), pointercancel:e => this.stop(e), keydown:e => this.key(e),
        click:e => {
          const id = e.target.closest('.ddz-card')?.dataset.id;
          if (id && !(this.suppressed === id && Date.now() < this.suppressUntil)) this.toggle(id);
        },
      };
      for (const [event, listen] of Object.entries(this.listeners)) element.addEventListener(event, listen);
      this.observer = window.ResizeObserver && new ResizeObserver(this.resize);
      this.observer?.observe(element);
      window.addEventListener('resize', this.resize);
    }
    destroy() {
      this.stop();
      this.observer?.disconnect();
      window.removeEventListener('resize', this.resize);
      for (const [event, listen] of Object.entries(this.listeners)) this.el.removeEventListener(event, listen);
    }
    get chosen() { return this.cards.filter(c => this.selection.has(c.id)); }

    update(cards, deal, phase, watching) {
      this.hidden = watching;
      this.editable = !watching && ['bidding', 'playing'].includes(phase);
      this.cards = watching ? cards : cards.slice().sort(compare);
      const fresh = this.deal !== deal;
      if (!this.editable || fresh) this.selection.clear();
      else for (const id of this.selection) if (!this.cards.some(c => c.id === id)) this.selection.delete(id);
      this.deal = deal;
      this.draw(fresh);
    }
    draw(fresh = false) {
      const count = this.cards.length;
      const width = this.el.clientWidth || Math.max(250, innerWidth - 48);
      const { card, step, perRow } = layout(width, innerHeight, count);
      const key = [this.deal, this.hidden, this.editable, count, card, step, perRow,
        this.hidden ? '' : this.cards.map(c => c.id).join(',')].join('|');
      if (this.drawKey === key) return;
      this.stop();
      this.drawKey = key;
      const oldFocus = document.activeElement?.closest('.ddz-card')?.dataset.id;
      const first = this.cards.some(c => c?.id === oldFocus) ? oldFocus : this.cards[0]?.id;
      const rows = [];
      for (let start = 0; start < count; start += perRow) {
        const row = this.cards.slice(start, start + perRow);
        const width = card + (row.length - 1) * step;
        const html = row.map((c, i) => {
          if (this.hidden) return CardUI.render(null, { index:start+i, attrs:'aria-hidden="true"' });
          const active = this.selection.has(c.id);
          const tab = this.editable && first === c.id ? 0 : -1;
          const attrs = `role="button" tabindex="${tab}" aria-label="${escape(readable(c))}" aria-pressed="${active}" aria-disabled="${!this.editable}"`;
          return CardUI.render(c, { className:'ddz-card', attrs, index:start+i, selected:active, jokerLabel:c.rank });
        }).join('');
        rows.push(`<div class="pc-group pc-layout-hand${fresh ? ' pc-deal' : ''}"
          style="--ddz-step:${step}px;--ddz-hand-width:${width}px;--card:${card}px">${html}</div>`);
      }
      this.el.innerHTML = rows.join('');
      this.el.setAttribute('aria-label', (this.hidden ? '隐藏手牌' : '手牌') + '，' + count + ' 张');
      if (oldFocus && first === oldFocus) this.el.querySelector('[tabindex="0"]')?.focus({preventScroll:true});
    }
    mark(cards) {
      this.selection = new Set(cards.map(c => c.id));
      this.refresh();
    }
    toggle(id) {
      if (!this.editable || !this.cards.some(c => c.id === id)) return;
      if (this.selection.has(id)) this.selection.delete(id);
      else this.selection.add(id);
      this.refresh();
    }
    refresh() {
      for (const el of this.el.querySelectorAll('.ddz-card')) {
        const chosen = this.selection.has(el.dataset.id);
        el.classList.toggle('is-selected', chosen);
        el.setAttribute('aria-pressed', String(chosen));
      }
      this.onChange();
    }
    key(event) {
      const card = event.target.closest('.ddz-card');
      if (!this.editable || !card) return;
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        if (!event.repeat) this.toggle(card.dataset.id);
        return;
      }
      const cards = [...this.el.querySelectorAll('.ddz-card')];
      const i = cards.indexOf(card);
      const columns = this.el.firstElementChild.children.length;
      const next = { ArrowLeft:i-1, ArrowRight:i+1, Home:0, End:cards.length-1, ArrowUp:i-columns, ArrowDown:i+columns }[event.key];
      if (next == null) return;
      event.preventDefault();
      if (cards[next]) {
        card.tabIndex = -1;
        cards[next].tabIndex = 0;
        cards[next].focus({preventScroll:true});
      }
    }
    start(event) {
      if (!this.editable || event.isPrimary === false || event.button !== 0 || this.gesture) return;
      const hit = event.target.closest('.ddz-card');
      if (!hit) return;
      event.preventDefault();
      const id = hit.dataset.id;
      const cards = [...this.el.querySelectorAll('.ddz-card')];
      const rects = cards.map(el => el.getBoundingClientRect());
      const index = cards.indexOf(hit);
      this.gesture = { pointer:event.pointerId, index, id, select:!this.selection.has(id), rects, visited:new Set() };
      this.el.setPointerCapture?.(event.pointerId);
      this.cross(index);
    }
    drag(event) {
      const g = this.gesture;
      if (!g || g.pointer !== event.pointerId) return;
      event.preventDefault();
      const x = event.clientX, y = event.clientY;
      // Later cards cover the right part of their neighbours. Check the top
      // card first, using frozen bounds so raising a selection doesn't move it.
      for (let i = g.rects.length - 1; i >= 0; i--) {
        const r = g.rects[i];
        if (x >= r.left && x < r.right && y >= r.top - 8 && y < r.bottom + 8) {
          this.cross(i);
          return;
        }
      }
    }
    cross(index) {
      const g = this.gesture;
      if (g.visited.has(index)) { g.index = index; return; }
      const sameRow = Math.abs(g.rects[index].top - g.rects[g.index].top) < g.rects[index].height * .5;
      const from = sameRow ? g.index : index;
      for (let i = Math.min(index, from); i <= Math.max(index, from); i++) {
        if (g.visited.has(i)) continue;
        g.visited.add(i);
        if (g.select) this.selection.add(this.cards[i].id);
        else this.selection.delete(this.cards[i].id);
      }
      g.index = index;
      this.refresh();
    }
    stop(event) {
      const g = this.gesture;
      if (!g || (event && g.pointer !== event.pointerId)) return;
      this.suppressed = g.id;
      this.suppressUntil = Date.now() + 400;
      this.gesture = null;
      if (this.el.hasPointerCapture?.(g.pointer)) this.el.releasePointerCapture(g.pointer);
    }
  }
  window.DDZHand = { Hand, layout, compare, readable };
})();

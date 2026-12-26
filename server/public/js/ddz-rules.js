// Derived from games/doudizhu.js, GameNest contributors, Apache-2.0.
// Shared by the table, built-in players and browser. The server still
// validates every submitted card against the authoritative hand.
(function () {
  'use strict';
  const RANKS = ['3','4','5','6','7','8','9','10','J','Q','K','A','2'];

  function rankVal(rank) {
    if (rank === '小王') return 13;
    if (rank === '大王') return 14;
    return RANKS.indexOf(rank);
  }

  // ---- Card type detection ----

  function detectType(cards) {
    if (!cards || cards.length === 0) return null;
    var n = cards.length;
    var rvals = cards.map(function(c) { return rankVal(c.rank); }).sort(function(a,b) { return a-b; });

    if (n === 2 && cards.some(function(c) { return c.id === 'SJ'; }) && cards.some(function(c) { return c.id === 'BJ'; }))
      return { type: 'rocket', rank: 15 };

    if (n === 4 && rvals[0] === rvals[3])
      return { type: 'bomb', rank: rvals[0] };

    var countMap = Object.create(null);
    for (var i = 0; i < rvals.length; i++) countMap[rvals[i]] = (countMap[rvals[i]] || 0) + 1;
    if (rvals[0] < 0 || Object.values(countMap).some(count => count > 4)) return null;
    var groups = { 1: [], 2: [], 3: [], 4: [] };
    for (var r in countMap) groups[countMap[r]].push(parseInt(r));
    for (var k in groups) groups[k].sort(function(a,b) { return a-b; });

    if (n === 1) return { type: 'single', rank: rvals[0] };
    if (n === 2 && rvals[0] === rvals[1]) return { type: 'pair', rank: rvals[0] };
    if (groups[3].length === 1 && n === 3) return { type: 'triple', rank: groups[3][0] };
    if (groups[3].length === 1 && n === 4) return { type: 'triple_one', rank: groups[3][0] };
    if (groups[3].length === 1 && n === 5 && groups[2].length === 1) return { type: 'triple_two', rank: groups[3][0] };
    if (n >= 5 && groups[1].length === n && isConsecutive(groups[1], n) && groups[1][n-1] < 12)
      return { type: 'straight', rank: groups[1][0], length: n };
    if (n >= 6 && n % 2 === 0 && groups[2].length === n/2 && isConsecutive(groups[2], n/2) && groups[2][n/2-1] < 12)
      return { type: 'consecutive_pairs', rank: groups[2][0], length: n/2 };
    if (n >= 6 && n % 3 === 0 && groups[3].length === n/3 && isConsecutive(groups[3], n/3) && groups[3][n/3-1] < 12)
      return { type: 'plane', rank: groups[3][0], length: n/3 };
    if (groups[3].length >= 2 && isConsecutive(groups[3], groups[3].length) && groups[3][groups[3].length-1] < 12) {
      var triCount = groups[3].length;
      var remaining = n - triCount * 3;
      if (remaining === triCount) return { type: 'plane_wings_1', rank: groups[3][0], length: triCount };
      if (remaining === triCount * 2 && groups[2].length === triCount && n === triCount * 5)
        return { type: 'plane_wings_2', rank: groups[3][0], length: triCount };
    }
    if (groups[4].length === 1 && n === 6) return { type: 'four_two', rank: groups[4][0] };
    if (groups[4].length === 1 && n === 8 && groups[2].length === 2) return { type: 'four_two_pairs', rank: groups[4][0] };
    return null;
  }

  function isConsecutive(arr, len) {
    for (var i = 0; i < len - 1; i++) {
      if (arr[i + 1] - arr[i] !== 1) return false;
    }
    return true;
  }

  function canBeat(newPlay, lastPlay) {
    if (!lastPlay) return true;
    if (newPlay.type === 'rocket') return true;
    if (newPlay.type === 'bomb') {
      if (lastPlay.type === 'rocket') return false;
      if (lastPlay.type === 'bomb') return newPlay.rank > lastPlay.rank;
      return true;
    }
    if (newPlay.type !== lastPlay.type) return false;
    if ((newPlay.length || 0) !== (lastPlay.length || 0)) return false;
    return newPlay.rank > lastPlay.rank;
  }

  // Build one representative per main rank and length. Alternate suits don't
  // produce different plays. Prefer spare low kickers to breaking sets.
  function suggestions(hand, target) {
    if (!hand.length || target?.type === 'rocket') return [];
    const ranks = Array.from({ length: 15 }, () => []);
    for (const card of hand) ranks[rankVal(card.rank)].push(card);
    const candidates = [];
    const whole = detectType(hand);
    const rocket = ranks[13].length && ranks[14].length;
    const suited = (start, end) => ranks.slice(start, end + 1);
    const accepts = type => !target || target.type === type;
    function add(cards) {
      const play = detectType(cards);
      if (!play || !canBeat(play, target)) return false;
      const counts = new Map();
      for (const c of cards) counts.set(c.rank, (counts.get(c.rank) || 0) + 1);
      let cost = 0;
      for (const [rank, count] of counts) {
        const value = rankVal(rank);
        if (ranks[value].length > count) cost += ranks[value].length === 4 ? 8 : 1;
        if (value >= 13 && rocket) cost += 4;
      }
      candidates.push({ cards, play, cost, power: play.type === 'rocket' ? 2 : play.type === 'bomb' ? 1 : 0 });
      return true;
    }
    function attach(main, start, end, n, pair) {
      if (hand.length < main.length + n * (pair ? 2 : 1)) return;
      const spare = ranks.filter((group, i) =>
        (i < start || i > end) && group.length >= (pair ? 2 : 1));
      spare.sort((a, b) => a.length - b.length);
      const extras = [];
      for (const group of spare) {
        const take = pair ? 2 : Math.min(n - extras.length, group.length, 2);
        extras.push(...group.slice(0, take));
        if (extras.length === n * (pair ? 2 : 1)) {
          add(main.concat(extras));
          return;
        }
      }
      // Under these house rules a quad can supply four single wings.
      if (!pair && n === 4) {
        const quad = spare.find(group => group.length === 4);
        if (quad) add(main.concat(quad));
      }
    }

    for (const [i, group] of ranks.entries()) {
      if (group.length >= 1 && accepts('single')) add(group.slice(0, 1));
      if (group.length >= 2 && accepts('pair')) add(group.slice(0, 2));
      if (group.length >= 3) {
        const triple = group.slice(0, 3);
        if (accepts('triple')) add(triple);
        if (accepts('triple_one')) attach(triple, i, i, 1, false);
        if (accepts('triple_two')) attach(triple, i, i, 1, true);
      }
      if (group.length === 4) {
        add(group);
        if (accepts('four_two')) attach(group, i, i, 2, false);
        if (accepts('four_two_pairs')) attach(group, i, i, 2, true);
      }
    }
    if (rocket) add([ranks[13][0], ranks[14][0]]);
    for (const [size, min, type] of [[1, 5, 'straight'], [2, 3, 'consecutive_pairs'], [3, 2, 'plane']]) {
      if (!accepts(type) && !(size === 3 && target.type.startsWith('plane_wings'))) continue;
      for (let start = 0; start + min <= 12; start++) {
        for (let end = start; end < 12 && ranks[end].length >= size; end++) {
          const length = end - start + 1;
          if (length < min || (target && length !== target.length)) continue;
          const main = suited(start, end).flatMap(group => group.slice(0, size));
          if (accepts(type)) add(main);
          if (size !== 3) continue;
          if (accepts('plane_wings_1')) attach(main, start, end, length, false);
          if (accepts('plane_wings_2')) attach(main, start, end, length, true);
        }
      }
    }
    // Finish when possible, prefer like-for-like, leave bombs for last.
    if (whole && canBeat(whole, target) && !candidates.some(c => c.cards.length === hand.length)) add(hand);
    candidates.sort((a, b) =>
      Number(b.cards.length === hand.length) - Number(a.cards.length === hand.length) ||
      a.power - b.power || (!target && a.cost - b.cost) ||
      b.cards.length - a.cards.length || a.play.rank - b.play.rank);
    return candidates.map(entry => entry.cards);
  }

  const rules = { RANKS, rankVal, detectType, canBeat, suggestions };
  if (typeof module === 'object' && module.exports) module.exports = rules;
  else window.DDZRules = rules;
})();

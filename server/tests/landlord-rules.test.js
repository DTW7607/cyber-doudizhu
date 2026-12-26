'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../public/js/ddz-rules');
const game = require('../games/doudizhu');

function hand(source) {
  const count = new Map();
  return Array.from(source, key => {
    const rank = { T: '10', X: '小王', Y: '大王' }[key] || key;
    const suit = 'shcd'[count.get(rank) || 0];
    count.set(rank, (count.get(rank) || 0) + 1);
    return { rank, id: {X: 'SJ', Y: 'BJ'}[key] || rank + suit, suit };
  });
}

test('local hints are legal, do not reorder the hand and cover every playable shape', () => {
  const examples = [
    ['3', '4'], ['33', '44'], ['333','444'], ['3334','4445'], ['33344','44455'],
    ['34567','45678'], ['334455','445566'], ['333444','444555'],
    ['33344456','44455567'], ['3334445566','4445556677'],
    ['333345','444456'], ['33334455','44445566'], ['3333','4444'], ['4444','XY'],
  ];
  assert.equal(rules.detectType, game.detectType);
  for (const [last, expected] of examples) {
    const cards = hand(expected), target = game.detectType(hand(last));
    const original = structuredClone(cards);
    const hints = rules.suggestions(cards, target);
    assert.ok(target);
    assert.equal(hints[0]?.length, cards.length, expected);
    assert.deepEqual(original, cards);
    for (const pick of hints) {
      assert.ok(pick.every(c => cards.includes(c)));
      assert.equal(new Set(pick).size, pick.length);
      assert.ok(game.canBeat(game.detectType(pick), target));
    }
  }
});

test('hints prefer a normal reply and do not break a rocket or bypass the lead rule', () => {
  const choices = (source, last) => rules.suggestions(hand(source), last && game.detectType(hand(last)));
  assert.deepEqual(choices('3333', 'XY'), []);
  assert.deepEqual(choices('33445', '34567'), []);
  assert.deepEqual(choices('TJQKA2', 'TJQKA'), []);
  assert.equal(game.detectType(choices('3333TTXY','99')[0]).type, 'pair');
  assert.equal(game.detectType(choices('34567XY')[0]).type, 'straight');
  assert.equal(game.detectType(choices('33334444','3333')[0]).rank, 1);
  assert.equal(game.detectType(choices('33344455')[0]).type, 'plane_wings_1');
});

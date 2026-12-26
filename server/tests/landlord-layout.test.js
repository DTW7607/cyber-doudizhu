'use strict';
// Budget checks use the same hand measurement as the browser. Geometry and
// colour still need visual acceptance on representative viewports.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');
const {layout} = require('../public/js/ddz-hand');
const read = name => fs.readFileSync(path.join(__dirname, '../public', name), 'utf8');

test('responsive hands expose every rank at 1–20 cards without horizontal scrolling', () => {
  for (const [width, height] of [[300,568],[342,667],[362,844],[402,932],[542,320],[641,375],
    [818,390],[906,430],[704,1024],[1100,720],[1320,960]]) {
    for (let count = 1; count <= 20; count++) {
      const {card, step, rows, perRow, compact} = layout(width, height, count);
      assert.ok(rows <= 2 && perRow * rows >= count);
      if (width >= 540) assert.equal(rows, 1);
      assert.ok(step >= (compact ? 20 : 26), 'each card exposes a selectable rank');
      assert.ok(card + step * (perRow - 1) <= width);
      assert.ok(rows * (card * 1.395 + 14) < height * .4);
    }
  }
  assert.equal(layout(362, 844, 20).rows, 2);
});

test('entry points use local assets, distinct DOM ids and the same orientation-independent UI', () => {
  const css = read('ddz-shell.css') + read('table.css');
  assert.match(css, /prefers-color-scheme: dark/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /prefers-reduced-transparency: reduce/);
  assert.match(css, /prefers-contrast: more/);
  assert.match(css, /safe-area-inset/);
  assert.match(css, /:focus-visible/);
  const icons = read('assets/icons.svg');
  for (const file of ['index.html', 'watch.html', 'agent/index.html']) {
    assert.doesNotMatch(read(file), /练习|AI 接入|添加 AI|挑战 AI|难度|表演赛|ai-duo|playback/);
    const dom = new JSDOM(read(file));
    const {document} = dom.window;
    const ids = Array.from(document.querySelectorAll('[id]'), el => el.id);
    assert.equal(ids.length, new Set(ids).size);
    assert.equal(document.getElementById('rotateDevice'), null);
    for (const el of document.querySelectorAll('[data-icon]')) assert.ok(icons.includes('id="' + el.dataset.icon + '"'));
    for (const el of document.querySelectorAll('script[src],link[rel="stylesheet"],img[src]')) {
      const asset = el.getAttribute('src') || el.getAttribute('href');
      assert.ok(asset.startsWith('/') && read(asset).length > 0, asset);
    }
    for (const dialog of document.querySelectorAll('dialog')) {
      assert.ok(document.getElementById(dialog.getAttribute('aria-labelledby')));
      assert.ok(dialog.querySelector('[data-close][aria-label]'));
    }
    if (file === 'index.html') {
      const panel = document.getElementById('hallPanel');
      for (const name of ['openCreate','joinCode','joinBtn','watchCodeBtn','roomsList']) assert.ok(panel.querySelector('#' + name));
    }
    dom.window.close();
  }
  for (const role of ['landlord','farmer']) {
    const original = fs.readFileSync(path.join(__dirname, '../public/assets/' + role + '.png'));
    assert.ok(original.length > 100000);
    assert.equal(original.subarray(1,4).toString(), 'PNG');
  }
  for (const asset of ['landlord', 'farmer']) {
    const b = fs.readFileSync(path.join(__dirname, '../public/assets/' + asset + '.webp'));
    assert.equal(b.subarray(8,12).toString(), 'WEBP');
    assert.ok(b.length < 400000);
  }
});

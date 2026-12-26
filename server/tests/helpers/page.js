'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const WebSocket = require('ws');
const { service, sleep } = require('./service');
const asset = file => fs.readFileSync(path.join(__dirname, '../../public', file), 'utf8');

async function until(condition, description = 'expected UI state') {
  for (let i = 0; i < 400; i++) {
    const value = condition();
    if (value) return value;
    await sleep(15);
  }
  assert.fail('Timed out waiting for ' + description);
}

// Load the same entry point and scripts as a browser, isolated origin storage,
// real HTTP and WebSocket traffic. No global fixed port or shared checkpoint.
async function harness(t, env = {}) {
  const server = await service({ env });
  const pages = [], errors = [];
  t.after(async () => {
    for (const {w, sockets} of pages) {
      w.GNDisposeApp?.();
      w.GNDisposeWatch?.();
      for (const ws of sockets) { ws.on('error', () => {}); ws.terminate(); }
      w.close();
    }
    await server.close();
    assert.deepEqual(errors, [], 'no page exceptions');
  });
  async function page(url = '/', session = {}) {
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => errors.push(e.message));
    const entry = new URL(url, server.origin);
    const dom = new JSDOM(asset(entry.pathname === '/' ? 'index.html' : entry.pathname),
      { url:entry, pretendToBeVisual:true, runScripts:'outside-only', virtualConsole:vc });
    const w = dom.window, sockets = [];
    for (const [key, value] of Object.entries(session)) w.sessionStorage.setItem(key, value);
    const $ = id => w.document.getElementById(id);
    const find = selector => w.document.querySelector(selector);
    const submit = id => $(id).dispatchEvent(new w.Event('submit', {cancelable:true}));
    const app = {w, $, find, sockets, submit};
    pages.push(app);
    w.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); sockets.push(this); }
    };
    // Node's native fetch expects its own AbortSignal class.
    w.AbortController = AbortController;
    w.fetch = (u,o) => fetch(new URL(u,w.location.href), o);
    w.matchMedia = () => ({matches:false, addEventListener(){}, removeEventListener(){}});
    w.HTMLElement.prototype.scrollIntoView = () => {};
    for (const script of w.document.querySelectorAll('script[src]')) w.eval(asset(script.getAttribute('src')));
    if (entry.pathname === '/') await until(() => !$('openCreate').disabled, 'online lobby');
    return app;
  }
  return {server, page};
}
// Exercise a full hand only via the seats' visible buttons.
async function playSpringRound(pages, afterBid) {
  const choice = (p, key) => p.find('[data-action="' + key + '"]');
  const host = pages[0];
  const landlord = host.w._ddzState.currentPlayer;
  async function act(p, key) {
    const revision = p.w._ddzState.revision;
    const action = choice(p, key);
    assert.ok(action && !action.disabled, key);
    action.click();
    await until(() => pages.every(q => !q.w._gnMoveBusy && q.w._ddzState.revision > revision), key + ' broadcast');
  }
  await act(pages[landlord], 'bid3');
  if (afterBid) await afterBid();
  for (let n = 0; n < 58; n++) {
    const turn = host.w._ddzState.currentPlayer;
    const p = pages[turn];
    if (turn === landlord) {
      assert.equal(choice(p,'play').disabled, true);
      p.find('#ddzHand .ddz-card').click();
      assert.equal(p.find('#ddzHand .ddz-card').getAttribute('aria-pressed'), 'true');
      await act(p, 'play');
    } else {
      await act(p, 'pass');
    }
  }
  return act;
}
module.exports = { harness, until, asset, playSpringRound };

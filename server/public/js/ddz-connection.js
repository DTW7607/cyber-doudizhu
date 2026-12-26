/* One transport per page. Subscribe or resume after reconnect, never replay
 * a command with an uncertain outcome (particularly a move or a room join). */
(function () {
  'use strict';
  const offline = () => Object.assign(new Error('连接中断，正在同步牌桌…'), { code: 'OFFLINE' });

  class TableConnection {
    constructor({ open, message, down }) {
      this.onOpen = open;
      this.onMessage = message;
      this.onDown = down;
      this.pending = new Map();
      this.sequence = 0;
      this.attempt = 0;
      this.retry = () => {
        if (this.disposed || this.suspended || document.hidden) return;
        if (this.live && Date.now() - this.lastMessage > 30000) this.drop();
        if (!this.ws) this.connect();
      };
      this.hide = () => { this.suspended = true; this.drop(); };
      this.show = () => { this.suspended = false; this.retry(); };
      window.addEventListener('pagehide', this.hide);
      window.addEventListener('pageshow', this.show);
      window.addEventListener('online', this.retry);
      document.addEventListener('visibilitychange', this.retry);
    }

    get live() { return this.ws?.readyState === 1; }

    connect() {
      if (this.disposed || this.suspended || this.ws) return;
      clearTimeout(this.retryTimer);
      const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = this.ws = new WebSocket(scheme + '//' + location.host);
      this.openTimer = setTimeout(() => this.drop(), 10000);
      ws.onopen = () => {
        clearTimeout(this.openTimer);
        this.lastMessage = Date.now();
        this.attempt = 0;
        this.heartbeat = setInterval(() => {
          if (Date.now() - this.lastMessage > 30000) this.drop();
          else if (this.live) ws.send('{"type":"ping"}');
        }, 12000);
        this.onOpen();
      };
      ws.onclose = ws.onerror = () => this.drop();
      ws.onmessage = event => {
        this.lastMessage = Date.now();
        const m = JSON.parse(event.data);
        if (m.type === 'pong') return;
        if (m.type === 'action_result' || (m.type === 'error' && m.requestId)) {
          const pending = this.pending.get(m.requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pending.delete(m.requestId);
          if (m.ok) pending.resolve(m);
          else pending.reject(Object.assign(new Error(m.message || '操作未完成，请重试。'), { code: m.code }));
          return;
        }
        // Normal errors are also sent in the correlated action_result.
        if (m.type !== 'error' || !this.pending.size) this.onMessage(m);
      };
    }

    request(type, data = {}) {
      if (!this.live) return Promise.reject(offline());
      const requestId = 'web-' + (++this.sequence);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => this.drop(), 9000);
        this.pending.set(requestId, { resolve, reject, timer });
        try { this.ws.send(JSON.stringify({ type, data, requestId })); }
        catch { this.drop(); }
      });
    }

    drop() {
      clearTimeout(this.retryTimer);
      clearInterval(this.heartbeat);
      clearTimeout(this.openTimer);
      const ws = this.ws;
      this.ws = null;
      if (ws) {
        ws.onopen = ws.onclose = ws.onmessage = null;
        ws.onerror = () => {};
        try { ws.close(); } catch {}
      }
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(offline());
      }
      this.pending.clear();
      if (this.disposed) return;
      this.onDown();
      if (!this.suspended) {
        const delay = Math.min(8000, 500 * 2 ** this.attempt++);
        this.retryTimer = setTimeout(() => this.connect(), delay);
      }
    }

    dispose() {
      this.disposed = true;
      window.removeEventListener('pagehide', this.hide);
      window.removeEventListener('pageshow', this.show);
      window.removeEventListener('online', this.retry);
      document.removeEventListener('visibilitychange', this.retry);
      this.drop();
    }
  }

  window.TableConnection = TableConnection;
})();

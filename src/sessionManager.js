const SupervisedSession = require('./supervisedSession');
const VncSession = require('./vncSession');

class SessionManager {
  constructor(config, logger) {
    this.config = config;
    this.log = logger || ((...a) => console.log('[sessions]', ...a));

    this.maxConcurrent = Math.max(1, Number(config.maxConcurrent) || 8);
    this.maxQueue = Math.max(0, Number(config.maxQueue) || 200);
    this.queueWaitMs = Number(config.queueWaitMs) || 0;

    this.active = new Map();
    this.queue = [];
    this.ipHits = new Map();
    this.seq = 0;
  }

  nextId() {
    this.seq += 1;
    return `s${Date.now().toString(36)}${this.seq.toString(36)}`;
  }

  rateLimited(ip) {
    const rl = this.config.rateLimit || {};
    const windowMs = Number(rl.windowMs) || 60000;
    const maxPerIp = Number(rl.maxPerIp) || 0;
    if (!maxPerIp) return false;
    const now = Date.now();
    const hits = (this.ipHits.get(ip) || []).filter((t) => now - t < windowMs);
    if (hits.length >= maxPerIp) {
      this.ipHits.set(ip, hits);
      return true;
    }
    hits.push(now);
    this.ipHits.set(ip, hits);
    return false;
  }

  send(ws, obj) {
    if (ws.readyState === ws.OPEN) {
      try { ws.send(JSON.stringify(obj)); } catch {}
    }
  }

  handleConnection(ws, ip, opts = {}) {
    if (this.rateLimited(ip)) {
      this.send(ws, { type: 'error', message: 'Too many attempts from your network. Please wait a minute and retry.' });
      try { ws.close(); } catch {}
      return;
    }

    const id = this.nextId();
    ws.on('close', () => this.handleClose(id));
    ws.on('error', () => this.handleClose(id));

    if (this.active.size < this.maxConcurrent) {
      this.startSession(id, ws, opts);
      return;
    }

    if (this.queue.length >= this.maxQueue) {
      this.send(ws, { type: 'busy', message: 'We are at capacity right now. Please try again shortly.' });
      try { ws.close(); } catch {}
      return;
    }

    const entry = { id, ws, ip, opts, waitTimer: null };
    if (this.queueWaitMs > 0) {
      entry.waitTimer = setTimeout(() => {
        this.removeFromQueue(id);
        this.send(ws, { type: 'busy', message: 'Still busy after waiting. Please try again shortly.' });
        try { ws.close(); } catch {}
      }, this.queueWaitMs);
      if (entry.waitTimer.unref) entry.waitTimer.unref();
    }
    this.queue.push(entry);
    this.log(`${id} queued (pos ${this.queue.length}, active ${this.active.size}/${this.maxConcurrent})`);
    this.broadcastQueue();
  }

  sessionConfig(opts = {}) {
    const viewport = opts.viewport || this.config.viewport;
    return {
      ...this.config,
      viewport,
      screencast: { ...this.config.screencast, maxWidth: viewport.width, maxHeight: viewport.height },
    };
  }

  startSession(id, ws, opts = {}) {
    const Session = this.config.streamMode === 'vnc' ? VncSession : SupervisedSession;
    const session = new Session({
      id,
      ws,
      config: this.sessionConfig(opts),
      logger: this.log,
      onDone: (doneId) => this.handleSessionDone(doneId),
    });
    this.active.set(id, { ws, session });
    this.log(`${id} started (active ${this.active.size}/${this.maxConcurrent})`);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      session.handleMessage(msg);
    });

    session.start();
  }

  bridgeVnc(id, token, ws) {
    const a = this.active.get(id);
    if (!a || !a.session || typeof a.session.bridge !== 'function' || a.session.token !== token) {
      try { ws.close(); } catch {}
      return;
    }
    a.session.bridge(ws);
  }

  handleSessionDone(id) {
    if (this.active.delete(id)) {
      this.log(`${id} freed (active ${this.active.size}/${this.maxConcurrent})`);
    }
    this.pump();
  }

  handleClose(id) {
    const a = this.active.get(id);
    if (a) {
      a.session.stop('ws-closed');
      return;
    }
    this.removeFromQueue(id);
    this.broadcastQueue();
  }

  removeFromQueue(id) {
    const i = this.queue.findIndex((e) => e.id === id);
    if (i >= 0) {
      const [entry] = this.queue.splice(i, 1);
      if (entry.waitTimer) clearTimeout(entry.waitTimer);
      return true;
    }
    return false;
  }

  pump() {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const entry = this.queue.shift();
      if (entry.waitTimer) clearTimeout(entry.waitTimer);
      if (entry.ws.readyState !== entry.ws.OPEN) continue;
      this.startSession(entry.id, entry.ws, entry.opts);
    }
    this.broadcastQueue();
  }

  broadcastQueue() {
    this.queue.forEach((entry, i) => {
      this.send(entry.ws, { type: 'queue', position: i + 1, total: this.queue.length });
    });
  }

  stats() {
    return { active: this.active.size, queued: this.queue.length, max: this.maxConcurrent };
  }
}

module.exports = SessionManager;

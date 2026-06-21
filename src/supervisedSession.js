const { launch } = require('./browserLaunch');

const COOKIE_NAMES = ['live_ssoprovider_session', 'spxlrn_session'];

const VK = {
  Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Escape: 27,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

const BUTTONS = { 0: 'left', 1: 'middle', 2: 'right' };

class SupervisedSession {
  constructor({ id, ws, config, logger, onDone }) {
    this.id = id;
    this.ws = ws;
    this.config = config;
    this.log = logger || (() => {});
    this.onDone = onDone || (() => {});

    this.browser = null;
    this.context = null;
    this.page = null;
    this.cdp = null;

    this.cookiePoll = null;
    this.idleTimer = null;
    this.hardTimer = null;
    this.closed = false;
    this.startedAt = Date.now();
  }

  send(obj) {
    if (this.ws.readyState === this.ws.OPEN) {
      try { this.ws.send(JSON.stringify(obj)); } catch {}
    }
  }

  sendFrame(buf) {
    if (this.ws.readyState === this.ws.OPEN) {
      try { this.ws.send(buf, { binary: true }); } catch {}
    }
  }

  async waitForDrain() {
    const ws = this.ws;
    const max = this.maxBufferedBytes;
    const start = Date.now();
    while (ws.readyState === ws.OPEN && ws.bufferedAmount > max && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 4));
    }
  }

  async start() {
    const sc = this.config.screencast || {};
    const viewport = this.config.viewport || { width: 1280, height: 800 };
    this.maxBufferedBytes = Number(sc.maxBufferedBytes) || 0;
    this.minFrameIntervalMs = Number(sc.minFrameIntervalMs) || 50;
    this.lastSentAt = 0;
    try {
      ({ browser: this.browser, context: this.context, page: this.page } = await launch(this.config));

      this.cdp = await this.context.newCDPSession(this.page);

      this.cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
        const since = Date.now() - this.lastSentAt;
        if (since < this.minFrameIntervalMs) {
          await new Promise((r) => setTimeout(r, this.minFrameIntervalMs - since));
        }
        if (this.ws.readyState === this.ws.OPEN) {
          this.sendFrame(Buffer.from(data, 'base64'));
          this.lastSentAt = Date.now();
        }
        await this.waitForDrain();
        try { await this.cdp.send('Page.screencastFrameAck', { sessionId }); } catch {}
      });

      this.page.goto(this.config.startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
        .catch((err) => this.log(`[${this.id}] goto warning: ${err.message}`));

      await this.cdp.send('Page.startScreencast', {
        format: sc.format || 'jpeg',
        quality: sc.quality || 60,
        maxWidth: sc.maxWidth || viewport.width,
        maxHeight: sc.maxHeight || viewport.height,
        everyNthFrame: sc.everyNthFrame || 1,
      });

      this.send({ type: 'meta', w: viewport.width, h: viewport.height });
      this.send({ type: 'ready' });
      this.log(`[${this.id}] streaming started`);

      this.startCookiePoll();
      this.armTimers();
    } catch (err) {
      this.log(`[${this.id}] start failed: ${err.message}`);
      this.send({ type: 'error', message: 'Could not start the login browser. Please try again.' });
      await this.stop('start-error');
    }
  }

  startCookiePoll() {
    this.cookiePoll = setInterval(async () => {
      if (this.closed || !this.context) return;
      let cookies;
      try { cookies = await this.context.cookies(); } catch { return; }

      const found = {};
      for (const name of COOKIE_NAMES) {
        const c = cookies.find((x) => x.name === name && x.value);
        if (c) found[name] = c.value;
      }

      if (COOKIE_NAMES.every((n) => found[n])) {
        const value = COOKIE_NAMES.map((n) => `${n}=${found[n]}`).join('; ');
        this.log(`[${this.id}] cookies captured (${Math.round((Date.now() - this.startedAt) / 1000)}s)`);
        this.send({
          type: 'cookies',
          value,
          live_ssoprovider_session: found.live_ssoprovider_session,
          spxlrn_session: found.spxlrn_session,
        });
        await this.stop('success');
      }
    }, 1000);
  }

  armTimers() {
    const idleMs = this.config.idleTimeoutMs || 90000;
    const hardMs = this.config.hardTimeoutMs || 300000;
    this.resetIdle = () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        this.send({ type: 'timeout', reason: 'idle' });
        this.stop('idle-timeout');
      }, idleMs);
    };
    this.resetIdle();
    this.hardTimer = setTimeout(() => {
      this.send({ type: 'timeout', reason: 'hard' });
      this.stop('hard-timeout');
    }, hardMs);
  }

  async handleMessage(msg) {
    if (this.closed || !this.cdp) return;
    if (!msg || msg.type !== 'input' || !msg.event) return;
    if (this.resetIdle) this.resetIdle();
    try {
      await this.dispatchInput(msg.event);
    } catch {}
  }

  async dispatchInput(ev) {
    const viewport = this.config.viewport || { width: 1280, height: 800 };
    const clamp = (v, max) => Math.max(0, Math.min(max, v));

    switch (ev.kind) {
      case 'mousemove':
      case 'mousedown':
      case 'mouseup': {
        const type = ev.kind === 'mousemove' ? 'mouseMoved'
          : ev.kind === 'mousedown' ? 'mousePressed' : 'mouseReleased';
        await this.cdp.send('Input.dispatchMouseEvent', {
          type,
          x: clamp(ev.x, viewport.width),
          y: clamp(ev.y, viewport.height),
          button: BUTTONS[ev.button] || 'left',
          buttons: ev.buttons || 0,
          clickCount: ev.kind === 'mousemove' ? 0 : (ev.clickCount || 1),
        });
        break;
      }
      case 'wheel': {
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: clamp(ev.x, viewport.width),
          y: clamp(ev.y, viewport.height),
          deltaX: ev.deltaX || 0,
          deltaY: ev.deltaY || 0,
        });
        break;
      }
      case 'keydown': {
        if (VK[ev.key] != null) {
          await this.cdp.send('Input.dispatchKeyEvent', {
            type: 'keyDown', key: ev.key, code: ev.code || ev.key,
            windowsVirtualKeyCode: VK[ev.key],
          });
          await this.cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key: ev.key, code: ev.code || ev.key,
            windowsVirtualKeyCode: VK[ev.key],
          });
        } else if (typeof ev.key === 'string' && ev.key.length === 1) {
          await this.cdp.send('Input.insertText', { text: ev.key });
        }
        break;
      }
      default:
        break;
    }
  }

  async stop(reason) {
    if (this.closed) return;
    this.closed = true;
    this.log(`[${this.id}] closing (${reason})`);

    if (this.cookiePoll) clearInterval(this.cookiePoll);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.hardTimer) clearTimeout(this.hardTimer);

    try { if (this.cdp) await this.cdp.send('Page.stopScreencast').catch(() => {}); } catch {}
    try { if (this.context) await this.context.close(); } catch {}
    try { if (this.browser) await this.browser.close(); } catch {}

    try { if (this.ws.readyState === this.ws.OPEN) this.ws.close(); } catch {}

    this.onDone(this.id);
  }
}

module.exports = SupervisedSession;

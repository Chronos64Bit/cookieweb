const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const SESSION_COOKIE = 'spxlrn_session';

function STEALTH_INIT() {
  Object.defineProperty(navigator, 'webdriver', { get: () => false });
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  Object.defineProperty(navigator, 'languages', { get: () => ['en-GB', 'en'] });
  window.chrome = window.chrome || { runtime: {} };
}

const usedDisplays = new Set();
function allocDisplay(base) {
  for (let d = base; d < base + 100; d++) {
    if (!usedDisplays.has(d)) { usedDisplays.add(d); return d; }
  }
  throw new Error('no free X display');
}
function freeDisplay(d) { usedDisplays.delete(d); }

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function x11Env() {
  const e = { ...process.env, XDG_SESSION_TYPE: 'x11' };
  delete e.WAYLAND_DISPLAY;
  return e;
}

function cleanStaleX(display) {
  for (const f of [`/tmp/.X11-unix/X${display}`, `/tmp/.X${display}-lock`]) {
    try { fs.unlinkSync(f); } catch {}
  }
}

async function waitForX(display, timeoutMs = 8000) {
  const sock = `/tmp/.X11-unix/X${display}`;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(sock)) return true;
    await delay(50);
  }
  throw new Error(`Xvfb :${display} did not come up`);
}

async function waitForPort(port, label, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (ok) return true;
    await delay(50);
  }
  throw new Error(`${label || 'service'} on ${port} did not come up`);
}

async function connectCDP(url, attempts = 12) {
  for (let i = 0; i < attempts; i++) {
    try { return await chromium.connectOverCDP(url); } catch { await delay(300); }
  }
  throw new Error('CDP connect failed');
}

class VncSession {
  constructor({ id, ws, config, logger, onDone }) {
    this.id = id;
    this.ws = ws;
    this.config = config;
    this.log = logger || (() => {});
    this.onDone = onDone || (() => {});

    this.display = null;
    this.vncPort = null;
    this.token = crypto.randomBytes(16).toString('hex');

    this.xvfb = null;
    this.x11vnc = null;
    this.chrome = null;
    this.userDataDir = null;
    this.browser = null;
    this.context = null;
    this.page = null;

    this.vncWs = null;
    this.tcp = null;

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

  async start() {
    const vp = this.config.viewport || { width: 1280, height: 800 };
    const vcfg = this.config.vnc || {};
    try {
      this.display = allocDisplay(Number(vcfg.displayBase) || 100);
      this.vncPort = (Number(vcfg.rfbPortBase) || 6000) + (this.display - (Number(vcfg.displayBase) || 100));

      cleanStaleX(this.display);
      this.xvfb = spawn('Xvfb', [
        `:${this.display}`, '-screen', '0', `${vp.width}x${vp.height}x24`, '-nolisten', 'tcp',
      ], { stdio: 'ignore', env: x11Env() });
      this.xvfb.on('error', (e) => this.log(`[${this.id}] Xvfb error: ${e.message}`));
      await waitForX(this.display);

      this.debugPort = (Number(vcfg.debugPortBase) || 9200) + (this.display - (Number(vcfg.displayBase) || 100));
      this.userDataDir = path.join(os.tmpdir(), `cg-chrome-${this.id}`);
      this.chrome = spawn(vcfg.chromePath || 'google-chrome', [
        `--app=${this.config.startUrl}`,
        `--remote-debugging-port=${this.debugPort}`,
        `--user-data-dir=${this.userDataDir}`,
        '--no-sandbox', '--test-type',
        '--disable-blink-features=AutomationControlled',
        '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble',
        `--window-size=${vp.width},${vp.height}`, '--window-position=0,0',
      ], { stdio: 'ignore', env: { ...x11Env(), DISPLAY: `:${this.display}` }, detached: true });
      this.chrome.on('error', (e) => this.log(`[${this.id}] chrome error: ${e.message}`));

      await waitForPort(this.debugPort, 'chrome-cdp');
      this.browser = await connectCDP(`http://127.0.0.1:${this.debugPort}`);
      this.context = this.browser.contexts()[0];
      await this.context.addInitScript(STEALTH_INIT);
      this.page = this.context.pages()[0];

      this.x11vnc = spawn('x11vnc', [
        '-display', `:${this.display}`, '-rfbport', String(this.vncPort),
        '-localhost', '-nopw', '-forever', '-shared', '-quiet', '-nocursorshape', '-noxdamage',
      ], { stdio: 'ignore', env: x11Env() });
      this.x11vnc.on('error', (e) => this.log(`[${this.id}] x11vnc error: ${e.message}`));
      await waitForPort(this.vncPort, 'x11vnc');

      this.send({
        type: 'ready',
        vnc: `/vncws?id=${encodeURIComponent(this.id)}&t=${this.token}`,
        w: vp.width,
        h: vp.height,
      });
      this.log(`[${this.id}] vnc up on :${this.display} (port ${this.vncPort})`);

      this.startCookiePoll();
      this.armTimers();
    } catch (err) {
      this.log(`[${this.id}] start failed: ${err.message}`);
      this.send({ type: 'error', message: 'Could not start the login session. Please try again.' });
      await this.stop('start-error');
    }
  }

  bridge(vncWs) {
    if (this.closed) { try { vncWs.close(); } catch {} return; }
    this.vncWs = vncWs;
    const tcp = net.connect(this.vncPort, '127.0.0.1');
    this.tcp = tcp;

    tcp.on('data', (d) => { if (vncWs.readyState === vncWs.OPEN) vncWs.send(d); });
    vncWs.on('message', (d) => { this.resetIdle && this.resetIdle(); try { tcp.write(d); } catch {} });
    vncWs.on('close', () => { try { tcp.destroy(); } catch {} });
    vncWs.on('error', () => { try { tcp.destroy(); } catch {} });
    tcp.on('error', () => { try { vncWs.close(); } catch {} });
    tcp.on('close', () => { try { vncWs.close(); } catch {} });
    this.log(`[${this.id}] RFB bridged`);
  }

  startCookiePoll() {
    this.cookiePoll = setInterval(async () => {
      if (this.closed || !this.context) return;

      let all;
      try { all = await this.context.cookies(); } catch { return; }
      if (!all.some((c) => c.name === SESSION_COOKIE && c.value)) return;

      let tabUrl = null;
      try {
        for (const p of this.context.pages()) {
          const u = p.url();
          if (/\.sparx-learning\.com/.test(u) && !/\bselectschool\./.test(u)) { tabUrl = u; break; }
        }
      } catch {}

      let cookies;
      try {
        cookies = tabUrl
          ? await this.context.cookies(tabUrl)
          : all.filter((c) => c.domain.replace(/^\./, '').endsWith('sparx-learning.com'));
      } catch { return; }
      if (!cookies.length) return;

      const value = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      this.log(`[${this.id}] cookies captured: ${cookies.length} for ${tabUrl ? new URL(tabUrl).host : 'sparx-learning.com'} (${Math.round((Date.now() - this.startedAt) / 1000)}s)`);
      this.send({ type: 'cookies', value });
      await this.stop('success');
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

  handleMessage() {}

  async stop(reason) {
    if (this.closed) return;
    this.closed = true;
    this.log(`[${this.id}] closing (${reason})`);

    if (this.cookiePoll) clearInterval(this.cookiePoll);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.hardTimer) clearTimeout(this.hardTimer);

    try { if (this.tcp) this.tcp.destroy(); } catch {}
    try { if (this.vncWs && this.vncWs.readyState === this.vncWs.OPEN) this.vncWs.close(); } catch {}

    try { if (this.browser) await this.browser.close(); } catch {}
    try { if (this.chrome && this.chrome.pid) process.kill(-this.chrome.pid, 'SIGKILL'); } catch {}

    try { if (this.x11vnc) this.x11vnc.kill('SIGKILL'); } catch {}
    try { if (this.xvfb) this.xvfb.kill('SIGKILL'); } catch {}
    if (this.display != null) { cleanStaleX(this.display); freeDisplay(this.display); }
    try { if (this.userDataDir) fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch {}

    try { if (this.ws.readyState === this.ws.OPEN) this.ws.close(); } catch {}

    this.onDone(this.id);
  }
}

module.exports = VncSession;

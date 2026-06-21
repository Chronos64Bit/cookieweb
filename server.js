const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');

const config = require('./config.json');
const SessionManager = require('./src/sessionManager');

const log = (...a) => console.log(new Date().toISOString(), ...a);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.get('/healthz', (req, res) => res.json({ ok: true, ...manager.stats() }));
app.use('/novnc', express.static(path.join(__dirname, 'node_modules/@novnc/novnc'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=86400'),
}));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
}));

const server = http.createServer(app);
const manager = new SessionManager(config, (...a) => log('[sessions]', ...a));

const wssControl = new WebSocketServer({ noServer: true, perMessageDeflate: false });
const wssVnc = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
  if (pathname === '/ws') {
    wssControl.handleUpgrade(req, socket, head, (ws) => {
      manager.handleConnection(ws, clientIp(req), connectionOpts(req));
    });
  } else if (pathname === '/vncws') {
    wssVnc.handleUpgrade(req, socket, head, (ws) => {
      const u = new URL(req.url, 'http://localhost');
      manager.bridgeVnc(u.searchParams.get('id'), u.searchParams.get('t'), ws);
    });
  } else {
    socket.destroy();
  }
});

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function connectionOpts(req) {
  const u = new URL(req.url, 'http://localhost');
  const width = clamp(Number(u.searchParams.get('w')) || 1280, 320, 1280);
  const height = clamp(Number(u.searchParams.get('h')) || 800, 480, 1400);
  return { viewport: { width, height } };
}

const PORT = Number(config.port) || 8787;
const HOST = config.host || '127.0.0.1';
server.listen(PORT, HOST, () => {
  log(`Sparx Cookie Getter listening on http://${HOST}:${PORT}`);
  log(`maxConcurrent=${config.maxConcurrent}. Expose with: cloudflared tunnel --url http://localhost:${PORT}`);
});

function shutdown() {
  log('shutting down…');
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

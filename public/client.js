import RFB from '/novnc/core/rfb.js';

const panels = {
  start: document.getElementById('start-panel'),
  queue: document.getElementById('queue-panel'),
  stream: document.getElementById('stream-panel'),
  result: document.getElementById('result-panel'),
  message: document.getElementById('message-panel'),
};
const screenEl = document.getElementById('screen');
const canvasWrap = document.getElementById('canvas-wrap');
const queueText = document.getElementById('queue-text');
const cookieOut = document.getElementById('cookie-out');
const messageText = document.getElementById('message-text');
const streamHint = document.getElementById('stream-hint');
const kbd = document.getElementById('kbd');

const isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
if (isTouch) document.body.classList.add('touch');

const SPECIAL = {
  Enter: 0xff0d, Tab: 0xff09, Backspace: 0xff08, Escape: 0xff1b, Delete: 0xffff,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  Home: 0xff50, End: 0xff57,
};
function keysymForChar(ch) {
  const cp = ch.codePointAt(0);
  return (cp >= 0x20 && cp <= 0xff) ? cp : (0x01000000 + cp);
}

let ctrl = null;
let rfb = null;
let finished = false;
let vncUrl = null;
let rfbReconnects = 0;
let reconnectAllowed = false;

function show(name) {
  Object.entries(panels).forEach(([k, el]) => el.classList.toggle('hidden', k !== name));
}

function remoteViewport() {
  if (isTouch) {
    return {
      w: Math.min(Math.max(Math.round(window.innerWidth), 360), 760),
      h: Math.min(Math.max(Math.round(window.innerHeight), 560), 1200),
    };
  }
  return { w: 1280, h: 800 };
}

function wsBase() { return (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host; }

function connect() {
  cleanup();
  finished = false;
  reconnectAllowed = true;
  show('queue');
  queueText.textContent = 'Finding you a slot…';
  streamHint.style.display = '';

  const vp = remoteViewport();
  ctrl = new WebSocket(`${wsBase()}/ws?w=${vp.w}&h=${vp.h}${isTouch ? '&touch=1' : ''}`);
  ctrl.onopen = () => { queueText.textContent = 'Opening your Sparx login…'; };
  ctrl.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    handleControl(msg);
  };
  ctrl.onclose = () => {
    if (finished) return;
    if (panels.stream.classList.contains('hidden') && panels.queue.classList.contains('hidden')) return;
    showMessage('The connection dropped before we got your cookies. Give it another go.');
  };
  ctrl.onerror = () => {};
}

function handleControl(msg) {
  switch (msg.type) {
    case 'queue':
      show('queue');
      queueText.textContent = `You're #${msg.position} in line, hang tight...`;
      break;
    case 'ready':
      startRFB(msg);
      break;
    case 'cookies':
      finished = true;
      cookieOut.value = msg.value;
      show('result');
      cleanup();
      break;
    case 'timeout':
      showMessage(msg.reason === 'idle'
        ? "We closed your window after a while of no activity. Start again when you're ready."
        : 'Your session hit the time limit. Start again to get your cookies.');
      break;
    case 'busy':
      showMessage(msg.message || "We're at capacity right now. Try again in a moment.");
      break;
    case 'error':
      showMessage(msg.message || 'Something went wrong on our end. Try again.');
      break;
    default:
      break;
  }
}

function startRFB(msg) {
  if (msg.w && msg.h) canvasWrap.style.aspectRatio = `${msg.w} / ${msg.h}`;
  vncUrl = `${wsBase()}${msg.vnc}`;
  rfbReconnects = 0;
  show('stream');
  mountRFB();
}

function mountRFB() {
  rfb = new RFB(screenEl, vncUrl);
  rfb.scaleViewport = true;
  rfb.clipViewport = false;
  rfb.resizeSession = false;
  rfb.background = '#000';
  rfb.showDotCursor = true;
  rfb.focusOnClick = !isTouch;

  rfb.addEventListener('connect', () => { streamHint.style.display = 'none'; rfbReconnects = 0; });
  rfb.addEventListener('disconnect', () => {
    rfb = null;
    if (finished || !reconnectAllowed) return;
    if (ctrl && ctrl.readyState === WebSocket.OPEN && rfbReconnects < 8) {
      rfbReconnects++;
      streamHint.textContent = 'Reconnecting…';
      streamHint.style.display = '';
      setTimeout(() => {
        if (!finished && reconnectAllowed && ctrl && ctrl.readyState === WebSocket.OPEN) mountRFB();
      }, 800);
    }
  });
}

function showMessage(text) {
  messageText.textContent = text;
  show('message');
  cleanup();
}

function cleanup() {
  reconnectAllowed = false;
  if (rfb) { try { rfb.disconnect(); } catch (e) {} rfb = null; }
  if (ctrl) { try { ctrl.close(); } catch (e) {} ctrl = null; }
  try { kbd.blur(); } catch (e) {}
}

let shadowPrev = '';
function focusKbd() { try { kbd.focus({ preventScroll: true }); } catch (e) {} }
function resetShadow() { kbd.value = ''; shadowPrev = ''; }

if (isTouch) {
  function syncShadow() {
    if (!rfb) return;
    const cur = kbd.value;
    let i = 0;
    const max = Math.min(cur.length, shadowPrev.length);
    while (i < max && cur[i] === shadowPrev[i]) i++;
    for (let k = 0; k < shadowPrev.length - i; k++) rfb.sendKey(SPECIAL.Backspace, 'Backspace');
    for (const ch of cur.slice(i)) rfb.sendKey(keysymForChar(ch), null);
    shadowPrev = cur;
  }
  let composing = false;
  kbd.addEventListener('compositionstart', () => { composing = true; });
  kbd.addEventListener('compositionend', () => { composing = false; syncShadow(); });
  kbd.addEventListener('input', (e) => { if (composing && e.isComposing) return; syncShadow(); });
  kbd.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (SPECIAL[e.key] != null) { e.preventDefault(); rfb && rfb.sendKey(SPECIAL[e.key], e.key); }
  });

  let tp = null;
  screenEl.addEventListener('touchstart', (e) => {
    const t = e.changedTouches[0]; tp = { x: t.clientX, y: t.clientY, time: Date.now() };
  }, { capture: true, passive: true });
  screenEl.addEventListener('touchend', (e) => {
    if (!tp) return;
    const t = e.changedTouches[0];
    if (Math.hypot(t.clientX - tp.x, t.clientY - tp.y) < 12 && Date.now() - tp.time < 700) {
      resetShadow(); focusKbd();
    }
    tp = null;
  }, { capture: true, passive: true });
}

document.getElementById('start-btn').addEventListener('click', connect);
document.getElementById('retry-btn').addEventListener('click', connect);
document.getElementById('again-btn').addEventListener('click', connect);
document.getElementById('kbd-btn').addEventListener('click', () => {
  if (document.activeElement === kbd) { try { kbd.blur(); } catch (e) {} }
  else { resetShadow(); focusKbd(); }
});
document.getElementById('copy-btn').addEventListener('click', async () => {
  const btn = document.getElementById('copy-btn');
  try {
    await navigator.clipboard.writeText(cookieOut.value);
  } catch {
    cookieOut.removeAttribute('readonly'); cookieOut.select(); document.execCommand('copy'); cookieOut.setAttribute('readonly', '');
  }
  btn.textContent = 'Copied!';
  setTimeout(() => { btn.textContent = 'Copy cookies'; }, 1500);
});

const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');

chromium.use(StealthPlugin());

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--ignore-certificate-errors',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process',
  '--ignore-certificate-errors-spki-list',
];

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.3537.71',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:143.0) Gecko/20100101 Firefox/143.0',
];

function getLoginProxy(config = {}) {
  const env = process.env;
  const cfg = config.loginProxy || {};
  const server = env.LOGIN_PROXY_SERVER || cfg.server;
  if (!server) return undefined;
  const proxy = { server };
  const username = env.LOGIN_PROXY_USERNAME || cfg.username;
  const password = env.LOGIN_PROXY_PASSWORD || cfg.password;
  const bypass = env.LOGIN_PROXY_BYPASS || cfg.bypass;
  if (username) proxy.username = username;
  if (password) proxy.password = password;
  if (bypass) proxy.bypass = bypass;
  return proxy;
}

async function launch(config = {}, opts = {}) {
  const viewport = config.viewport || { width: 1280, height: 800 };
  const headful = Boolean(opts.display);

  const args = [...LAUNCH_ARGS];
  if (headful) {
    args.push('--kiosk', '--start-fullscreen',
      `--window-size=${viewport.width},${viewport.height}`, '--window-position=0,0');
  }

  let headfulEnv;
  if (headful) {
    headfulEnv = { ...process.env, DISPLAY: opts.display, XDG_SESSION_TYPE: 'x11' };
    delete headfulEnv.WAYLAND_DISPLAY;
  }

  const browser = await chromium.launch({
    headless: !headful,
    proxy: getLoginProxy(config),
    args,
    ...(headful ? { env: headfulEnv } : {}),
  });

  const context = await browser.newContext({
    userAgent: USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
    viewport,
    ignoreHTTPSErrors: true,
  });

  const page = await context.newPage();

  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    window.chrome = { runtime: {} };
    const originalQuery = window.navigator.permissions.query;
    window.navigator.permissions.query = (parameters) => (
      parameters.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : originalQuery(parameters)
    );
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
  });

  return { browser, context, page };
}

module.exports = { launch, getLoginProxy };

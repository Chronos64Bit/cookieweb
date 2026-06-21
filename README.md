# Sparx Cookie Getter

A small web app that hands a user their Sparx session cookies
(`live_ssoprovider_session` + `spxlrn_session`) **without ever taking their password**.

It replaces the old unpacked Chrome extension (`Sparx-Cookie-Getter-main/`, kept here for
reference) that users had to sideload in developer mode.

## How it works

1. The user opens the page and clicks **Start**.
2. The server launches a real (headless) Chromium via Playwright, navigated to the Sparx
   school-select / login page, and **streams it to the user** over a WebSocket (CDP
   screencast for the picture, CDP input for their mouse/keyboard).
3. The user logs in to Sparx *themselves* — native login or Google/Microsoft SSO, exactly
   as they normally would. We never see the password.
4. The moment they land inside Sparx, the server scrapes the two session cookies, sends
   them to the user (with a copy button), and tears the browser down.

Cookies are held in memory only, sent once to that user, and never written to disk or
logged.

## Run it

```bash
npm install
npx playwright install chromium
npm start            # binds 127.0.0.1:8787 by default (see config.json)
```

Then open http://localhost:8787.

## Expose via Cloudflare tunnel

Quick (ephemeral) tunnel:

```bash
cloudflared tunnel --url http://localhost:8787
```

Or a named tunnel for a stable hostname (see Cloudflare docs). WebSockets pass through
Cloudflare tunnels by default, so the live stream works with no extra config.

The server binds to `127.0.0.1` only — all public traffic should arrive through the
tunnel.

## Configuration (`config.json`)

| Key | Meaning |
| --- | --- |
| `maxConcurrent` | Max simultaneous live browsers. Each Chromium is ~0.4–0.6 GB; tune to host RAM (`~RAM / 0.6GB`). |
| `maxQueue` | Max users waiting for a free slot before new ones get a "busy" message. |
| `queueWaitMs` | Max time a user waits in queue before "busy" (0 = wait indefinitely). |
| `idleTimeoutMs` | Kill a session after this long with no user input. |
| `hardTimeoutMs` | Absolute cap on a session's lifetime. |
| `rateLimit` | Per-IP cap on session starts within `windowMs`. |
| `screencast` | JPEG quality / max dimensions / frame rate of the stream. |
| `startUrl` | Where the supervised browser begins. |
| `loginProxy` | Optional outbound proxy for the browser (relief valve if Sparx throttles our IP under load). Also settable via `LOGIN_PROXY_SERVER` / `LOGIN_PROXY_USERNAME` / `LOGIN_PROXY_PASSWORD` / `LOGIN_PROXY_BYPASS` env vars. |

## Scaling note

Average load (~7.5k users / 2 days) is low, but after-school peaks can mean tens of
simultaneous live browsers. A single host has a hard ceiling. If load testing shows peaks
exceed one box, run multiple worker hosts behind the tunnel or move to a hosted browser
pool. The `maxConcurrent` cap + queue make the app degrade gracefully (queue / busy)
rather than crash in the meantime.

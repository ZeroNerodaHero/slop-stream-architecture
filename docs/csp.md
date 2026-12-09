# Content Security Policy

Shield (end-to-end encrypted DMs and private groups) only means something if the page can't be made to run script it didn't ship with. This is Phase 0 of the Shield build: one strict policy on every page, sent report-only first, then enforced.

## Where it lives

- `frontend/Caddyfile` and `frontend/Caddyfile.edge` both define a `(csp)` snippet and import it at the top of the `:443` site and inside its `handle_errors`, so it covers the shell, `/watch/*` (rendered by `api/src/profile.rs`), `/people`, `/groups/*`, the fallback page and the maintenance page.
- The header name comes from `{$CSP_HEADER:Content-Security-Policy}`, passed to the `frontend` Caddy container by `docker-compose.yml`. It is enforced in prod. Going back to report-only means `CSP_HEADER=Content-Security-Policy-Report-Only` in the edge `.env` and recreating `frontend`; `report-uri` keeps working either way.
- `Reporting-Endpoints: csp="/api/csp-report"` goes with it, and the policy ends in `report-uri /api/csp-report; report-to csp`.
- The desktop app loads `https://nodentity.xyz` remotely, so the site header is its policy. `desktop/src-tauri/tauri.conf.json` sets `app.security.csp` to the same policy (plus `ipc: http://ipc.localhost` in `connect-src`, minus the report directives) and `freezePrototype: true` for anything Tauri would ever serve locally. `desktop/scripts/check-config.mjs` runs in `desktop-check` and fails if `remote.urls` stops being pinned to `https://nodentity.xyz`, the csp goes missing or loosens `script-src`, or `freezePrototype` is off.

## The policy

| Directive | Value | Why |
|---|---|---|
| `script-src` | `'self' 'wasm-unsafe-eval' https://challenges.cloudflare.com https://static.cloudflareinsights.com` | our bundles, WebAssembly compile (inochi, MediaPipe, RNNoise), Turnstile, Cloudflare Web Analytics beacon |
| `style-src` | `'self' 'unsafe-inline'` | the inlined shell css and React style attributes |
| `img-src` | `'self' data: blob:` + Twitch and Kick emote hosts + `i.ytimg.com` | chat emotes, YouTube posters |
| `media-src` | `'self' blob: https:` | linked `.mp4/.webm/.mov` play inline from any host |
| `connect-src` | `'self' wss://nodentity.xyz https://relay.nodentity.xyz https://cloudflareinsights.com data: blob:` | api, sockets (older Safari needs the explicit `wss:`), WHIP restream, Web Analytics beacon posts, local object URLs |
| `frame-src` | Turnstile + the inline players (youtube-nocookie, vimeo, twitch player and clips, streamable, dailymotion, tiktok) | |
| `worker-src` / `child-src` | `'self' blob:` | Vite workers, SharedWorker, AudioWorklets |
| `object-src` / `base-uri` | `'none'` | |
| `form-action` / `frame-ancestors` | `'self'` | |

## No inline script

The three inline scripts that used to sit in `frontend/index.html` are now `frontend/src/boot/theme.js` (theme vars, text size and shape before first paint) and `frontend/src/boot/prefetch.js` (the early `/api/me`, watch grant, peer, `/ws` and `/api/streams` fetches). The `bootScript()` plugin in `frontend/vite.config.mts` joins them with the code `preloadFirstPage()` and `deferStylesheet()` used to inline (first-page `modulepreload` links and the late stylesheet loader), each wrapped in its own function, into one classic script `assets/boot-<hash>.js`. It sits right after the inlined shell `<style>` at the top of `<head>`, so it still runs before first paint, and the shell css still comes before the full stylesheet. In dev, the two files are injected as plain `<script src>` tags.

`frontend/scripts/no-inline-script.mjs` runs in `npm run build` after `vite build` and fails if `dist/index.html` or `dist/og-shell.html` has a `<script>` without `src` (other than `application/ld+json`), an `on*=` attribute or a `javascript:` url.

## Reports

`POST /api/csp-report` (`api/src/csp_report.rs`) takes `application/csp-report` (one report) or `application/reports+json` (a batch, only `csp-violation` entries read), at most 8 KB, rate tier `REPORT` like `/api/errors`. It logs one line per (directive, blocked origin, document path) at most once a minute:

```
csp report report script-src-elem blocked inline on /watch/abc
```

Only the blocked URL's origin (or keyword like `inline`, `eval`, `data`) and the page path are kept. Query strings, the `script-sample` and anything else in the report are dropped, and every field is reduced to a safe character set so a report can't forge log lines. To read them on eve: `docker logs api 2>&1 | grep 'csp report'`.

## Moving to enforce

1. Report-only runs in prod for 7 days with no `script-src` report from our own pages; every other report is explained (an extension) or fixed.
2. The Cloudflare features in `docs/cloudflare-cache-rules.md` ("CSP") are off.
3. Every page loads, Turnstile renders, a YouTube embed plays, workers start, WASM runs, and `/events`, `/rt`, `/chat`, `/voice` and `/ws` connect, with the header enforced.
4. The desktop app loads and native capture still works.
5. The OBS overlay still loads as a browser source (`frame-ancestors 'self'`).

Enforced in prod on 2026-12-09 after a clean report-only probe (webkit and chromium, `/`, `/watch/*`, `/groups/*`, `/people`, `/explore`, the 404 shell, settings, DMs), with the Cloudflare Web Analytics beacon allowed.

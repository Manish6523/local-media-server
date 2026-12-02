# Watch party 4: internet gate, invites, exe joining — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A friend over the internet can join a party through an invite link, seeing only that party, while nothing else of the server (library, files, settings, API keys) is reachable from the internet; the home port stops answering other websites; and the exe can join another host's party.

**Architecture:** A second HTTP listener (the gate, default port 2887, off by default, loopback unless changed) answers an allowlist only, and **never calls Next's request handler**. It serves two standalone pages (`gate/join.html`, `gate/watch.html`) built on plan 3's `vendor/party.js` bundle and the vendored hls.js, its own party-scoped media routes under `/g/*`, and Socket.IO. There is one Socket.IO server: `io.attach(gateServer, { allowRequest })` adds the gate's engine to the existing `io`, so `attachParty`'s rooms, `io.to(...)` and approvals reach gate sockets unchanged; gate sockets are marked `socket.data.gate = true` and a per-socket packet filter (`socket.use`) lets through only a guest's events, whatever the transport. Being on the gate makes a member an internet member (low rung, no voice, never host). The Next pages `/join/<code>` and `/watch/<code>` stay home-only on 2886. Port 2886 is unchanged except for narrowed CORS (Socket.IO and `proxy.ts`). Invites carry a 128-bit secret; approved guests exchange a one-time ticket for an HttpOnly media cookie that every `/g/*` media route checks against the room.

**Tech Stack:** Node `http` in `server.ts` and `lib/gate/`, Socket.IO 4 (one `Server`, two engines), plan 3's `vendor/party.js` + `vendor/hls.min.js` (hls.js 1.6.16 dist), plain ES2019 page scripts, `qrcode` (existing dependency), Electron main/preload for exe joining, node:test + rig.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md` sections 2 (non-goals, anti-goals), 6.5 (internet members never host), 6.8, 6.9 (exe joining, two links), 8 (gate tests), 11. Plans 1-3 built (prepared streams with `low` rung parameter, `Report.plays`, TV app and its bundle).

## Global Constraints

- Gate: separate listener, default port 2887, **off by default**, binds `127.0.0.1` unless changed; refuses to enable without an `https://` public address setting. Enabling, disabling or changing port/bind takes effect without a restart (the gate is closed and reopened on `POST /api/config`).
- The gate never calls Next's handler; `lib/gate/gate.ts` does not receive it.
- Allowlist only (decided on the raw, undecoded URL; methods `GET`/`HEAD`, plus `POST` for `/g/seat` only; `OPTIONS` → 404):
  - pages: `/join/<code>`, `/watch/<code>` with `<code>` = `[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}`, no query string;
  - assets: `/g/static/party.js`, `/g/static/hls.min.js`, `/g/static/gate.css`, `/g/static/join.js`, `/g/static/watch.js`, `/g/static/icon.png` (an exact list, no prefix matching);
  - socket: `/socket.io/` (handled by the gate's engine before the allowlist handler);
  - media (cookie-checked): `/g/media/<id>`, `/g/artwork/<id>/<poster|backdrop>`, `/g/subtitle/<id>/<track>`, `/g/prepared/<id>-<fp>/<name>` with `<name>` matching plan 2's `^(master\.m3u8|(original|low|audio-\d+)/(index\.m3u8|init\.mp4|seg_\d+\.m4s))$`;
  - `POST /g/seat`.
  - Path characters allowed: `[A-Za-z0-9/_.\-]` only (no `%` at all — no gate path needs it), no `//`, no `.` or `..` segment, URL ≤ 2048 bytes, query only on `/socket.io/`. Everything else 404 with an empty body (not 403, no detail).
- Invite: `https://<public address>/join/<code>#<secret>`, secret 128-bit (`crypto.randomBytes(16)`, base64url), one per party, ends with the party or "New link". The secret is sent only in socket payloads, never in a URL.
- Limits: failures only. A correct secret is never refused. Failed invite attempts are delayed then refused per client bucket (10 per 10 min) and in total (100 per 10 min); IPv4 buckets per address, IPv6 per /64.
- Client address (`clientAddress(remote: string, headers, settings): string`):

  | connection from | `gate_client_header` | result |
  |---|---|---|
  | not loopback, not `gate_proxy_address` | any | the connection's address |
  | loopback or proxy | unset | the connection's address |
  | loopback or proxy | `CF-Connecting-IP` (single value) | the header value as is, if it parses as an IP |
  | loopback or proxy | `X-Forwarded-For` | the **rightmost** entry (the one the trusted proxy appended) |
  | loopback or proxy | set but missing/unparsable | the shared bucket `unknown` |

  `::ffff:` is stripped; `X-Forwarded-Proto` and `Host` are never trusted.
- The host approves every internet guest (knock), **also in the lobby**. Internet guests never become host (spec 6.5); voice is hidden for them and gate sockets cannot send `voice-*`, `webrtc-*`, old events, or reach `/api/turn-config` (there is no `/api` on the gate).
- Gate socket events (exact names): `party:ping`, `party:info` (only with a valid `secret`), `party:join` (`{ code, secret, name, joinId? }`), `party:resume`, `party:leave`, `party:report`, `party:chat`, `party:cancelJoin`. Everything else, including `party:create`, `party:list`, `party:command`, `party:start`, `party:approve`, `party:decline`, `party:handOver`, `party:invite-new`, `party:allow-internet`, is refused by the filter with `{ ok: false, error: 'invalid' }` when it has an ack and is dropped otherwise.
- Ticket and cookie: `party:approved` for an internet member carries `ticket` (32 bytes base64url, single use, valid 30 s, bound to member id + socket id). The page sends `POST /g/seat` with body `{ ticket }` (JSON, ≤ 1 kB) and `Origin` equal to the public address; the answer sets `__Host-vidlock_gate=<media token>; HttpOnly; Secure; SameSite=Strict; Path=/` — a separate random 128-bit media token, not the seat token. Media routes map media token → member → room and require `room.mediaId === id` and the rung/fingerprint current; on leave, seat release, title change or party end it stops working.
- `/g/media/<id>` returns exactly `{ id, title, year, type, season, episode, durationSec, audio: { index, label }[], subtitles: { track, label, language }[] }` — never `filepath`, folder names, OMDb ids or URLs. `/g/artwork` serves only local image files already in the data folder; a title whose artwork is only a remote URL → 404.
- CORS on 2886:
  - Socket.IO `allowRequest`: a request without `Origin` passes; with `Origin` it passes when the origin's host:port equals the `Host` header (same-origin), or it is `null` or `file://` (TV app), or it equals the public address; else refused (403 on polling, socket destroyed on upgrade). No interface list, no `*`.
  - `proxy.ts`: `/api/*` answers CORS only for same-origin requests; the TV routes keep their `tv-cors.cjs` answers (`null`/`file://`); a cross-origin `POST`/`PUT`/`DELETE` to `/api/config` (and every other `/api/*` write except `tv-cors.cjs`'s `PUT /api/watch-progress`) is refused 403 before the route runs.
- Internet guests always play prepared; the `low` rung is prepared when the host allows internet guests. Admission: `floor(0.8 × upload / 2.2)` internet guests (upload setting in Mbps, default 10 → 3); they get `original` only if `count × original bitrate ≤ 0.8 × upload` for everyone. The gate serves each guest a master playlist listing only the rungs allowed to them.
- Party screens (PC and TV) show two labelled links: "Same Wi-Fi" (LAN) and "Internet" (public); only the first becomes a QR code by default (existing `qrcode` dependency; no own encoder).
- Every string from another person is rendered as text (React text nodes on the PC, `textContent` on the gate pages and the TV).
- Exe "Join party" accepts a link or address + code; opens that host's pages in the same window with a visible "Back to my library"; remote pages get no preload bridge and no Node access.
- Bundle freshness (plan 3): a task that changes code bundled into `vendor/party.js` rebuilds it in the same commit. `PROTOCOL` stays 3: the new fields and events are additive.
- Docs: a short guide for a tunnel or reverse proxy with HTTPS (Task 6); Cloudflare's terms on video must be checked by the owner.
- Owner's order: code first, test at the end (Task 8). Tests never use port 2886, `data/`, or the repo `.next`; headless only.

## Review Focus

1. Path tricks on the gate: `/join/../api/config`, `%2e%2e`, `%5c`, double slashes, `/g/static/../../`, overlong URLs, `/_next/static/...`, `/api/static/posters/<id>`, `/g/artwork/<id of another title>`: all 404 with an empty body, and the gate module has no reference to Next at all.
2. An invite used after the party ended or after "New link": refused with "This invite has expired"; the old cookie no longer opens media; a cookie of room A on room B's title, or after the host changed the title: 404; a second use of a ticket, or one older than 30 s: refused.
3. Socket.IO on the gate: `party:create`, `party:command`, `voice-join`, `webrtc-offer`, `create-room` are refused over forced `polling` and over `websocket`; an internet guest joining a lobby knocks and is not seated until approved.
4. Client address: `X-Forwarded-For: 6.6.6.6, 1.2.3.4` from the proxy counts as `1.2.3.4`; the same header from a non-proxy address counts as that address; one bucket's 10 failures never refuse a correct secret, from that bucket or any other.
5. The exe's window on a remote host: `window.electronAPI` is undefined there; navigation to a third origin opens in the system browser only for `http(s)`; `ms-msdt:`, `search-ms:`, `file:` are dropped; a remote page's microphone/camera/notification request is denied.

Tests owned by tasks (not RF lines): a cross-site `POST /api/config` turning the gate on is refused (Task 1); `/g/media` never contains `filepath` (Task 3); the internet guest's pages request nothing outside the allowlist (Task 4, Task 8).

---

### Task 1: Settings and CORS on the home port

**Files:** Modify `server.ts`, `proxy.ts`, `tv-cors.cjs` (also accepts `file://` in its default origin list), `app/(main)/api/config/route.ts`, `app/(main)/settings/page.tsx` (section "Internet access"); Create `lib/gate/settings.ts`, `lib/gate/origin.ts`; Test `tests/party/gateSettings.test.ts`, `tests/party/origin.test.ts`

**Interfaces:**
- `gateSettings(): { enabled: boolean; port: number; bind: string; publicAddress: string | null; proxyAddress: string | null; clientHeader: string | null; uploadMbps: number }` from config keys `gate_enabled` (false), `gate_port` (2887), `gate_bind` ('127.0.0.1'), `gate_public_address`, `gate_proxy_address`, `gate_client_header` (`null` | `'CF-Connecting-IP'` | `'X-Forwarded-For'` — other values refused), `gate_upload_mbps` (10, 1..10000).
- `originAllowed(origin: string | undefined, host: string | undefined, publicAddress: string | null): boolean` — the rule in Global Constraints; used by Socket.IO `allowRequest` on 2886 and by `proxy.ts`.
- `onGateSettingsChanged(fn: (s) => void): () => void` — `POST /api/config` notifies; `server.ts` reopens the gate (Task 2).

- [ ] **Step 1: Tests**:
  - Defaults; `gate_client_header: 'X-Real-IP'` refused; enabling without an `https://` public address refused by `POST /api/config` with "Set an https:// public address first".
  - `originAllowed` table: no origin → true; `http://192.168.1.5:2886` with Host `192.168.1.5:2886` → true; `http://mypc.local:2886` with Host `mypc.local:2886` → true; same host other port → false; `null` → true; `file://` → true; the public address → true; `https://evil.example` → false; `http://192.168.1.5:2886.evil.example` → false.
  - Socket.IO on a test server built like `server.ts`: websocket and polling handshakes with `Origin: https://evil.example` are refused (polling 403, websocket closed before `connect`); `null` and same-origin connect.
  - `proxy.ts`: `GET /api/media` with `Origin: https://evil.example` gets no `Access-Control-Allow-Origin`; `OPTIONS /api/config` from that origin gets no allow headers; `POST /api/config {gate_enabled:true}` with `Origin: https://evil.example` → 403 and the config is unchanged; the same POST same-origin works; `tv-cors.cjs` still answers `null` and `file://` on its routes.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(gate): settings, and the home port stops answering other websites`.

### Task 2: The gate listener, its allowlist and the shared Socket.IO server

**Files:** Create `lib/gate/{gate,allow,address,limits}.ts`; Modify `server.ts`, `lib/party/server.ts` (`addMember(..., internet)` from `socket.data.gate`), `lib/party/voice.ts` (no change in behaviour; covered by the filter), `electron-builder.yml` (`gate/**` and `application/new-webos-build/vendor/{party.js,hls.min.js}` in `files`); Test `tests/party/gate.test.ts`, `tests/party/address.test.ts`

**Interfaces:**
- `startGate(o: { settings; io: Server; serveMedia: (req, res, route) => void; seat: (req, res) => void }): Promise<{ close(): Promise<void> }>` — creates `http.createServer`, `io.attach(server, { allowRequest, transports: ['websocket', 'polling'], pingInterval: PING_INTERVAL, pingTimeout: PING_TIMEOUT, maxHttpBufferSize: MESSAGE_MAX })` where `allowRequest` sets `req.viaGate = true` and `req.clientAddress = clientAddress(...)` and refuses a present `Origin` other than the public address; listens on `bind:port`. `close()` closes that engine (`engine.close()`) and the HTTP server; the home engine is untouched.
- `server.ts`: `io.use((socket, next) => { socket.data.gate = socket.request.viaGate === true; socket.data.address = socket.request.clientAddress ?? addressOf(socket); next(); })`; on connection of a gate socket `socket.use(([event], next) => GATE_EVENTS.has(event) ? next() : refuse(event))` registered before any handler runs. Caveats written in code comments and tested: `io.engine` and `io.httpServer` point only at the last attach, so shutdown closes both engines explicitly; `attachVoice` and the `OLD_EVENTS` handlers bind to gate sockets too and rely on the filter.
- `allow(method: string, rawUrl: string): { kind: 'page' | 'asset' | 'media' | 'seat'; code?: string; mediaId?: number; route?: string; file?: string } | null` — the Global Constraints allowlist, decided on `rawUrl` before any decoding; `/socket.io/` never reaches it (the engine's request listener runs first).
- `clientAddress(remote: string, headers: IncomingHttpHeaders, s: { proxyAddress: string | null; clientHeader: string | null }): string` and `bucketOf(address: string): string` (IPv6 → /64 prefix).
- Pages and assets are files read from `gate/` and `application/new-webos-build/vendor/` at a fixed map (no path joins from the URL); `Content-Type` fixed per file; `Cache-Control: no-cache`; headers on every gate answer: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'self'; media-src 'self' blob:; img-src 'self' data:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'`.

- [ ] **Step 1: Tests**:
  - Allowlist table of 60+ entries: allowed pages/assets/media/seat/socket; every route under `app/` (pages and `app/(main)/api/*`, listed from the filesystem at test time) and every file under `public/` → 404; RF1 tricks (`/join/../api/config`, `/join/ABCDEF/..`, `/%2e%2e/api/config`, `/join/ABCDEF%2f..`, `/g/static/..%5c..`, `//join/ABCDEF`, `/join/abcdef?x=1`, `/_next/static/chunks/main.js`, `/_next/image?url=…`, a 2049-byte URL) → 404 with an empty body; `OPTIONS` anything → 404; `POST /join/ABCDEF` → 404; `HEAD` on an asset → 200 without a body.
  - `gate.ts` source contains no import of `next` and no reference to `getRequestHandler` (grep in the test).
  - `clientAddress` table as in Global Constraints, including `X-Forwarded-For: 6.6.6.6, 1.2.3.4` from the proxy → `1.2.3.4`, the same header from `9.9.9.9` (not the proxy) → `9.9.9.9`, missing header from loopback with the header configured → `unknown`, `::ffff:1.2.3.4` → `1.2.3.4`; `bucketOf('2001:db8:1:2:3::1') === bucketOf('2001:db8:1:2:ffff::9')`.
  - Shared rooms: a party created on the home engine; a gate socket's `party:join` knock reaches the home host and `party:approved` reaches the gate socket.
  - Filter over forced `polling` and over `websocket`: `party:create`, `party:list`, `party:command`, `party:approve`, `voice-join`, `webrtc-offer`, `create-room` → refused or dropped and no room/voice state changes (RF3); allowed events work.
  - The gate listens only when enabled and only on `bind` (connecting to the LAN address fails with the default bind); toggling `gate_enabled` via `POST /api/config` opens/closes it without restarting; closing the gate leaves home sockets connected.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(gate): a second listener that answers an allowlist, on one Socket.IO server`.

### Task 3: Invites, knocks, tickets, cookies, media routes

**Files:** Modify `lib/party/{server,room,protocol}.ts`, `application/new-webos-build/vendor/party.js` (rebuilt: `npm run build:party`); Create `lib/gate/{invite,media,seat}.ts`; Test `tests/party/invite.test.ts`, `tests/party/gateMedia.test.ts`, additions to `tests/party/server.test.ts`

**Interfaces:**
- Room gains `invite: { secret: string; createdAt: number } | null` (made at create), `allowInternet: boolean` (false); member gains `internet: boolean` (in `PublicMember` too, additive; `PROTOCOL` stays 3).
- Host commands `party:invite-new` (new secret; old one refused; all internet members' media tokens stay valid while seated) and `party:allow-internet { on: boolean }`; the host's `seatAck` and `party:members` carry `invite: { secret } | null` for the host only.
- Gate join: `party:join { code, secret, name, joinId? }` from a gate socket → wrong/expired secret: `{ ok: false, error: 'expired' }` ("This invite has expired") and the failure counted for `bucketOf(socket.data.address)` and the total; right secret → always `knock()` (lobby included), never a direct seat; `allowInternet` off → `{ ok: false, error: 'closed' }` ("The host has not opened this party to the internet"). Admission over the limit → `full` with "This watch party is full for internet guests".
- `party:info { code, secret }` from a gate socket: answered only with a valid secret, else `expired`; from a home socket unchanged.
- `limits.ts` (gate): `failed(bucket): void`, `delayFor(bucket): number` (0 for the first 3 failures, then 1 s doubling to 8 s), `refuses(bucket): boolean` (10 per bucket per 10 min, 100 total per 10 min) — consulted only after the secret is found wrong; a correct secret skips it.
- `party:approved` for an internet member adds `ticket`; `seat.ts`: `POST /g/seat` → `204` with the cookie, or `404` for a used, expired, foreign (different member/socket) or malformed ticket, or a wrong `Origin`.
- `media.ts`: `serveMedia(req, res, route)` — cookie → member → room; `room.mediaId === id`, member still seated, rung allowed to this member, fingerprint current; `/g/prepared/<id>-<fp>/master.m3u8` is generated per member listing only the allowed rungs (`low` always; `original` only under the admission rule) and their audio groups; segments stream with ranges via plan 2's `servePrepared` internals; anything else 404.
- Host role: internet members are skipped by promotion and handover (`handOver` to an internet member → `invalid`); with no home member left the room keeps its reserved host role (11.6).

- [ ] **Step 1: Tests**:
  - Wrong secret refused with `expired` and counted; after 10 failures from one bucket within 10 min that bucket's next wrong attempt is refused at once, while the **right** secret from the same bucket and from another bucket still knocks (RF4); 100 total failures do not refuse a right secret; IPv6 addresses in one /64 share a bucket.
  - Ended party or "New link" → old invite `expired`; old cookies 404 on media after the party ended (RF2).
  - Lobby: an internet guest with the right secret gets `pending`, is not in `members` until the host approves (RF3); `allowInternet` off → `closed`.
  - Ticket: the approved guest's ticket sets the cookie once; a second `POST /g/seat` with it → 404; a ticket after 31 s → 404; another socket's ticket → 404; `Origin: https://evil.example` → 404; the cookie has `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`, the `__Host-` name, and differs from the seat token.
  - Cookie of room A on room B's title → 404; after a title change the old title → 404 and the new one 200 (RF2).
  - `/g/media/<id>` JSON keys equal exactly the projection list and the body contains neither the file path nor the media folder (seeded with a recognisable path); `/g/artwork` for a title with only a remote poster URL → 404, with a local poster → 200 `image/*`; `/g/subtitle/<id>/<n>` serves the n-th listed subtitle, `<n>` out of range → 404.
  - Admission at 10 Mbps: 4th internet guest → `full`; with 3 guests and `original` at 2.5 Mbps, the master playlist lists only `low`; with 1 guest and `original` at 5 Mbps (≤ 8 Mbps) it lists `original` and `low`.
  - Internet member never becomes host (host leaves: next home member, else the role stays reserved per 11.6); `handOver` to an internet member → `invalid`.
  - `allowInternet` on → preparation plan includes `low`.
  - Bundle: `party-bundle.test.mjs` passes with the rebuilt `vendor/party.js`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(gate): invites, knocks, guest cookie, internet members`.

### Task 4: Standalone gate pages

**Files:** Create `gate/join.html`, `gate/watch.html`, `gate/gate.css` (hand-written, no Tailwind runtime), `gate/join.js`, `gate/watch.js` (plain ES2019 scripts on `window.VidlockParty`); Test `tests/party/gatePages.test.ts` (ES2019 parse with acorn, no remote URLs), rig `tests/party/rig/gate.test.mjs` (written now, run in Task 7)

**Interfaces:**
- Both pages load `/g/static/party.js`, (watch only) `/g/static/hls.min.js`, `/g/static/gate.css`, their own script; nothing else; they talk only to `/socket.io/` and `/g/*` on their own origin.
- `join.js`: reads `<code>` from the path and the secret from `location.hash`, then `history.replaceState(null, '', location.pathname)` so the fragment leaves the address bar; `party:info { code, secret }` shows the host name and title; asks the name (stored `vidlock_party_name` in `sessionStorage`); `party:join` → "Waiting for the host to let you in"; on `party:approved` posts the ticket to `/g/seat` and goes to `/watch/<code>`; refusals use `reasonOf` texts plus `expired`/`closed`/`full` gate texts. Session `storage` is `sessionStorage`.
- `watch.js`: resumes the seat; `attachPlayer` with `src: { kind: 'hls', url: '/g/prepared/<id>-<fp>/master.m3u8' }`, `Hls: window.Hls`, own audio choice from `/g/media` `audio`, subtitles as `<track>` from `/g/subtitle/<id>/<n>` (converted to WebVTT by the route); title, sync state, members with dots, chat (send and read), "Leave"; no transport control (guests), no voice UI; title changes reload in place. All stranger strings via `textContent`.

- [ ] **Step 1: Tests**: unit — the four gate scripts parse as ES2019; no `http://`/`https://` URL appears in the pages or scripts; no `innerHTML` assignment with a variable in them (grep). Rig test (written): a guest joins through a local gate behind a self-signed HTTPS proxy in the rig (test-only `gate_public_address=https://127.0.0.1:<port>`, Chrome launched with `--ignore-certificate-errors`), is approved by a home host, plays prepared `low`, stays within 0.5 s for 60 s; every request the guest's browser makes (CDP `Network.requestWillBeSent`) matches `allow()`; a member named `<img src=x onerror="window.__xss=1">` shows as text on the guest page and on the home page, `window.__xss` undefined on both.
- [ ] **Step 2-4:** implement → unit PASS. **Commit** `feat(gate): standalone join and watch pages for internet guests`.

### Task 5: Screens for links and internet guests (home side)

**Files:** Modify `components/WatchParty/*` (lobby and side panel), `hooks/useVoiceChat.ts` (hidden for internet members, defensive only), `app/(main)/settings/page.tsx` ("Internet access" section with the Task 1 settings and a link to the guide), `application/new-webos-build/party.js` (Internet link text when present; Same Wi-Fi QR already from plan 3); Test `tests/party/links.test.ts`

**Interfaces:** `partyLinks(o: { lanOrigin: string | null; publicAddress: string | null; allowInternet: boolean; code: string; secret: string | null }): { sameWifi: string | null; internet: string | null }` (`internet` = `${publicAddress}/join/${code}#${secret}`, only when the gate is enabled, `allowInternet` and a secret exist; never `localhost`/`127.0.0.1`); lobby/side panel: two labelled links with copy buttons, QR (`qrcode` package, as `QRModal.tsx`) for "Same Wi-Fi" only, "New link", the "Allow internet guests" switch (host), members marked as internet.

- [ ] **Step 1: Tests**: `partyLinks` table (gate off → `internet` null; `allowInternet` off → null; secret present → link with `#secret`; LAN origin null → `sameWifi` null; never contains `localhost`); a member name with markup renders as text in `MembersList` (render to string, assert escaped).
- [ ] **Step 2-4:** FAIL → implement → PASS; `npm run build:css` in `new-webos-tools` if TV classes were added. **Commit** `feat(gate): invite links on the party screens`.

### Task 6: The tunnel / reverse proxy guide

**Files:** Create `docs/internet-access.md`; Modify the settings link from Task 5 to point to it

- [ ] **Step 1:** Write: what the gate exposes and what it never does; settings (`gate_public_address` https only, `gate_bind`, `gate_proxy_address`, `gate_client_header` with which header each common setup sends: cloudflared → `CF-Connecting-IP`, nginx/Caddy → `X-Forwarded-For`); one example each for cloudflared (pointing at `http://127.0.0.1:2887`) and Caddy; never point the public address at 2886 (spec 4); a port-forward without HTTPS is not supported; Cloudflare's terms on video must be checked by the owner. **Commit** `docs(gate): internet access guide`.

### Task 7: Exe joins another host

**Files:** Modify `electron/main.ts`, `electron/preload.ts`, the "Join party" UI (`components/WatchParty/WatchPartyModal.tsx`); Create `electron/joinRules.ts`; Test `tests/party/electronJoin.test.ts` (pure rules), manual steps listed for plan 5

**Interfaces:**
- `parseJoinTarget(input: string): { origin: string; code: string; secret?: string } | null` (accepts `http(s)://host[:port]/join/CODE[#secret]` or `host[:port]` + code; IPv6 in brackets; only `http:`/`https:`).
- `exposeFor(origin: string, localOrigin: string): boolean` — the preload calls `contextBridge.exposeInMainWorld('electronAPI', …)` only when `location.origin === localOrigin`.
- `navigationFor(url: string, local: string, remote: string | null): 'allow' | 'external' | 'deny'` — local or joined origin → allow; other `http:`/`https:` → external (`shell.openExternal`); every other scheme → deny.
- `permissionFor(origin: string, permission: string, local: string): boolean` — only the local origin, only `media` (microphone) and `fullscreen`; everything else and every remote origin → false. Wired to `session.setPermissionRequestHandler` and `setPermissionCheckHandler`.
- Main window `webPreferences`: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`. `navigationFor` is applied on `will-navigate`, `will-redirect`, `will-frame-navigate` and in `setWindowOpenHandler`; the existing hidden-window workaround for ad popups applies only while the top-level origin is local; while it is remote every `window.open` goes through `navigationFor` and returns `deny`.
- "Back to my library" bar: a local `WebContentsView` (not the deprecated `BrowserView`) above the page, loaded from a local file, no preload of its own beyond one IPC `back-to-library`.

- [ ] **Step 1: Tests**: `parseJoinTarget` table (links, bare addresses, IPv6, missing code, `javascript:`, `file:`, `ms-msdt:` refused); `exposeFor` (local → true, remote → false, `null` → false); `navigationFor` (local/remote → allow, third `https:` → external, `ms-msdt:`, `search-ms:`, `file:`, `javascript:` → deny); `permissionFor` (remote `media` → false, local `media` → true, local `geolocation`/`notifications` → false).
- [ ] **Step 2-4:** FAIL → implement → PASS; `tsc -p tsconfig.electron.json` clean. **Commit** `feat(exe): join a party on another host`.

### Task 8: Test everything (owner: test at the end)

- [ ] **Step 1:** `npm run test:party`; both `tsc`; rig incl. `gate.test.mjs`; a gate scan: every path under `app/` and `public/` and every file under `.rig/app/.next/static` requested through the gate, plus the RF1 tricks → only the allowlist answers, all others 404 with empty bodies; Socket.IO fuzz on the gate (random event names and payloads, polling and websocket) → nothing outside the guest list acts (room snapshots and voice state unchanged); TV tests still pass (CORS `null`/`file://`, rebuilt bundle).
- [ ] **Step 2:** Each failure: cause first, fixed with a test; security findings block the merge. **Commit** `test(gate): plan 4 measured`. Real internet test with a friend and the packaged exe on Windows is plan 5 with the owner. Nothing is exposed to the internet by the owner before this plan is reviewed (spec 7).

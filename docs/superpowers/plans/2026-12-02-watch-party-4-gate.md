# Watch party 4: internet gate, invites, exe joining — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A friend over the internet can join a party through an invite link, seeing only that party, while nothing else of the server (library, files, settings, API keys) is reachable from the internet; and the exe can join another host's party.

**Architecture:** A second HTTP listener (the gate, default port 2887, off by default, loopback unless changed) answers an allowlist only: the join and watch pages and their assets, party socket events limited to a guest's needs, and party-scoped media routes for the room's current title. Being on the gate makes a member an internet member (low rung, no voice, never host). Port 2886 is unchanged except for narrowed CORS. Invites carry a 128-bit secret; approved guests get an HttpOnly cookie that media routes check against the room.

**Tech Stack:** Node `http` in `server.ts`, Socket.IO 4 (second `Server` on the gate's HTTP server sharing `attachParty`'s rooms), Next.js 16 request handler for the two pages (read `node_modules/next/dist/docs/` before touching routing), Electron main/preload for exe joining, node:test + rig.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md` sections 2 (non-goals, anti-goals), 6.8, 6.9 (exe joining, two links), 8 (gate tests), 11. Plans 1-3 built (prepared streams with `low` rung parameter, `Report.plays`, TV app).

## Global Constraints

- Gate: separate listener, default port 2887, **off by default**, binds `127.0.0.1` unless changed; refuses to enable without an `https://` public address setting.
- Allowlist only: `/join/<code>`, `/watch/<code>`, their Next static assets (`/_next/static/...`, fonts, icons they use), party socket events, and media routes scoped to the room's current title: details, artwork, subtitles by media and track number (never a file path), prepared segments. Everything else 404 (not 403, no detail).
- Invite: `https://<public address>/join/<code>#<secret>`, secret 128-bit (`crypto.randomBytes(16)`, base64url), one per party, ends with the party or "New link". Failed attempts limited per address and in total.
- Client address: from the connection, or from one configured header only when the connection comes from loopback or the one configured proxy address.
- The host approves every internet guest (knock), also before start. Internet guests never become host; voice is hidden for them and the gate refuses `voice-*`, `webrtc-*` and `/api/turn-config`.
- After approval the member token is an HttpOnly, `Secure`, `SameSite=Lax`, path `/` cookie on the gate; media routes check it belongs to a room showing that title.
- Gate socket events: only `party:join`, `party:resume`, `party:leave`, `party:report`, `party:chat`, `party:knock-cancel` (and the clock ping). `party:create`, `party:list`, `party:info` of other rooms, commands and host actions are refused.
- Socket CORS on 2886: home origins (the server's own origins incl. LAN addresses), `null` (TV `file://`), and the public address; no `*`.
- Internet guests always play prepared; the `low` rung is prepared when the host allows internet guests. Admission: `floor(0.8 × upload / 2.2)` guests (upload setting in Mbps, default 10 → 3); they get `original` only if there is room for everyone at that rate.
- Party screen shows two labelled links: "Same Wi-Fi" (LAN) and "Internet" (public); only the first becomes a QR code by default.
- Exe "Join party" accepts a link or address + code; opens that host's pages in the same window with a visible "Back to my library"; remote pages get no preload bridge and no Node access.
- Docs: a short guide for a tunnel or reverse proxy with HTTPS (Cloudflare's terms on video must be checked by the owner).
- Owner's order: code first, test at the end (Task 6). Tests never use port 2886, `data/`, or the repo `.next`; headless only.

## Review Focus

1. Path tricks on the gate: `/join/../api/config`, `%2e%2e`, double slashes, `/_next/static/../../`, overlong URLs, `/api/static/posters/<id>` of another title: all 404, and no request reaches Next's handler for anything outside the allowlist.
2. An invite used after the party ended or after "New link": refused with "This invite has expired", and the old cookie no longer opens media.
3. A guest's cookie from room A used to fetch room B's title segments, or after the host changed the title: 404.
4. Socket.IO polling and websocket upgrade on the gate both pass through the same event allowlist (a client forcing `transports: ['polling']` cannot call `party:create`).
5. The exe's window navigated to a remote host: `window.vidlock` (preload API) is undefined there, and navigation to a third origin opens in the system browser.

---

### Task 1: Settings and CORS on the home port

**Files:** Modify `server.ts`, `app/(main)/api/config/route.ts`, the settings page component; Create `lib/gate/settings.ts`; Test `tests/party/gateSettings.test.ts`

**Interfaces:** `gateSettings(): { enabled: boolean; port: number; bind: string; publicAddress: string | null; proxyAddress: string | null; clientHeader: string | null; uploadMbps: number }` from config keys `gate_enabled` (false), `gate_port` (2887), `gate_bind` ('127.0.0.1'), `gate_public_address`, `gate_proxy_address`, `gate_client_header`, `gate_upload_mbps` (10). `homeOrigins(port): string[]` (localhost, 127.0.0.1, every LAN address from `os.networkInterfaces()` filtered like `pickLanAddress`, with the port).

- [ ] **Step 1: Tests**: defaults; enabling without an `https://` public address is refused by `POST /api/config` with a message; Socket.IO on 2886 accepts origins from `homeOrigins`, `null` and the public address, refuses `https://evil.example` (handshake 403); the TV CORS bridge still answers `null`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(gate): settings, and no more CORS * on the home port`.

### Task 2: The gate listener and its allowlist

**Files:** Create `lib/gate/{gate,allow,limits}.ts`; Modify `server.ts`; Test `tests/party/gate.test.ts`

**Interfaces:** `startGate(o: { settings; next: RequestHandler; party: PartyServerHandle; prepared: (req, res) => boolean }): { close(): Promise<void> }`; `allow(method: string, rawUrl: string): { kind: 'page' | 'asset' | 'media' | 'socket'; code?: string; mediaId?: number; rest?: string } | null` decided on the raw, undecoded path after rejecting any `%2e`, `%2f`, `%5c`, `\`, `//`, `..` segment and URLs over 2 kB. Media routes on the gate are its own (`/g/media/<id>`, `/g/artwork/<id>/<kind>`, `/g/subtitle/<id>/<track>`, `/g/prepared/<id>-<fp>/...`) implemented in `lib/gate/` over the same data, not Next's `/api/*`.

- [ ] **Step 1: Tests**: a table of 40+ paths (allowed pages/assets/socket; everything in `app/(main)/api/*` listed from the filesystem at test time → 404; RF1 tricks → 404; `HEAD`/`OPTIONS` handled); requests outside the allowlist never reach the injected `next` handler (spy); the gate listens only when enabled and on `bind`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(gate): a second listener that answers an allowlist`.

### Task 3: Invites, cookies, guest socket rules

**Files:** Modify `lib/party/{server,room,protocol}.ts`; Create `lib/gate/invite.ts`; Test `tests/party/invite.test.ts`, additions to `tests/party/server.test.ts`

**Interfaces:** Room gains `invite: { secret: string; createdAt: number } | null`, `allowInternet: boolean`; host commands `party:invite-new` and `party:allow-internet {on}`; gate join payload `{ code, secret, name }`; member gains `internet: boolean`; `limits.ts`: per address 10 failed invite attempts per 10 min, 100 in total per 10 min. Cookie `vidlock_gate=<token>` set by a gate HTTP endpoint `POST /g/seat` after the socket join is approved (socket acks a one-time ticket; the page exchanges it), checked by every `/g/*` media route: token → seat → room → `room.mediaId === id` and rung/fingerprint current.

- [ ] **Step 1: Tests**: wrong secret refused and counted; 11th failure from one address within 10 min refused even with the right secret; ended party or "New link" → old invite refused with `expired` and old cookies 404 on media (RF2); cookie of room A on room B's title → 404; after a title change the old title → 404 (RF3); internet member never chosen as host (host leaves: next home member, else the room keeps its reserved role per 11.6); gate socket refuses `party:create`, `party:list`, commands and `voice-*`/`webrtc-*` over polling and websocket (RF4); admission refuses the 4th internet guest at 10 Mbps with "This watch party is full for internet guests"; `allowInternet` on → preparation plan includes `low`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(gate): invites, guest cookie, internet members`.

### Task 4: Screens for links and internet guests

**Files:** Modify `components/WatchParty/*` (lobby and side panel), `app/(main)/watch/[roomCode]/page.tsx`, `app/(main)/join/[roomCode]/page.tsx`, `hooks/useVoiceChat.ts` (hidden for internet members); Test rig `tests/party/rig/gate.test.mjs` (written, run in Task 6)

- [ ] **Step 1:** Two labelled links ("Same Wi-Fi", "Internet" when the gate is enabled and the host allowed internet guests), copy buttons, QR for the first (a small QR encoder in `lib/qr.ts`, no network), "New link"; the join page reads `#secret` and sends it (never to the server in a URL); internet guests see no voice controls and "Waiting for the host to let you in"; settings page section "Internet access" with the Task 1 settings and the guide link.
- [ ] **Step 2:** Unit tests for `lib/qr.ts` (decodes with a reference decoder vector) and link building; rig test written: a guest joining through a local gate (HTTPS faked by a test-only `gate_public_address=https://127.0.0.1:<port>` and a self-signed proxy in the rig) gets approved, plays prepared `low`, and stays within 0.5 s.
- [ ] **Step 3-4:** implement → unit PASS. **Commit** `feat(gate): invite links and internet guests on screen`.

### Task 5: Exe joins another host

**Files:** Modify `electron/main.ts`, `electron/preload.ts`, the "Join party" UI (`components/WatchParty/WatchPartyModal.tsx`); Test `tests/party/electronJoin.test.ts` (pure URL rules), manual steps listed for plan 5

**Interfaces:** `parseJoinTarget(input: string): { origin: string; code: string; secret?: string } | null` (accepts `http(s)://host[:port]/join/CODE[#secret]` or `host[:port]` + code); main process opens remote targets in the same window; `webContents` `will-navigate`/`setWindowOpenHandler` allow only the local server origin and the joined host's origin, anything else → `shell.openExternal`; the preload exposes its API only when `location.origin` is the local server; a "Back to my library" bar is injected by the main process (`insertCSS` + a local overlay `BrowserView`), not by the remote page.

- [ ] **Step 1: Tests**: `parseJoinTarget` table (links, bare addresses, IPv6, missing code, javascript: and file: refused); preload origin check as a pure function `exposeFor(origin, localOrigin)`; navigation policy as a pure function `navigationFor(url, local, remote)`.
- [ ] **Step 2-4:** FAIL → implement → PASS; `tsc -p tsconfig.electron.json` clean. **Commit** `feat(exe): join a party on another host`.

### Task 6: Test everything (owner: test at the end)

- [ ] **Step 1:** `npm run test:party`; both `tsc`; rig incl. `gate.test.mjs`; a gate scan: every path under `app/` and `public/` requested through the gate, plus RF1 tricks → only the allowlist answers; Socket.IO fuzz on the gate (random event names and payloads, polling and websocket) → nothing outside the guest list acts; TV tests still pass (CORS `null`).
- [ ] **Step 2:** Each failure: cause first, fixed with a test; security findings block the merge. **Commit** `test(gate): plan 4 measured`. Real internet test with a friend and the packaged exe on Windows is plan 5 with the owner. Nothing is exposed to the internet by the owner before this plan is reviewed (spec 7).

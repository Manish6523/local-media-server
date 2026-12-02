# Watch party 3: the TV app — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The webOS app (`application/new-webos-build`) can host, join and follow a watch party with the same sync core as the PC, within the TV targets (drift 0.3 s for 95%, pause 0.5 s, resume after a seek 3 s).

**Architecture:** The TV runs the very same `PartySession`, `SyncController`, `VideoAdapter` and clock as the PC, bundled with the Socket.IO client into one ES2019 file (`vendor/party.js`) by a build script in `new-webos-tools`, committed like `vendor/tailwind.css`. hls.js is not bundled: the page loads `vendor/hls.min.js` and `tv.ts` passes `window.Hls` to the adapter as its `Hls` constructor option (plan 2's injection). The TV is paired once with its server (Task 5): the token goes on every request (`X-Vidlock-TV`) and in the socket's `auth`, because plan 4 accepts the TV's `null`/`file://` origin only with it. A small glue script (`party-tv.js`) keeps the seat across the app's page changes; a new `party.html` page holds join/host/lobby; `player.js` gets a party mode beside its solo mode. The same bundle is reused by plan 4's standalone gate pages.

**Tech Stack:** Plain ES2019 scripts (webOS 5 floor, Chromium 68), esbuild (root devDependency, exact version), socket.io-client 4, hls.js (root `hls.js` dist copied to `vendor/hls.min.js`), node:test; party tests use `tests/party/rig/server.mjs` (`startRigServer`, a build in `.rig/app`) and `tests/party/rig/proxy.mjs`, with TV pages opened from `file://` through `application/tests/new-webos/harness.mjs` `launch`.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md` sections 4 (TV), 6.3 (TV correction), 6.8 (QR of the Same Wi-Fi link), 6.9 (TV screen), 6.11, 11. Plans 1-2 built: `lib/party/*`, prepared streams (`/prepared/...`, `Report.plays/audio`, `PROTOCOL` 3, `VideoAdapterOptions.Hls`).

## Global Constraints

- TVs never use `playbackRate` (`canChangeRate: false`): ahead → hold (pause for the difference), behind → jump; TV drift jumps never wait ahead (ruling R5); dead band 0.15 s; corrections 5 s apart (already in `lib/party/drift.ts`).
- App code parses as ES2019 (`package.test.mjs` uses acorn `ecmaVersion: 2019`) **and** uses no runtime API newer than Chrome 68 (no `globalThis`, `Object.hasOwn`, `.at(`, `flatMap`, `structuredClone`, `queueMicrotask`); nothing loaded from the internet; CSS compiled ahead (`npm run build:css` after new classes).
- The TV can host and join, approve knocks, shows chat as short toasts; no chat typing, no voice.
- Every string that comes from another person (member names, chat, knock names, host name) is put on screen with `textContent` or `UI.escape` from `shared.js`, never raw into `innerHTML`.
- As a guest, transport keys show "The host controls playback". Back in the player asks before leaving the party.
- Party lives in `player.html` and one new page (`party.html`); member token and room survive page changes (localStorage via the session's `storage`).
- "Watch Party" in the sidebar and on the detail page; layout per spec 6.9 (join with code, host this title, room code, preparation %, members with dots, Start, Leave) plus the "Same Wi-Fi" link and its QR code (spec 6.8).
- The server address is the app's `API.serverUrl`; Socket.IO connects there. Any website can send `Origin: null` (a sandboxed iframe), so the server accepts `Origin: null` and `Origin: file://` only with a valid pairing token (enforced by plan 4 Task 1; built here in Task 5): header `X-Vidlock-TV: <token>` on every `fetch`/XHR (it forces a CORS preflight, which a page without the token cannot pass usefully), `?tv=<token>` on the one `EventSource` (`/api/scan`), and `auth: { protocol, tv: <token> }` on the socket. `<img>` and `<video src>` loads send no `Origin` and need no token.
- Pairing: a 6-character code from the room alphabet shown on the PC settings page, valid 5 min, entered once on the TV; the token (32 bytes base64url) is stored in TV `localStorage` `vidlock_tv_token`. Until a token is stored, or when any answer is 403 `{"error":"pair"}`, the TV app shows the "Pair with your server" screen (`settings.html#pair`).
- TV plays prepared streams through hls.js (MSE) whenever `chooseStream` says prepared; Matroska in a party is always prepared (ruling 7.4).
- Delay setting on the TV: -500..500 ms, step 50, key `vidlock_party_delay` (same as PC), in Settings **and** in the player menu (spec 6.3).
- Old protocol: a TV whose bundled `PROTOCOL` differs from the server's shows "Update the TV app" once and works solo (spec 6.11).
- Bundle freshness: any later task that changes code bundled into `vendor/party.js` rebuilds it (`npm run build:party`) in the same commit; the stale-bundle test enforces it. `PROTOCOL` is bumped only for wire-incompatible changes; additive fields keep it.
- Carries: a TV whose play latency exceeds the lead lands ~0.1 s behind: the learned start cost is used for scheduled plays (already in the controller) — verify on the TV sim; a failed CORS preflight on the adapter's Range probe counts as "can't tell", retried at most 3 times, then `cannotPlay` with the TV's message (not an endless retry).
- Owner's order: code first, test at the end (Task 6). Tests never use port 2886, `data/`, or the repo `.next` (the rig builds in `.rig/app`); headless only.

## Review Focus

1. The TV app is opened from disk after the server was restarted (rooms ended): the stored seat is dropped quietly, "This watch party has ended" shows once, and the app works solo.
2. The remote's Back and Stop keys and a Magic Remote click on the video in every party state (lobby, playing as guest, playing as host, knock dialog open): asks once, never leaves the party by accident, never traps the user; with the knock dialog open in the player, Left/Right move focus between Approve/Decline and never seek the party.
3. The TV loses Wi-Fi for 20 s while playing as a guest: it keeps playing by its clock, reconnects, keeps its seat and is in sync within 8 s.
4. The host on the PC changes the title while the TV is in the player: the TV loads the new file without leaving the party page flow, and is silent within 0.3 s of the switch.
5. The bundle on a Chromium 68 engine: nothing newer than Chrome 68 is called at runtime (`globalThis` was in the first draft through `videoAdapter.ts`), and a member named `<img src=x onerror=alert(1)>` shows as text everywhere on the TV.

Tests owned by tasks (not RF lines): webOS background throttling then return re-syncs the clock before the first correction (Task 4); old-protocol message (Task 2).

---

### Task 1: The TV bundle

**Files:** Create `lib/party/tv.ts` (entry), `lib/party/reasons.ts`, `application/new-webos-tools/build-party.mjs`, `application/new-webos-build/vendor/party.js` (generated, committed); Modify root `package.json` (`esbuild` exact version as devDependency, matching the lockfile's current 0.27.7), `hooks/useWatchParty.ts` (imports `reasonOf` from `lib/party/reasons.ts`, keeps exporting it), `application/new-webos-tools/package.json` (`build:party`, `copy:hls`), `application/new-webos-build/vendor/hls.min.js` (replaced by the root `node_modules/hls.js/dist/hls.min.js`, 1.6.16); Test `application/tests/new-webos/package.test.mjs`, `application/tests/new-webos/party-bundle.test.mjs`

**Interfaces:**
- `lib/party/reasons.ts`: `reasonOf(error: string | undefined, client?: 'web' | 'tv'): string` — the current `REASONS` table moved from `hooks/useWatchParty.ts`; `client: 'tv'` changes `update` to "Update the TV app" and `replaced` to "This watch party is open on another screen."; no React, no DOM.
- Produces `window.VidlockParty = { PROTOCOL, createSession(o: { url: string; storage: Storage; tvToken?: string | null }): PartySession, attachPlayer(o: { session: PartySession; video: HTMLVideoElement; mediaId: number; src: { kind: 'direct' | 'hls'; url: string }; audio: number; delayMs: () => number; tvToken?: string | null }): { controller: SyncController; adapter: VideoAdapter; stop(): void }, chooseStream, reasonOf(error) /* client 'tv' */, qr(text: string): string /* SVG markup from the `qrcode` package */ }`.
- `createSession` passes explicitly: `io` (socket.io-client `connect(url, { transports: ['websocket', 'polling'], auth: { protocol: PROTOCOL, tv: tvToken } /* `tv` omitted when no token (the gate pages) */, reconnectionDelay: 300, reconnectionDelayMax: 3000, timeout: 5000 })`), `storage`, `mono: () => performance.now()`, `wall: () => Date.now()`, `later` via `window.setTimeout`, `onWake` on `visibilitychange` and `online`, and starts `setInterval(tick, 250)`.
- `attachPlayer` passes `canChangeRate: false`, `fetch`: `window.fetch` with `X-Vidlock-TV` added to the headers when `tvToken` is given, `Hls`: `window.Hls`, and when `tvToken` is given a subclass of it whose config gets an `xhrSetup` setting `X-Vidlock-TV` (plan 2's option; `undefined` → native HLS only).
- `build-party.mjs`: esbuild resolved from the repository root (`createRequire(<root>/package.json)`), `absWorkingDir: <root>`; `bundle`, `format: 'iife'`, `target: ['chrome68', 'es2019']`, `minify`, `legalComments: 'inline'`, `define: { globalThis: 'window' }`, `metafile: true`, entry `lib/party/tv.ts`, no externals (hls.js is never imported by the entry's graph; the build fails if `hls.js` appears in `metafile.inputs`). Banner `/* vidlock-party sources:<sha256> */` where the hash covers every path and content in `metafile.inputs` (node_modules included), sorted.
- `copy:hls`: copies `node_modules/hls.js/dist/hls.min.js` to `vendor/hls.min.js`.

Measured during review: session + controller + videoAdapter + clock + timeline + protocol + socket.io-client = 87.8 kB minified (26.7 kB gzip), parses as ES2019; importing `reasonOf` from the React hook would add React's development build (96.7 kB) — hence `reasons.ts`.

- [ ] **Step 1: Tests**:
  - `package.test.mjs` ES2019 test also parses `vendor/party.js`.
  - `party-bundle.test.mjs`: size < 120 000 bytes; `build-party.mjs` run twice into a temp dir gives byte-identical files; the banner hash equals a hash recomputed from a fresh metafile build (stale bundle fails with "run npm run build:party"); the bundle text contains none of `globalThis`, `Object.hasOwn(`, `.at(`, `.flatMap(`, `structuredClone`, `queueMicrotask`, `__require(` (regex list in the test); loaded in a blank `file://` page in headless Chrome it exposes `VidlockParty.PROTOCOL === PROTOCOL` of `lib/party/protocol.ts` (read via tsx) and `reasonOf('update') === 'Update the TV app'`; `qr('http://10.0.0.2:2886/join/ABCDEF')` returns markup starting with `<svg`; a session made with `tvToken: 'T'` against a test Socket.IO server arrives with `handshake.auth.tv === 'T'`, and without it has no `tv` key; `attachPlayer` with `tvToken: 'T'` sends `X-Vidlock-TV: T` on the adapter's probe and on hls.js playlist and segment requests (recorded by a test HTTP server); `vendor/hls.min.js` equals `node_modules/hls.js/dist/hls.min.js` byte for byte.
  - `tests/party/reasons.test.ts`: every key of the old table gives the same web text; `tv` variant for `update`/`replaced`; unknown → "That did not work. Please try again.".
- [ ] **Step 2: Run** `cd application/new-webos-tools && npm test` — FAIL. **Step 3: Implement**, run `npm run copy:hls && npm run build:party`. **Step 4: Run** — PASS; also the existing `player.test.mjs` and `real-server.test.mjs` with the new `hls.min.js` (solo HLS unchanged). **Commit** `feat(tv): the party core bundled for the TV`.

### Task 2: The seat across pages, toasts, dialogs, sidebar

**Files:** Create `application/new-webos-build/party-tv.js`; Modify `nav.js` (modal scope), every page's script list (`index, movies, series, favorites, search, settings, detail, player`.html) to `api.js` → `vendor/party.js` → `party-tv.js` → `shared.js` → `sidebar.js` → `nav.js` → …, `sidebar.js` (entry "Watch Party" → `party.html`, status dot when seated), `settings.js` (delay setting); Test `application/tests/new-webos/party-pages.test.mjs`, `application/tests/new-webos/nav-trap.test.mjs`

**Interfaces:**
- `nav.js`: `scan()` uses as scope root the last element matching `[data-nav-trap]:not(.hidden)` if any (before the existing `#player-track-menu` rule); `handleBack()` with a trap open calls the trap's `data-nav-back` handler (`window.navTrapBack(el)`) and goes no further; `SpatialNav.trapOpen(): boolean`.
- `PartyTV = { session(): PartySession /* one per page, created only when a seat is stored or a party action starts; resumes the stored seat */, seated(): { code: string; isHost: boolean } | null, onState(fn): () => void, toast(text: string): void, confirm(text: string, yes: string, no: string): Promise<boolean> /* a [data-nav-trap] dialog, Back = no */, leave(): Promise<void> }`.
- Chat messages from others and knock requests (host only) appear as toasts on any page; a knock is a `[data-nav-trap]` dialog with Approve/Decline (Back = dismiss, the knock stays in the lobby list), closed when `joinCancelled` arrives; ended/replaced/update notices show once with `VidlockParty.reasonOf`. All stranger strings via `textContent`.
- On `party:started` a seated TV on any page other than `player.html` goes to `player.html?id=<mediaId>&party=<code>` (like the PC's `PartyNavigation`).

- [ ] **Step 1: Tests** (rig server via `startRigServer`, a PC page in headless Chrome creating the party, TV pages from `file://`):
  - TV on `index.html` with a stored seat resumes it (same member id) after navigating to `movies.html`; no socket is opened on a page without a stored seat (count `io` connections on the server).
  - A chat from the PC shows a toast on the TV within 1 s; a chat text `<img src=x onerror="window.__xss=1">` shows literally and `window.__xss` stays undefined; same for a knock name.
  - A knock to the TV host shows the dialog; Up/Down/Left/Right keep focus inside it (nav-trap); Back closes it without declining; Approve seats the guest; the dialog closes when the guest cancels.
  - Server restarted → stored seat dropped, exactly one "This watch party has ended" toast (RF1).
  - Rig server built with `PROTOCOL` + 1 (test-only env `PARTY_PROTOCOL_OVERRIDE`) → one "Update the TV app" toast, seat dropped, pages work solo.
  - Host starts while the TV guest is on `movies.html` → TV lands on `player.html?id=…&party=…`.
  - Sidebar shows the dot while seated; delay setting persists and is clamped to -500..500 step 50 (530 stores 500, -520 stores -500, 120 stores 100, 130 stores 150).
  - `nav-trap.test.mjs` (mock harness, no party): a `[data-nav-trap]` element limits `scan()`; Back calls `navTrapBack`; with the trap hidden normal navigation returns.
- [ ] **Step 2-4:** FAIL → implement → PASS (`npm test` in new-webos-tools; `npm run build:css` if classes were added). **Commit** `feat(tv): a party seat that survives the app's pages`.

### Task 3: `party.html`: join, host, lobby

**Files:** Create `application/new-webos-build/party.html` (script order as Task 2), `party.js`; Modify `detail.js` (button "Watch Party" → `party.html?host=<id>`); Test `application/tests/new-webos/party-page.test.mjs`

**Interfaces:** Code entry is six focusable character cells cycling the room code alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` with Up/Down (and number keys 2-9), Right moves on, Enter joins; the cells' key handler is on `document` and calls `stopPropagation()` so `nav.js` does not move focus while a cell is being edited. Hosting asks the name once (stored `vidlock_party_name`, default "TV"), offers Resume/Start over for a half-watched title (spec 6.10), creates the party; lobby shows code, the "Same Wi-Fi" link (`http://<LAN address>:<port>/join/<code>`, from `/api/local-ip`) with its QR (`VidlockParty.qr`), the "Internet" link as text only when plan 4 reports one, preparation progress (`prep`), members with dots (in sync / catching up / reconnecting / preparing), Start (host only, disabled until `startUnlocked`), Leave; on start every member goes to `player.html?id=<mediaId>&party=<code>`. Back in the lobby → `PartyTV.confirm('Leave the watch party?', 'Leave', 'Stay')`.

- [ ] **Step 1: Tests**: join by code with the remote keys only (dispatch keydown) lands in the PC's lobby; host from detail creates a room visible in the PC's room list; the lobby shows a QR `<svg>` and the Same Wi-Fi link containing the code and no `localhost`/`127.0.0.1`; Start with an MKV title waits for preparation and shows the percent; Leave returns to the detail page and frees the seat; a wrong code shows "No watch party with this code"; a full room shows its text; Back in the lobby asks once, "Stay" keeps the seat, "Leave" frees it (RF2).
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(tv): watch party page`.

### Task 4: Party mode in the player

**Files:** Modify `application/new-webos-build/player.js`, `player.html` (script order as Task 2); Test `application/tests/new-webos/party-player.test.mjs`, `tests/party/rig/httpProxy.mjs` (create: an HTTP-level proxy that can rewrite response headers)

**Interfaces:** `PlayerView` decides `this.party = PartyTV.seated() && params.party === code` **at the top of the constructor, before `video.src` is set**; in party mode `attachPlayer(...)` owns the source and the solo path never runs. Switched off or rerouted in party mode, each with a test below:
1. saved-position seek and `video.play()` on load (`player.js` ~102-122): off; the first position is the timeline's.
2. `togglePlay` (OK / Play / Pause / Space / 179 / 415 / 19 and `video.onclick` from the Magic Remote): host → `session.command(play|pause)` with the button changed at once; guest → toast "The host controls playback".
3. `seekBy` / `seekTo` (Left/Right with OSD hidden, scrubber, RW 412 / FF 417): host → `session.command({ type: 'seek', to })` (scrub at most one per 250 ms, the last one always); guest → the toast.
4. Stop (413) and the back button: same as Back → `PartyTV.confirm('Leave the watch party?', 'Leave', 'Stay')`; Leave → `PartyTV.leave()` then detail; Stay → nothing.
5. `startHlsStream` / `/api/hls` (seek restarts, audio change, `forceHls`): never; the audio menu lists the prepared audio tracks (own choice, reported as `audio`, the adapter re-places on the timeline).
6. error retries that call `play()` (~1030, ~1104, ~1124): off; the adapter's retry schedule and `cannotPlay` apply.
7. up-next card, `autoNext` and `onended` → `goToEpisode`: off (spec 6.4: nobody is auto-advanced); the host gets "Next episode" as a `media` command.
8. speed menu: hidden.
9. `saveProgress` / `flushProgress`: only when host.
- The player's capture-phase key handler returns early (no `preventDefault`, no seek) while `window.nav.trapOpen()` is true, so a knock or confirm dialog gets the keys.
- A title change from the host reloads the source in place (no page change) and the old source is muted at once (RF4); OSD shows the sync state (in sync / catching up / waiting for N); the player menu has the delay setting (-500..500 step 50).
- Test helpers (named here, used below): TV sim init script `tvSim` = `Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', { set(v) { (window.__rateSets = window.__rateSets || []).push(v); }, get() { return 1; } })`; hidden emulation via CDP `Emulation.setFocusEmulationEnabled` + an init-script override of `document.visibilityState`/`hidden` toggled by the test and a dispatched `visibilitychange`, plus `Page.setWebLifecycleState { state: 'frozen' }` for the throttling part; network cut via `tests/party/rig/proxy.mjs` `set({ blackhole: true })` with `API.serverUrl` pointed at the proxy; CORS strip via `httpProxy.mjs` removing `Access-Control-Allow-Headers` from `OPTIONS` answers.

- [ ] **Step 1: Tests** (rig server, PC host in headless Chrome, TV from `file://` with `tvSim`):
  - TV guest follows play/pause/seek: pause reaches the TV within 0.5 s, after a seek playing within 3 s, drift by `currentTime` vs the timeline ≤ 0.3 s for 95% over 60 s; `window.__rateSets` only ever holds `1` (or is empty).
  - Guest: Left/Right, RW/FF, OK, Play/Pause and a click on the video each show the toast and change nothing on the server (timeline `rev` unchanged).
  - TV host: OK, Left/Right, RW/FF, Next episode move the PC.
  - Back and Stop each ask once; Stay keeps playing with the seat; a knock while the TV host is in the player opens the dialog, Left/Right move between Approve/Decline and the timeline `rev` does not change (RF2).
  - Solo paths: no request to `/api/hls/` during a party; no `watch-progress` PUT from a guest; no up-next card at the end and no page change when the title ends; the saved position of a half-watched title is not applied.
  - Network cut for 20 s on the TV → seat kept, in sync within 8 s (RF3).
  - Hidden for 30 s (frozen) then visible → a clock ping precedes the first correction, no play from a stale position.
  - Title change by the host → TV on the new file, old one silent within 0.3 s (RF4).
  - A CORS-refused probe (`httpProxy.mjs` strips `Access-Control-Allow-Headers`) ends in the TV's "can't play" text after 3 tries, not a loop.
- [ ] **Step 2-4:** FAIL → implement → PASS. Run the existing `player.test.mjs` and `real-server.test.mjs` too (solo unchanged). **Commit** `feat(tv): party mode in the player`.

### Task 5: Pairing the TV with its server

**Files:** Create `lib/tvPairing.ts`, `app/(main)/api/tv-pair/route.ts` (`POST`), `app/(main)/api/tv-pair/code/route.ts` (`POST`), `app/(main)/api/tv-pair/status/route.ts` (`GET`), `app/(main)/api/tv-pair/[id]/route.ts` (`DELETE`); Modify `proxy.ts` (`SAME_ONLY` gains `tv-pair/code` and `tv-pair/<id>`), `app/(main)/settings/page.tsx` (section "TVs"), `application/new-webos-build/api.js`, `settings.html`, `settings.js`, every page's startup in `shared.js`, `player.js` (solo hls.js `xhrSetup` and its raw `fetch` add the header), `party-tv.js` (passes `tvToken` to `createSession`/`attachPlayer`); Test `tests/party/tvPairing.test.ts`, `application/tests/new-webos/pairing.test.mjs`

**Interfaces:**
- `lib/tvPairing.ts` (state at `globalThis[Symbol.for('vidlock.tvPairing')]`, persisted in config `tv_pairings` as JSON `{ id: string; name: string; hash: string /* sha256 hex of the token */; createdAt: number; lastSeen: number }[]`, at most 10, the oldest dropped when an 11th pairs):
  - `newCode(): { code: string; expiresAt: number }` — 6 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, valid 300 000 ms; a new code replaces the previous one; 5 wrong attempts end the code.
  - `pair(code: unknown, name: unknown): { token: string; id: string } | null` — `crypto.timingSafeEqual` on the code; wrong attempts also limited to 20 per 10 min in total (beyond → null at once); success ends the code; `name` cleaned like a member name, default "TV".
  - `tvTokenValid(token: unknown): boolean` — a string of 43 base64url characters whose sha256 is listed; updates `lastSeen` at most once a minute.
  - `pairings(): { id; name; createdAt; lastSeen }[]`, `unpair(id: string): boolean`.
- Routes: `POST /api/tv-pair/code` → `{ code, expiresAt }` (same-origin only); `POST /api/tv-pair { code, name }` → `{ token, id }` or 403 `{"error":"code"}` (allowed from `Origin: null` without a token); `GET /api/tv-pair/status` with `X-Vidlock-TV` → `{ ok: true, paired: boolean }` (allowed without a token; the TV's connection test uses it instead of `/api/system-info`); `DELETE /api/tv-pair/<id>` (same-origin only).
- PC settings "TVs": "Pair a TV" shows the code large with a countdown and "On the TV: Settings → Pair with your server"; the list of paired TVs (name, paired on, last seen) with "Remove".
- TV `api.js`: `API.tvToken(): string | null` (`localStorage` `vidlock_tv_token`), `API.setTvToken(t: string | null)`; `request()` adds `X-Vidlock-TV` when a token is stored; a 403 `{"error":"pair"}` clears the token and goes to `settings.html#pair`; `API.scanUrl()` = `/api/scan?t=<now>&tv=<token>`. No `fetch(` or `XMLHttpRequest` outside `api.js` except through `API.tvHeaders()` (grep test).
- TV Settings "Pair with your server" screen (`settings.html#pair`, a `[data-nav-trap]` section): server address (the existing field), the 6 code cells of `party.html` (Up/Down cycle the alphabet, number keys 2-9), name (default "TV"), "Pair"; errors "Wrong or expired code — make a new one on the PC" and "Cannot reach the server". `shared.js` sends every page except `settings.html` to `settings.html#pair` while no token is stored.

- [ ] **Step 1: Tests**:
  - `tvPairing.test.ts`: a code pairs once (second use → null); after 300 s → null; 5 wrong attempts end the code (the right one then → null); 21 wrong attempts in 10 min across codes → the 21st and a right one within the window → null; the token is 43 base64url chars and only its hash is in `tv_pairings`; `tvTokenValid` false after `unpair`; the 11th pairing drops the oldest; `POST /api/tv-pair/code` with `Origin: null` → 403; `DELETE /api/tv-pair/<id>` with `Origin: null` and a valid token → 403.
  - `pairing.test.mjs` (rig server, TV pages from `file://`): an unpaired TV opening `index.html` lands on the pairing screen; entering the code shown by a PC page (read from the PC settings page in headless Chrome) with remote keys pairs it; then home loads; with the token every TV request to the server carries `X-Vidlock-TV` (recorded by the rig's HTTP proxy) and the scan `EventSource` carries `tv=`; settings changes, a favourite toggle, a scan, a subtitle search, a watch-progress PUT and the party socket all work; after "Remove" on the PC, the next TV request shows the pairing screen.
- [ ] **Step 2-4:** FAIL → implement → PASS; `npm run build:party` (bundle changed). **Commit** `feat(tv): pair the TV with its server`.

### Task 6: Test everything (owner: test at the end)

- [ ] **Step 1:** `cd application/new-webos-tools && npm test` (all TV tests; `real-server.test.mjs` needs a root build and is the one existing test that uses the repo `.next` — run it as before, unchanged); `npm run test:party`; the plan 1 TV 30-minute simulation; a 3-minute PC + TV-sim party measured on screen with the frame-counter clip (`tests/party/rig/measure.mjs`): median/p95/worst. Each failure: cause first, fixed in its module with a test; no widened limits without the owner.
- [ ] **Step 2:** Record the numbers in `docs/superpowers/plans/watch-party-baseline.md`. Real TV measurement (filming both screens; checking which `Origin` the TV's WebSocket sends) is plan 5 with the owner. **Commit** `test(tv): plan 3 measured`.

# Watch party 3: the TV app — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The webOS app (`application/new-webos-build`) can host, join and follow a watch party with the same sync core as the PC, within the TV targets (drift 0.3 s for 95%, pause 0.5 s, resume after a seek 3 s).

**Architecture:** The TV runs the very same `PartySession`, `SyncController`, `VideoAdapter` and clock as the PC, bundled with the Socket.IO client into one ES2019 file (`vendor/party.js`) by a build script in `new-webos-tools`, committed like `vendor/tailwind.css`. A small glue script keeps the seat across the app's page changes; a new `party.html` page holds join/host/lobby; `player.js` gets a party mode beside its solo mode.

**Tech Stack:** Plain ES2019 scripts (webOS 5 floor, Chromium 68), esbuild (root devDependency), socket.io-client 4, hls.js (already vendored), node:test + `application/tests/new-webos/harness.mjs` (headless Chrome, real `npm run start`, TV pages from `file://`).

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md` sections 4 (TV), 6.3 (TV correction), 6.9 (TV screen), 6.11, 11. Plans 1-2 built: `lib/party/*`, prepared streams (`/prepared/...`, `Report.plays/audio`, `PROTOCOL` 3).

## Global Constraints

- TVs never use `playbackRate` (`canChangeRate: false`): ahead → hold (pause for the difference), behind → jump; TV drift jumps never wait ahead (ruling R5); dead band 0.15 s.
- App code parses as ES2019 (`package.test.mjs` uses acorn `ecmaVersion: 2019`); nothing loaded from the internet; CSS compiled ahead (`npm run build:css` after new classes).
- The TV can host and join, approve knocks, shows chat as short toasts; no chat typing, no voice.
- As a guest, transport keys show "The host controls playback". Back in the player asks before leaving the party.
- Party lives in `player.html` and one new page (`party.html`); member token and room survive page changes (localStorage via the session's `storage`).
- "Watch Party" in the sidebar and on the detail page; layout per spec 6.9 (join with code, host this title, room code, preparation %, members with dots, Start, Leave).
- The server address is the app's `API.serverUrl`; Socket.IO connects there (origin `null` from `file://` must be accepted by the server — plan 4 narrows CORS but keeps `null`).
- TV plays prepared streams through hls.js (MSE) whenever `chooseStream` says prepared; Matroska in a party is always prepared (ruling 7.4).
- Delay setting on the TV: -500..500 ms, step 50, key `vidlock_party_delay` (same as PC), in Settings.
- Carries: a TV whose play latency exceeds the lead lands ~0.1 s behind: the learned start cost is used for scheduled plays (already in the controller) — verify on the TV sim; a failed CORS preflight on the adapter's Range probe must count as "can't tell", retried at most 3 times, then `cannotPlay` with the TV's message (not an endless retry).
- Owner's order: code first, test at the end (Task 5). Tests never use port 2886, `data/`, or the repo `.next`; headless only.

## Review Focus

1. The TV app is opened from disk after the server was restarted (rooms ended): the stored seat is dropped quietly, "This watch party has ended" shows once, and the app works solo.
2. The remote's Back key in every party state (lobby, playing as guest, playing as host, knock dialog open): asks once, never leaves the party by accident, never traps the user.
3. The TV loses Wi-Fi for 20 s while playing as a guest: it keeps playing by its clock, reconnects, keeps its seat and is in sync within 8 s.
4. The host on the PC changes the title while the TV is in the player: the TV loads the new file without leaving the party page flow, and is silent within 0.3 s of the switch.
5. The TV's `setTimeout` throttled while the app is in the background (webOS suspends): on return it re-syncs the clock, then jumps, never plays from a stale position.

---

### Task 1: The TV bundle

**Files:** Create `lib/party/tv.ts` (entry), `application/new-webos-tools/build-party.mjs`, `application/new-webos-build/vendor/party.js` (generated, committed); Modify `application/new-webos-tools/package.json` (`build:party`), `tests/party/rig/` none; Test `application/tests/new-webos/package.test.mjs`, `application/tests/new-webos/party-bundle.test.mjs`

**Interfaces:**
- Produces `window.VidlockParty = { PROTOCOL, createSession(o: { url: string; storage: Storage }): PartySession, attachPlayer(o: { session: PartySession; video: HTMLVideoElement; mediaId: number; src: { kind: 'direct' | 'hls'; url: string }; delayMs: () => number }): { controller: SyncController; adapter: VideoAdapter; stop(): void }, chooseStream, reasonOf }` with `canChangeRate: false` set in `attachPlayer`.
- `build-party.mjs`: esbuild `bundle`, `format: 'iife'`, `target: ['chrome68', 'es2019']`, `minify`, `legalComments: 'inline'`, entry `lib/party/tv.ts`, hls.js marked external (uses the vendored `window.Hls`).

- [ ] **Step 1: Tests**: `vendor/party.js` parses with acorn ES2019 (existing test covers `.js` in the app dir root — extend it to `vendor/party.js`); bundle size < 120 kB; rebuilding gives byte-identical output (deterministic); loaded in a blank page it exposes `VidlockParty.PROTOCOL` equal to `lib/party/protocol.ts` `PROTOCOL`; a stale bundle fails a test that compares a hash of the bundled sources written into a banner comment with a hash of the current sources.
- [ ] **Step 2: Run** `cd application/new-webos-tools && npm test` — FAIL. **Step 3: Implement**, run `npm run build:party`. **Step 4: Run** — PASS. **Commit** `feat(tv): the party core bundled for the TV`.

### Task 2: The seat across pages, toasts, sidebar

**Files:** Create `application/new-webos-build/party-tv.js`; Modify every page's script list (`index, movies, series, favorites, search, settings, detail, player`.html) to load `vendor/party.js` then `party-tv.js` after `api.js`, `sidebar.js` (entry "Watch Party" → `party.html`, status dot when seated), `settings.js` (delay setting); Test `application/tests/new-webos/party-pages.test.mjs`

**Interfaces:**
- `PartyTV = { session(): PartySession /* one per page, created lazily, resumes a stored seat */, seated(): { code: string; isHost: boolean } | null, onState(fn): () => void, toast(text: string): void, leave(): Promise<void> }`.
- Chat messages from others and knock requests (host only) appear as toasts on any page; a knock toast offers Approve/Decline with focusable buttons (nav.js focus model); ended/replaced/update notices show once with the shared text from `reasonOf`.

- [ ] **Step 1: Tests** (harness, real server + a PC page creating the party): TV on `index.html` with a stored seat resumes it (same member id) after navigating to `movies.html`; a chat from the PC shows a toast on the TV within 1 s; a knock to the TV host shows Approve/Decline and Approve seats the guest; server restarted → stored seat dropped, one "This watch party has ended" toast (RF1); sidebar shows the dot while seated; delay setting persists and is clamped to -500..500 step 50.
- [ ] **Step 2-4:** FAIL → implement → PASS (`npm test` in new-webos-tools; `npm run build:css` if classes were added). **Commit** `feat(tv): a party seat that survives the app's pages`.

### Task 3: `party.html`: join, host, lobby

**Files:** Create `application/new-webos-build/party.html`, `party.js`; Modify `detail.js` (button "Watch Party" → `party.html?host=<id>`); Test `application/tests/new-webos/party-page.test.mjs`

**Interfaces:** Code entry is six focusable character cells cycling `A-Z0-9` with Up/Down (and number keys), Right moves on, Enter joins; hosting asks the name once (stored `vidlock_party_name`, default "TV"), offers Resume/Start over for a half-watched title (spec 6.10), creates the party; lobby shows code, preparation progress (`prep`), members with dots (in sync / catching up / reconnecting / preparing), Start (host only, disabled until `startUnlocked`), Leave; on start every member goes to `player.html?id=<mediaId>&party=<code>`.

- [ ] **Step 1: Tests**: join by code with the remote keys only (dispatch keydown) lands in the PC's lobby; host from detail creates a room visible in the PC's room list; Start with an MKV title waits for preparation and shows the percent; Leave returns to the detail page and frees the seat; a wrong code shows "No watch party with this code"; a full room shows its text; Back in the lobby asks "Leave the watch party?" (RF2).
- [ ] **Step 2-4:** FAIL → implement → PASS. **Commit** `feat(tv): watch party page`.

### Task 4: Party mode in the player

**Files:** Modify `application/new-webos-build/player.js`, `player.html`; Test `application/tests/new-webos/party-player.test.mjs`

**Interfaces:** `PlayerView` gains `this.party = PartyTV.seated() && params.party === code ? attachPlayer(...) : null`. In party mode: autoplay off, speed menu hidden, audio menu lists the prepared audio tracks (own choice, reported as `audio`), subtitles stay local; host keys (OK/Play/Pause/FF/RW/Left/Right/Next episode) become `session.command(...)` with intent shown at once; guest transport keys show the toast "The host controls playback"; Back asks "Leave the watch party?" (Yes → `PartyTV.leave()` then detail; No → stays); a title change from the host reloads the source in place (no page change) and the old source is muted at once (RF4); progress saving only when host (existing `flushProgress` gated); OSD shows the sync state (in sync / catching up / waiting for N).

- [ ] **Step 1: Tests** (harness: real server, PC host in headless Chrome, TV from `file://` with the TV sim flag that disables `playbackRate`): TV guest follows play/pause/seek: pause reaches the TV within 0.5 s, after a seek playing within 3 s, drift on screen ≤ 0.3 s for 95% over 60 s; guest Left/Right shows the toast and changes nothing; TV host commands move the PC; Back asks once and No keeps playing (RF2); network cut for 20 s on the TV (proxy blackhole) → seat kept, in sync within 8 s (RF3); `document.hidden` for 30 s then visible → clock re-sync before the first correction, no play from a stale position (RF5); title change by the host → TV on the new file, old one silent within 0.3 s (RF4); a CORS-refused probe (proxy strips `Access-Control-Allow-Headers`) ends in the TV's "can't play" text after 3 tries, not a loop.
- [ ] **Step 2-4:** FAIL → implement → PASS. Run the existing `player.test.mjs` and `real-server.test.mjs` too (solo unchanged). **Commit** `feat(tv): party mode in the player`.

### Task 5: Test everything (owner: test at the end)

- [ ] **Step 1:** `cd application/new-webos-tools && npm test` (all TV tests incl. `real-server.test.mjs` with `npm run start` and `file://` pages); `npm run test:party`; the plan 1 TV 30-minute simulation; a 3-minute PC + TV-sim party measured on screen with the frame-counter clip: median/p95/worst. Each failure: cause first, fixed in its module with a test; no widened limits without the owner.
- [ ] **Step 2:** Record the numbers in `docs/superpowers/plans/watch-party-baseline.md`. Real TV measurement (filming both screens) is plan 5 with the owner. **Commit** `test(tv): plan 3 measured`.

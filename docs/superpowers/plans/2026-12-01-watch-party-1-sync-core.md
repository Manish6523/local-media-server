# Watch Party 1: Sync Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A home-network watch party on PC, exe and browser in which everyone, host included, follows one server timeline and survives drops, refreshes and buffering.

**Architecture:** Pure, time-injected modules in `lib/party/` (timeline, clock, room, controller) hold every decision and are tested without video or sockets. A thin Socket.IO server layer and a thin browser session connect them. A player adapter is the only code that touches the `<video>` element during a party.

**Tech Stack:** TypeScript, Socket.IO 4.8, Next.js 16.2 (custom `server.ts`), React 19, hls.js 1.6, `node:test` through `tsx`, headless Chrome over DevTools, ffmpeg.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md`. This plan covers spec steps 1-3: sections 6.1-6.5, 6.10, 6.11, and the PC part of 6.9. Later plans, written when the one before passes its gate: **2** preparation and server speed (6.6, 6.7), **3** TV (6.9), **4** internet gate, invites, exe joining (6.8), **5** real devices. The owner's condition on approval: **it should be reliable**. Task 11 is therefore a gate, not a formality.

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before changing Next.js code (AGENTS.md).
- **Compiled files shadow sources.** Next resolves `./x.js` before `./x.ts`; `tsx` does the opposite. `lib/party/**/*.js` is gitignored and must never exist during `next build` or `next dev`. Do not edit any `lib/*.ts` that has a tracked `lib/*.js` twin without regenerating that twin.
- `lib/party/*.ts` may import only from `lib/party/` and type-only from packages, except `server.ts` (socket.io types) and `session.ts` (socket.io-client). Plan 3 bundles these for ES2019. Relative imports carry no extension.
- All `lib/party` logic takes time as a parameter or an injected `now()`; no direct `Date.now()` outside `server.ts`/`session.ts` wiring.
- Positions are seconds of **movie time**; times are milliseconds. `0` is a valid position.
- Spec numbers: lead 150-1000 ms; timeline broadcast every 2 s; clock: 8 pings, then every 10 s, best of last 16; controller tick 250 ms; reports every 1 s; gather limit 5 s; ready = 2 s buffered; stall threshold 1 s; catching up 60 s; 3 times in 5 min; seat held 30 s; host reclaim 10 min; client coasts 10 s when disconnected; scrub send limit 250 ms.
- Targets on PC: drift within 0.1 s for 95% of samples, pause reaches everyone in 0.3 s, resume after seek in 2 s.
- Never touch the developer's server on port 2886 or `data/`. Rig servers use their own port, `VIDLOCK_DATA_PATH` and `TMPDIR` (startup deletes `os.tmpdir()/vidlock-cache`).
- Every browser the tests start must be gone when the test process ends, including on SIGTERM and timeout.
- Both `npx tsc --noEmit -p tsconfig.json` and `npx tsc --noEmit -p tsconfig.electron.json` are clean today and stay clean.
- Nothing is pushed.

## Review Focus

1. **A laptop sleeps and wakes mid-party**: it must re-sync its clock and jump, not play from a stale offset. (Tasks 3, 8)
2. **A duplicated tab** copies `sessionStorage`, so two tabs hold one token: the newest keeps the seat and the old one stops, with no reconnect ping-pong. (Tasks 6, 8)
3. **The server restarts mid-party**: clients say the party ended, pause and stop retrying the seat. (Task 8)
4. **The end of the movie**: the timeline stops at the duration; seeking past it clamps; Play at the end restarts from 0. (Task 2)
5. **Pause or a new seek pressed while waiting for members**: it wins at once; the old wait can never resume playback. (Task 5)

## File Structure

| File | Responsibility |
|---|---|
| `lib/party/protocol.ts` | Message and state types, `PROTOCOL`, all numeric constants |
| `lib/party/timeline.ts` | Timeline arithmetic, command application, `TimelineBuffer` |
| `lib/party/clock.ts` | Server clock estimate |
| `lib/party/room.ts` | One room: members, roles, seats, gathering. No sockets |
| `lib/party/server.ts` | Socket.IO wiring, room registry, voice relay moved from `server.ts` |
| `lib/party/controller.ts` | Sync decision function and driver |
| `lib/party/session.ts` | Browser singleton: socket, clock, token, reconnection |
| `hooks/useWatchParty.ts` | React view of the session |
| `components/Player/partyAdapter.ts` | Video element to adapter |
| `tests/party/*.test.ts` | Unit and socket tests |
| `tests/party/rig/` | Real-browser drift rig |

Removed: `lib/socket.ts`, `lib/socket.js`, and the party code inside `server.ts`.

---

### Task 1: Drift rig and baseline

**Files:**
- Create: `tests/party/rig/clip.mjs`, `tests/party/rig/proxy.mjs`, `tests/party/rig/server.mjs`, `tests/party/rig/browser.mjs`, `tests/party/rig/measure.mjs`, `tests/party/rig/baseline.mjs`, `tests/party/rig/rig.test.mjs`, `docs/superpowers/plans/watch-party-baseline.md`
- Modify: `package.json` (scripts), `.gitignore`

**Interfaces:**
- Produces:
  - `makeClip(file, { seconds, fps = 25, gopSeconds = 2, audio = 'aac' })`: 640x360 H.264. Frame number N is drawn as 16 cells, 40 px wide, 40 px high, at the top: `geq=lum='if(lt(Y,40),if(mod(floor(N/pow(2,floor(X/40))),2),235,16),128)':cb=128:cr=128`.
  - `startProxy(targetPort): { port, set({ delayMs, kbps, blackhole }), dropAll(), close() }`, a TCP proxy delaying and throttling each direction.
  - `startRigServer({ clips }): { port, origin, mediaIds, log(), restart(), close() }`, production build (`next build --webpack` once, reused when `.next/BUILD_ID` is newer than the sources), `NODE_ENV=production tsx server.ts`, `PORT` free, temp data and TMPDIR, library seeded through `lib/db` `upsertMedia`.
  - `launch(origin, { init, clockSkewMs, width, height })` page driver with `eval`, `waitFor`, `goto`, `key`, `screenshot`, `close`; `clockSkewMs` shifts `Date.now` only.
  - `screenPosition(page): { at, position } | null`: draws the video to a canvas, decodes the cells, `position = frame / 25`, `at = performance.timeOrigin + performance.now()`. `gap(a, b)` compares two reads projected to the same `at` when playing.

- [ ] **Step 1: Write `rig.test.mjs`**

```js
test('frame counter is read back exactly', async () => {           // paused video, currentTime = 7.0
  assert.equal(Math.round((await screenPosition(page)).position * 25), 175);
});
test('two pages paused at the same frame measure a gap of 0', ...); // assert.equal(gap, 0)
test('a page 1 s behind measures 1 s', ...);                        // assert.ok(Math.abs(gap - 1) < 0.05)
test('proxy adds its delay', ...);                                  // fetch round trip with delayMs 100 is 200-260 ms
test('killing the test process leaves no browser', ...);            // spawn child that launches, SIGTERM it, assert no process with its profile dir
```

- [ ] **Step 2: Run it** — `node --test tests/party/rig/rig.test.mjs`. Expected: FAIL, modules missing.
- [ ] **Step 3: Implement the rig.** Start from the launch code in `application/tests/new-webos/harness.mjs`. Scripts: `"test:party": "tsx --test tests/party/*.test.ts"`, `"test:party:rig": "node --test --test-concurrency=1 tests/party/rig/*.test.mjs"`. Gitignore `lib/party/**/*.js` and add `"clean:party": "node -e \"require('node:fs').readdirSync('lib/party').filter(f=>f.endsWith('.js')).forEach(f=>require('node:fs').unlinkSync('lib/party/'+f))\""`, tolerant of a missing folder, run before `dev`, `build` and `start` via `pre` scripts.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Record the baseline** with `baseline.mjs` against today's code, machine load below 3 at start: each row of spec section 3 three times. Write the numbers and the load into `watch-party-baseline.md`. Expected: start, host-stuck, paused-skip and double-press rows reproduce; if one does not, record that rather than adjusting the test.
- [ ] **Step 6: Commit** — `test(party): real-browser drift rig and baseline`

### Task 2: Timeline

**Files:** Create `lib/party/protocol.ts`, `lib/party/timeline.ts`; Test `tests/party/timeline.test.ts`

**Interfaces:**
- Produces:

```ts
// protocol.ts
export const PROTOCOL = 2;
export interface Timeline { rev: number; mediaId: number; playing: boolean; position: number; at: number; gathering: boolean }
export type Command =
  | { type: 'play' } | { type: 'pause' } | { type: 'seek'; to: number }
  | { type: 'continue' } | { type: 'waitForAll' } | { type: 'media'; mediaId: number };
export interface Report { rev: number; position: number; buffered: number; stalled: boolean; rtt: number;
  stream: 'direct' | 'hls'; loaded: boolean; hidden: boolean; blocked: boolean; duration: number }
export type MemberStatus = 'loading' | 'insync' | 'catchingUp' | 'reconnecting' | 'blocked' | 'hidden';
export interface PublicMember { id: string; name: string; isHost: boolean; status: MemberStatus; waitingFor: boolean; socketId: string | null }
// timeline.ts
export function positionAt(t: Timeline, now: number, duration: number): number;
export function leadFor(rtts: number[]): number;                       // slowest, clamped 150..1000; [] -> 150
export function nextAt(current: Timeline, now: number, lead: number): number; // never before current.at
export function applyPlay(t: Timeline, at: number, duration: number): Timeline;
export function applyPause(t: Timeline, at: number, duration: number): Timeline;
export function applySeek(t: Timeline, to: number, at: number, duration: number, gathering: boolean): Timeline;
export class TimelineBuffer { accept(t: Timeline): boolean; active(now: number): Timeline | null; latest(): Timeline | null }
```

`duration <= 0` means unknown: no upper clamp. Each `apply*` raises `rev` by 1. `TimelineBuffer` keeps the timeline in force until the newer one's `at` arrives.

- [ ] **Step 1: Write the failing tests**

```ts
const t0 = { rev: 5, mediaId: 1, playing: true, position: 10, at: 1000, gathering: false };
test('advances from at, not before', () => { assert.equal(positionAt(t0, 500, 100), 10); assert.equal(positionAt(t0, 3500, 100), 12.5); });
test('stops at the duration', () => assert.equal(positionAt(t0, 500_000, 100), 100));
test('pause lands where playback will be at `at`', () => { const p = applyPause(t0, 3000, 100); assert.deepEqual([p.position, p.playing, p.rev], [12, false, 6]); });
test('seek while paused stays paused', () => assert.equal(applySeek({ ...t0, playing: false }, 40, 2000, 100, false).playing, false));
test('seek clamps to 0..duration', () => { /* -5 -> 0, 500 -> 100, NaN -> keeps positionAt(at) */ });
test('play at position 0 is valid', () => assert.equal(applyPlay({ ...t0, playing: false, position: 0 }, 2000, 100).position, 0));
test('play at the end restarts from 0', () => assert.equal(applyPlay({ ...t0, playing: false, position: 100 }, 2000, 100).position, 0));
test('a later command never starts before a pending one', () => assert.equal(nextAt({ ...t0, at: 2000 }, 1500, 150), 2000));
test('lead clamps', () => { assert.equal(leadFor([]), 150); assert.equal(leadFor([20, 400]), 400); assert.equal(leadFor([5000]), 1000); });
test('buffer keeps the old timeline until at', () => { /* accept t0, accept pause at 3000: active(2000).playing true, active(3000).playing false */ });
test('buffer ignores an older or equal rev', () => assert.equal(buffer.accept({ ...t0, rev: 5 }), false));
```

- [ ] **Step 2: Run** `npm run test:party` — FAIL, module not found
- [ ] **Step 3: Implement both files**; put every Global Constraints number in `protocol.ts` as a named constant
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): server timeline`

### Task 3: Clock

**Files:** Create `lib/party/clock.ts`; Test `tests/party/clock.test.ts`

**Interfaces:**
- Produces: `class ServerClock { add(sentLocal: number, serverTime: number, receivedLocal: number): void; now(local: number): number | null; rtt(): number | null /* median of last 16 */; reset(): void; checkGap(local: number): boolean }`. Offset is from the fastest of the last 16 samples. `checkGap` is called each tick and returns true when more than 2000 ms passed since its last call; the caller then calls `reset()` and re-pings.

- [ ] **Step 1: Tests**: no samples gives `null`; symmetric 100 ms trip with server 5000 ms ahead gives an offset within 1 ms; a 900 ms asymmetric sample does not move an estimate made from a 20 ms one; the 17th sample evicts the first; `reset()` gives `null`; `checkGap(0), checkGap(250)` false then `checkGap(60_000)` true.
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): clock estimate`

### Task 4: Room membership, roles and commands

**Files:** Create `lib/party/room.ts`; Test `tests/party/room.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:

```ts
export interface RoomDeps { now(): number; randomToken(): string; emit(memberId: string | 'all', event: string, data: unknown): void }
export class PartyRoom {
  constructor(code: string, mediaId: number, startPosition: number, deps: RoomDeps);
  readonly code: string; status: 'waiting' | 'started' | 'ended';
  addMember(name: string, socketId: string, home: boolean): { memberId: string; token: string };
  resume(token: string, socketId: string): { memberId: string; replacedSocketId: string | null } | null;
  disconnect(socketId: string): void; leave(memberId: string): void;
  command(memberId: string, commandId: string, c: Command): { ok: boolean; error?: 'notHost' | 'invalid' };
  handOver(fromId: string, toId: string): boolean;
  report(memberId: string, r: Report): void;
  tick(): void;                 // called every 250 ms; all timeouts are evaluated here
  snapshot(memberId: string): { timelines: Timeline[]; members: PublicMember[]; isHost: boolean; status: string };
  publicMembers(): PublicMember[]; isEmptyFor(ms: number): boolean;
}
```

The room's duration is the host's latest `report.duration` for the current `mediaId`, 0 until known.

Events emitted: `timeline` (one Timeline), `members` (PublicMember[]), `ended` ({ reason }), `system` (text). `deps.emit('all', 'timeline', …)` happens on every change and from `tick` every 2 s, paused included.

- [ ] **Step 1: Tests** (a `world()` helper holds a fake clock and collects emits)
  - `only the host commands`: guest gets `{ ok: false, error: 'notHost' }` and no timeline
  - `the same commandId twice applies once`: `rev` rises by 1
  - `two pauses/plays 300 ms apart both apply`: final `playing` equals the last command, `rev` +2
  - `names grant nothing`: `resume('Host')` is `null`
  - `duplicate names are numbered`: `Sam`, `Sam 2`
  - `host refresh keeps the role`: disconnect, 29 s, resume: `isHost` true, nobody promoted
  - `host gone 30 s promotes the longest-present connected home member`: an earlier-joined internet member (`home: false`) is skipped
  - `no home member left`: timeline paused, status text `Waiting for the host`; old token within 10 min reclaims host; after 10 min `ended`
  - `a replaced host returns as guest`
  - `handOver to an internet or disconnected member is false`
  - `leave frees the seat at once`; `room empty for 30 s` gives `isEmptyFor(30_000)` true
  - `resume from a second socket reports the replaced socket`
  - `playback continues while the host is away`: `positionAt` advances across the 20 s gap
  - `malformed commands are invalid`: `{type:'seek',to:'x'}`, `{type:'nope'}`, `null`
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement** everything except gathering; here a seek keeps `playing` unchanged with `gathering: false`
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): room membership and commands`

### Task 5: Gathering and buffering rule

**Files:** Modify `lib/party/room.ts`; Test `tests/party/gathering.test.ts`

**Interfaces:** Consumes Task 4. Produces no new signatures. While gathering, the room's timeline has `playing: false, gathering: true`; the remembered intent to play is internal.

- [ ] **Step 1: Tests**
  - `seek while playing gathers, then plays when all active members are ready`: ready means `report.rev === timeline.rev`, `loaded`, not stalled, `buffered >= 2`, and `|position - target| < 1`; within 1 s of the end, `buffered` is not required
  - `a report for an older rev does not count`
  - `gathering ends after 5 s`: plays; the laggard is `catchingUp`
  - `seek while paused never gathers`, stays paused
  - `pause during gathering`: cancels; later ready reports leave it paused
  - `seek during gathering`: restarts for the new target and the original play intent survives
  - `a member stalled over 1 s while playing gathers once`; a second stall within 60 s of being marked catching up does not
  - `three catching-up marks in 5 min are permanent until waitForAll`
  - `disconnected, hidden, blocked, not-loaded and just-joined members are not waited for`
  - `continue ends gathering at once`
  - `a room with only the host starts as soon as the host is ready`
  - `everyone excluded (all hidden) does not deadlock`: plays on the next tick
  - `stalls within 2 s after any resume are ignored`, so a resume cannot immediately re-gather
  - `media changes the title`: position 0, `rev` +1, gathering if the room was playing, previous reports ignored
  - fuzz: 2000 random command/report/disconnect/tick steps with seed 1-50: `rev` never falls, position is finite and within 0..duration, gathering never lasts over 5.25 s, exactly one host while a connected home member exists for over 30 s
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): buffering rule`

### Task 6: Socket server

**Files:** Create `lib/party/server.ts`; Modify `server.ts` (remove everything from `interface Member` through `completeReadyCheck` and all handlers inside `io.on("connection")`; call `attachParty(io)`); Test `tests/party/socket.test.ts`

**Interfaces:**
- Consumes: Tasks 2-5.
- Produces: `attachParty(io: Server, opts?: { now?(): number }): { rooms: Map<string, PartyRoom>; close(): void }`. All members are `home: true` in this plan. Client-to-server events, all acknowledged with `{ ok, error?, ... }`:
  `party:ping` → `{ serverTime }` · `party:create` `{ mediaId, name, startPosition }` → `{ code, token, memberId, snapshot }` · `party:info` `{ code }` · `party:list` · `party:join` `{ code, name }` → seat, or `{ ok: false, error: 'pending' }` · `party:resume` `{ code, token }` · `party:command` `{ commandId, command }` · `party:report` (no ack) · `party:start` · `party:approve`/`party:decline` `{ requestId }` · `party:cancelJoin` · `party:handOver` `{ memberId }` · `party:leave` · `party:chat` `{ text }`.
  Server-to-client: `party:timeline`, `party:members`, `party:started`, `party:ended`, `party:message`, `party:joinRequested`, `party:joinCancelled`, `party:approved` (seat), `party:declined`, `party:replaced`.
  Handshake `auth.protocol` must equal `PROTOCOL`; otherwise the old events `create-room`, `join-room` and `rejoin-room` are answered `{ success: false, error: 'Update the TV app' }` and `party:*` with `{ ok: false, error: 'update' }`.
  Chat: 200 characters, last 50 sent on join. Knock: 30 s timeout, only once the party has started. Voice events keep their names; the relay forwards only between two sockets in the same room. No per-tick logging.

- [ ] **Step 1: Tests** with real `socket.io` and `socket.io-client` on port 0
  - create, join, start, command: both clients receive the same `party:timeline`
  - `at` is 150-1000 ms after the server's clock for a local client
  - transport killed with `client.io.engine.close()`, then `party:resume`: same `memberId`, host kept
  - second socket resumes the same token: first receives `party:replaced` and is out of the room
  - knock: approve, decline, 30 s timeout, host gone while pending
  - wrong token, unknown code and missing fields get `ok: false`, and the server survives every event called with `undefined`, `null`, a string and no callback
  - a client without `auth.protocol` gets `Update the TV app`
  - voice offer to a socket in another room is not delivered
  - no timers left: after `close()` the test process exits by itself
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS; both `tsc` commands clean
- [ ] **Step 5: Packaging check**: `npx tsc -p tsconfig.electron.json --outDir <temp>` emits `lib/party/server.js`, and `node -e "require('<temp>/lib/party/server.js')"` loads with `NODE_PATH` set to the repo's `node_modules`. `git status` shows no `.js` beside sources.
- [ ] **Step 6: Commit** — `feat(party): socket server`

### Task 7: Sync controller

**Files:** Create `lib/party/controller.ts`; Test `tests/party/controller.test.ts`

**Interfaces:**
- Consumes: `Timeline`, `positionAt`, `TimelineBuffer`.
- Produces:

```ts
export interface PlayerAdapter { position(): number; paused(): boolean; buffered(): number; stalled(): boolean; loaded(): boolean;
  seeking(): boolean; duration(): number; canChangeRate: boolean; stream(): 'direct' | 'hls';
  play(): Promise<void>; pause(): void; seek(to: number): void; setRate(r: number): void }
export interface ControllerState { driftTicks: number; lastCorrectionAt: number; rate: number; holdUntil: number; seekStartedAt: number; seekCost: number; appliedRev: number }
export type Action = { do: 'none' } | { do: 'play' } | { do: 'pause' } | { do: 'seek'; to: number } | { do: 'rate'; rate: number } | { do: 'hold'; ms: number };
export function decide(t: Timeline, now: number, p: PlayerView, s: ControllerState, delayMs: number): { actions: Action[]; state: ControllerState };
export class SyncController { constructor(o: { adapter: PlayerAdapter; buffer: TimelineBuffer; serverNow(): number | null; delayMs(): number; onBlocked(b: boolean): void }); tick(local: number): void; drift(): number | null; blocked(): boolean; stop(): void }
```

`PlayerView` is the adapter's values sampled once. Positive `delayMs` means this device shows picture late, so its target is ahead by `delayMs`.

- [ ] **Step 1: Tests for `decide`**
  - timeline paused, player playing: `pause`; also seeks to `position` when off by more than 0.05
  - timeline playing, player paused: `play`
  - drift 0.04: none. Drift 0.3 for 2 ticks: none; on the 3rd: `rate`, between 0.95 and 1.05, above 1 when behind
  - rate returns to 1 when drift is under 0.03 or the timeline pauses
  - drift 1.5 for 3 ticks: `seek` to target + `seekCost`
  - not `canChangeRate`: ahead 0.4: `hold` 400 ms; behind 0.4: `seek`; drift 0.12: none
  - corrections at least 2 s apart (5 s without rate change); a new `rev` is applied immediately, ignoring both the gap and the 3 ticks
  - nothing while `seeking`, not loaded, or during `holdUntil`, except `pause`
  - `seekCost` is the mean of the last 5 measured, capped at 2 s; starts at 0.2
  - `delayMs` 200 moves the target +0.2
  - Driver: `serverNow()` null: no actions; `play()` rejecting with `NotAllowedError` calls `onBlocked(true)` and is not retried until `unblock`; a rejected `AbortError` is ignored; every action appears once per `rev` (no pause/play flapping across 100 ticks at zero drift)
  - simulation: a fake player with 300 ms seek cost, 0.2% clock drift and random 1 s stalls settles within 0.1 s in under 6 s and has fewer than 1 seek per minute over 30 simulated minutes
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**; add `unblock()` to `SyncController`. Catch-up rate is `1 + clamp(drift / 4, ±0.05)`, with drift positive when behind
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): sync controller`

### Task 8: Browser session and hook

**Files:** Create `lib/party/session.ts`; Rewrite `hooks/useWatchParty.ts`; Modify `hooks/useVoiceChat.ts` (socket source only); Delete `lib/socket.ts`, `lib/socket.js`; Test `tests/party/session.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 6, 7.
- Produces:

```ts
export interface SessionState { connection: 'connecting' | 'online' | 'offline'; room: null | { code: string; memberId: string; mediaId: number; isHost: boolean; status: string };
  members: PublicMember[]; messages: ChatMessage[]; pending: boolean; ended: null | 'ended' | 'replaced' | 'update' | 'declined' | 'timeout'; timeline: Timeline | null; requests: JoinRequest[] }
export class PartySession { constructor(o: { io(): Socket; storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; localNow(): number });
  subscribe(fn: () => void): () => void; getState(): SessionState; serverNow(): number | null; rtt(): number; readonly buffer: TimelineBuffer; socket(): Socket;
  create(mediaId: number, name: string, startPosition: number): Promise<Ack>; join(code: string, name: string): Promise<Ack>; resume(code: string): Promise<Ack>;
  info(code: string): Promise<Ack>; list(): Promise<RoomListItem[]>; start(): void; command(c: Command): void; report(r: Omit<Report, 'rtt'>): void;
  chat(text: string): void; approve(id: string): void; decline(id: string): void; cancelJoin(): void; handOver(id: string): void; leave(): void; tick(local: number): void }
export function getSession(): PartySession;   // one per page load, survives navigation
```

Storage key `vidlock_party` = `{ code, token, name }` in `sessionStorage`. `useWatchParty()` returns the state through `useSyncExternalStore` plus the session's methods; nothing is kept in component state.

- [ ] **Step 1: Tests** against `attachParty`
  - lobby to player (`subscribe`/unsubscribe/`subscribe`) keeps the clock: `serverNow()` not null without a new ping
  - network drop: resumes by itself, commands issued offline are sent once after resuming, in order, with their original ids; only the newest seek is kept
  - offline over 10 s: `serverNow()` null, so the controller pauses; online again recovers
  - server restarted (rooms empty): `ended: 'ended'`, token removed, no further resume attempts
  - `party:replaced`: `ended: 'replaced'`, socket not reconnected for the seat
  - wake from sleep: `tick` gap 60 s resets the clock and pings again
  - scrubbing: 20 seeks in 500 ms send at most 3, the last value included
  - connection refused gives `offline`, not an endless promise: acks time out after 8 s
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement.** `localNow` is `performance.now()`. Socket options: `transports: ['websocket', 'polling']`, `auth: { protocol: PROTOCOL }`, `reconnectionDelay: 300`, `reconnectionDelayMax: 3000`. On `visibilitychange` to visible and on `online`, reset the clock and ping.
- [ ] **Step 4: Run** — PASS, `npx tsc --noEmit -p tsconfig.json` may fail only in the pages Task 10 rewrites; list them in the commit body
- [ ] **Step 5: Commit** — `feat(party): browser session`

### Task 9: Player adapter and correct HLS positions

**Files:** Create `components/Player/partyAdapter.ts`; Modify `components/Player/usePlayer.ts`, `components/Player/MediaPlayer.tsx`, `app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route.ts`; Test `tests/party/rig/player.test.mjs`

**Interfaces:**
- Consumes: `PlayerAdapter`, `SyncController`.
- Produces: `usePlayer` option `party: boolean`, and returned `adapter: PlayerAdapter`. `MediaPlayer` prop `watchPartyMode: { isHost; adapterRef: MutableRefObject<PlayerAdapter | null>; playing: boolean; onCommand(c: Command): void; memberCount; unreadCount; isChatOpen; onToggleChat }`, replacing every `onPlay/onPause/onSeek/register*` field.

- [ ] **Step 1: Tests** (rig, AC3 MKV clip with 7 s keyframe gaps, and an AAC MP4)
  - HLS started at 31 s: `adapter.position()` equals `screenPosition` within 0.08 s
  - the same playlist URL requested after FFmpeg has exited, and after a server restart with the cache kept, returns the original `X-HLS-Actual-Start`
  - `adapter.seek(20)` from 60 in HLS ends within 0.1 s of 20 on screen
  - in party mode: no autoplay before the controller acts; native seek sends nothing; speed menu hidden; Space calls `onCommand` and leaves the video untouched
  - solo playback: plays, seeks, resumes and switches audio as before
  - 10 s of playback renders `MediaPlayer` fewer than 15 times (count through a `window.__renders` hook enabled by `?rig=1`)
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement.** The route writes `actual-start.txt` beside the playlist before spawning FFmpeg and always reads it for the header. `usePlayer` reads the header by `fetch` before `hls.loadSource` and uses it for all conversions. Progress and time move to a subscribed `ProgressTime` component; `state.currentTime` leaves React state; video listeners are bound once. A file the browser cannot play direct keeps today's automatic switch to HLS, and unsupported audio codecs (`eac3, ac3, dts, dts-hd, truehd`) start in HLS when in a party.
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `fix(player): movie-time positions and party adapter`

### Task 10: Party screens on PC

**Files:** Rewrite `app/(main)/watch/[roomCode]/page.tsx`; Modify `app/(main)/join/[roomCode]/page.tsx`, `components/WatchParty/{WatchPartyModal,CreateRoomModal,ChatPanel,MembersList,SyncOverlay,JoinRequestToast}.tsx`, `components/PosterCard.tsx`, `app/(main)/api/local-ip/route.ts`; Test `tests/party/rig/screens.test.mjs`

**Interfaces:** Consumes Tasks 8, 9. The watch page owns one `SyncController`, ticking every 250 ms, and reports every 1 s. The session is the only source of role; no `wp_*` storage keys remain.

- [ ] **Step 1: Tests**
  - create, lobby, start, play through the real UI with two browsers; the share link contains the LAN address and never `localhost`
  - `/api/local-ip` prefers a real adapter: with `docker0 172.17.0.1`, `br-x 172.20.0.1` and `wlp0 192.168.1.97` it answers `192.168.1.97` (today it returns the last interface listed). Extract `pickLanAddress(interfaces): string | null` to `lib/party/lan.ts`, skipping `docker|br-|veth|virbr|vmnet|vEthernet|tun|tap|tailscale`, and unit test it
  - direct visit to `/watch/CODE` without a seat goes to `/join/CODE`
  - half-watched title offers `Resume from 0:40` and `Start over`; the choice is the first position
  - only the host's browser calls `PUT /api/watch-progress`
  - member dots show in sync, catching up, reconnecting; `Continue now` and `Wait for everyone` are host-only and work; `Make host` works
  - autoplay blocked (launch without the autoplay flag): `Tap to join playback` appears, others are not held, one click syncs
  - `ended`, `replaced` and `update` each show their own message and a way home
  - Play/Pause button changes within 50 ms of the press
  - "Next episode" for a series keeps the room and everyone follows
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**, keeping the existing look. Delay setting -500 to +500 ms, step 50, stored as `vidlock_party_delay`. Leaving the page calls `leave()` only through the Leave button or in-app navigation, never on refresh.
- [ ] **Step 4: Run** — PASS; both `tsc` clean; `grep -rnE "wp_|sync-tick|playback-event|member-ready" app components hooks lib/party server.ts` finds nothing except the Task 6 compatibility reply
- [ ] **Step 5: Commit** — `feat(party): PC screens on the new sync core`

### Task 11: Reliability gate

**Files:** Create `tests/party/rig/reliability.test.mjs`, `tests/party/rig/soak.mjs`; Modify `docs/superpowers/plans/watch-party-baseline.md`

Drift is always `screenPosition`, never the app's own number. Machine load below 3 at start, recorded with each result.

- [ ] **Step 1: Write the scenarios.** Each runs **5 times; one failure fails the gate**. No retries and no widened limits; a limit that cannot be met goes back to the owner.
  - every row of spec section 3
  - host presses nothing for 30 s: drift within 0.1 s for 95% of samples
  - pause: both screens stopped within 0.3 s of each other and of the target moment
  - seek: both playing again within 2 s (direct), same frame within 0.1 s after 5 s
  - 50 random play/pause/seek presses 50-800 ms apart: final state equals the last press, everyone within 0.1 s
  - guest, then host, offline 20 s (`blackhole`): role and seat kept, within 0.1 s 8 s after return
  - host refresh while playing; host tab closed for good: new host in 30-35 s, playback never stops
  - one guest throttled to 60% of the clip's bitrate: room waits at most 5 s at a time, others play on, throttled member `catching up`
  - 100 ms each way on one guest; bursts of 2 s stalls every 15 s
  - clocks 5 s fast and 5 s slow; clock changed by 1 hour mid-party
  - page frozen 60 s (`Page.setWebLifecycleState` frozen) and resumed
  - duplicated tab; server killed and restarted
  - direct guest with an HLS host; four members at once; a joiner mid-movie
- [ ] **Step 2: Run** `npm run test:party:rig`. Fix causes in the owning module, adding a unit test there for each.
- [ ] **Step 3: Soak**: `node tests/party/rig/soak.mjs --minutes 30` with 3 members and a random drop, stall or command every 20-60 s. Pass: 95% of settled samples within 0.1 s, none over 1 s for more than 5 s, no page error, server memory growth under 50 MB after the first 5 minutes, no orphan FFmpeg beyond today's idle cleanup.
- [ ] **Step 4: Record** before/after numbers in `watch-party-baseline.md`, including anything that failed along the way.
- [ ] **Step 5: Full run**: `npm run test:party`, `npm run test:party:rig`, `cd application/new-webos-tools && npm test`, both `tsc`, `npm run build`. Expected: all pass, no orphan browser.
- [ ] **Step 6: Commit** — `test(party): reliability gate`

Known limits of this plan, carried forward: files that need HLS still seek slowly until plan 2, server pauses from synchronous ffprobe remain until plan 2, and the old TV app loses parties now while the new one gains them in plan 3.

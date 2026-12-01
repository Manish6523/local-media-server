# Watch Party 1: Sync Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A home-network watch party on PC, exe and browser in which everyone, host included, follows one server timeline and survives drops, refreshes and buffering.

**Architecture:** Pure, time-injected modules in `lib/party/` (timeline, clock, room, controller) hold every decision and are tested without video or sockets. A thin Socket.IO layer and browser session connect them; a player adapter is the only code that touches `<video>` during a party. New code runs beside the old until one switch-over task, so every commit builds.

**Tech Stack:** TypeScript, Socket.IO 4.8, Next.js 16.2 (custom `server.ts`), React 19, `node:test` through `tsx`, headless Chrome over DevTools, ffmpeg.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md`, **including section 11**, which overrides earlier sections. Covers 6.1-6.5, 6.10, 6.11 and the PC part of 6.9. Later plans, each written after the one before passes: **2** preparation and server speed, **3** TV, **4** internet and exe joining, **5** real devices. The owner's condition: **it should be reliable**.

## Global Constraints

- Read the relevant guide in `node_modules/next/dist/docs/` before changing Next.js code (AGENTS.md).
- **Compiled files shadow sources.** Next resolves `./x.js` before `./x.ts`; `tsx` the opposite. `lib/party/**/*.js` is gitignored and must not exist during `next build`/`next dev`. Do not edit a `lib/*.ts` that has a tracked `.js` twin without regenerating the twin.
- `lib/party/*.ts` imports only `lib/party/` and types, except `server.ts` (socket.io) and `session.ts` (socket.io-client). No file extensions in imports.
- Time is a parameter or injected `now()`. Positions are seconds of movie time; times are ms. `0` is a valid position.
- Numbers (constants in `protocol.ts`): lead 150-1000 ms; broadcast 2 s; clock 8 pings, then every 10 s, best of 16; drift check 250 ms; heartbeat report 1 s; gather limit 5 s, start/media load limit 15 s, **stall** waiting at most 10 s per 60 s (start, media, seek and play waits are not budgeted); ready = 2 s buffered and within 0.15 s; stall 1 s; catching up 60 s, permanent after 3 in 5 min; silent 3 s = inactive; client offline after 5 s without a timeline **while holding a seat**, counted from the last timeline, seat or resume reply; coast 10 s; seat hidden and role released after 30 s; token valid, host reclaim and started-room lifetime 10 min; emptied room pauses after 30 s; scrub 250 ms; engine `pingInterval` 5000, `pingTimeout` 5000.
- Targets on PC: drift within 0.1 s for 95% of settled samples, pause everywhere within 0.3 s, resume after a seek within 2 s.
- Guests open `http://192.168…`, not a secure context: no `crypto.randomUUID`, `crypto.subtle` or unguarded `navigator.clipboard` in client code.
- **Party playback is direct play only in this plan.** Do not touch the HLS route.
- All tests are headless. Rig servers and rig builds (`.rig/app`) use their own port, `VIDLOCK_DATA_PATH` and `TMPDIR`; never port 2886, `data/`, or the repository's `.next`.
- No browser, server or ffmpeg outlives its test, including on SIGTERM, timeout or crash.
- Before every commit: `npx tsc --noEmit -p tsconfig.json`, `npx tsc --noEmit -p tsconfig.electron.json`, `npm run test:party`. Nothing is pushed; nothing goes to `main`.

## Review Focus

1. **Sleep and wake**, including systems where `performance.now()` stops during sleep: re-sync, then jump. (Tasks 3, 9)
2. **A duplicated tab** copies `sessionStorage`: the newest keeps the seat, the old one stops, no ping-pong. (Tasks 8, 9)
3. **Server restart mid-party**: clients say it ended, pause, stop retrying. (Task 9)
4. **End of the movie**, including a member whose file is slightly shorter: everyone stops, nobody loops. (Tasks 2, 5, 6)
5. **Joining a second party without reloading**: nothing left over from the first. (Tasks 6, 9)

## File Structure

| File | Responsibility |
|---|---|
| `lib/party/protocol.ts` | Types, `PROTOCOL`, constants |
| `lib/party/timeline.ts` | Timeline arithmetic and the pending queue |
| `lib/party/clock.ts` | Server clock estimate, sleep detection |
| `lib/party/room.ts` | Members, roles, seats, commands |
| `lib/party/gathering.ts` | Who is waited for, and until when |
| `lib/party/controller.ts` | Sync decisions and driver |
| `lib/party/videoAdapter.ts` | `<video>` to adapter, framework-free |
| `lib/party/server.ts` | Socket.IO wiring, room registry |
| `lib/party/session.ts` | Browser singleton: socket, clock, token, reconnection |
| `lib/party/lan.ts` | LAN address choice |
| `hooks/useWatchParty.ts` | React view of the session |
| `tests/party/*.test.ts`, `tests/party/rig/` | Unit/socket tests; real-browser rig |

---

### Task 1: Drift rig and baseline

**Files:** Create `tests/party/rig/{clip,proxy,server,browser,measure,baseline}.mjs`, `tests/party/rig/rig.test.mjs`, `docs/superpowers/plans/watch-party-baseline.md`; Modify `package.json`, `.gitignore`, `tsconfig.json` (exclude `.rig`)

**Interfaces — Produces:**
- `makeClip({ seconds, kbps = 4000, audio = 'aac' }): path`, cached under `.rig/clips` by its arguments. 640x360, **50 fps**, 2 s GOP, true constant bitrate; frame N as 16 white/black cells of 40x40 along the top. Checked recipe: `-f lavfi -i color=c=gray:s=640x360:r=50,noise=alls=80:allf=t`, one black `drawbox` row, then per bit `drawbox=x=40*i:y=0:w=40:h=40:color=white:t=fill:enable='mod(floor(n/2^i)\,2)'`, `-preset veryfast -b:v -minrate -maxrate -bufsize` equal, `nal-hrd=cbr`. 60 s takes about 25 s to make; the counter allows 21 min.
- `startRigServer({ clips }): { origin, lanOrigin, port, ids, log(), restart(), close(), cpuLag() }`. Builds in **`.rig/app`**, a copy of tracked and unignored files inside the repository so `node_modules` resolves upward; rebuilt when a source hash changes. Runs the real `npm run start`. `cpuLag()` is the worst event-loop delay of the rig process since the last call.
- `startProxy(port): { origin, set({ delayMs, kbps, blackhole }), dropAll(), close() }`. `blackhole` keeps sockets open and passes nothing.
- `launch(origin, { init, clockSkewMs, autoplay })` page driver (from `application/tests/new-webos/harness.mjs`) plus `freeze()`, `resume()`.
- `screenPosition(page): { at, position }` from the canvas at a `requestVideoFrameCallback`; `observe(origin, code)`: a socket client giving the room timeline; `errorAgainst(timeline, sample)` in seconds.

- [ ] **Step 0: Base.** `git merge-base --is-ancestor fix/webos-new-build HEAD` succeeds and `application/tests/new-webos/real-server.test.mjs` exists; otherwise stop and report.
- [ ] **Step 1: Tests in `rig.test.mjs`**: frame 350 read at 7.0 s; a page 1 s behind measures 1.00 ± 0.03; two pages on one frame measure 0; bitrate of the 4000 kbps clip is 3800-4300; proxy delay 100 ms gives 200-260 ms round trip; **60% throttle of a 180 s clip, applied after load, produces a `waiting` event within 120 s** (if the browser's read-ahead prevents it, lower the rate until it does and record it); blackhole 10 s passes no byte and closes no socket; SIGTERM to a child that launched a browser and server leaves neither; `.next` mtime is unchanged by a rig build
- [ ] **Step 2: Run** `node --test tests/party/rig/rig.test.mjs` — FAIL, modules missing
- [ ] **Step 3: Implement**; scripts `"test:party": "tsx --test tests/party/*.test.ts"`, `"test:party:rig": "node --test --test-concurrency=1 tests/party/rig/*.test.mjs"`, and `clean:party` (delete `lib/party/*.js`) as `predev`, `prebuild`, `prestart`
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Baseline** of today's code, 3 runs per row of spec section 3 (not the server-delay row), into `watch-party-baseline.md` with load and `cpuLag`. A row that does not reproduce is recorded as such.
- [ ] **Step 6: Commit** — `test(party): real-browser drift rig and baseline`

### Task 2: Timeline

**Files:** Create `lib/party/protocol.ts`, `lib/party/timeline.ts`; Test `tests/party/timeline.test.ts`

**Interfaces — Produces:**

```ts
export const PROTOCOL = 2;
export interface Timeline { rev: number; mediaId: number; playing: boolean; intent: boolean; gathering: boolean; position: number; at: number; duration: number; serverTime: number }
export type Command = { type: 'play' } | { type: 'pause' } | { type: 'seek'; to: number } | { type: 'continue' } | { type: 'waitForAll' } | { type: 'media'; mediaId: number };
export interface Report { rev: number; mediaId: number; position: number; buffered: number; stalled: boolean; loaded: boolean; hidden: boolean; blocked: boolean; ended: boolean; cannotPlay: boolean; rtt: number }
export type MemberStatus = 'loading' | 'insync' | 'catchingUp' | 'reconnecting' | 'blocked' | 'hidden' | 'cannotPlay';
export interface PublicMember { id: string; name: string; isHost: boolean; home: boolean; status: MemberStatus; waitingFor: boolean; socketId: string | null }
export function positionAt(t: Timeline, now: number): number;
export function leadFor(rtts: number[]): number;                   // slowest, 150..1000; [] -> 150
export function nextAt(t: Timeline, now: number, lead: number): number; // never before t.at
export function applyPlay(t: Timeline, at: number): Timeline;      // each apply* raises rev by 1
export function applyPause(t: Timeline, at: number): Timeline;
export function applySeek(t: Timeline, to: number, at: number): Timeline;
export function applyEnd(t: Timeline, now: number): Timeline | null;
export class TimelineQueue { accept(t: Timeline): boolean; active(now: number): Timeline | null; nextChangeAfter(now: number): number | null; latest(): Timeline | null; reset(): void }
```

`duration <= 0` means unknown. `intent` is what the room will do when not waiting. `serverTime` is the send time.

- [ ] **Step 1: Tests**
  - advances from `at`, not before; clamps to 0..duration; `NaN` seek keeps the position
  - pause lands where playback will be at `at`; seek keeps `playing`/`intent`; play at 0 works; play at the end restarts from 0
  - `applyEnd` is null before the end, then `playing` and `intent` false at `duration`
  - `nextAt` never precedes a pending `at`; lead clamps (`[]` 150, `[20,400]` 400, `[5000]` 1000)
  - **queue keeps every pending step**: rev 5 playing, rev 6 pause at 3000, rev 7 play at 3300, all accepted by 2900: active at 2950 is 5, at 3100 is 6, at 3400 is 7; `nextChangeAfter(2950) === 3000`
  - equal `at`: higher rev wins; lower or equal rev than accepted is refused; `reset()` accepts rev 1 again
  - a repeat broadcast of the same rev only refreshes `serverTime`; duration changes always come with a new rev
- [ ] **Step 2: Run** `npm run test:party` — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): server timeline`

### Task 3: Clock

**Files:** Create `lib/party/clock.ts`; Test `tests/party/clock.test.ts`

**Interfaces — Produces:** `class ServerClock { add(sent: number, server: number, received: number): void; now(mono: number): number | null; rtt(): number | null; reset(): void; suspicious(mono: number, wall: number): boolean; contradicts(mono: number, serverTime: number): boolean }`. `mono` is `performance.now()`, `wall` is `Date.now()`.

- [ ] **Step 1: Tests**: no samples is `null`; 100 ms symmetric trip with the server 5000 ms ahead is within 1 ms; a 900 ms asymmetric sample does not move a 20 ms one; the 17th evicts the first; `reset` is `null`; `suspicious` **only when `wall` advances over 1000 ms more than `mono`** (sleep with `performance.now()` stopped), reported once; a long `mono` gap with a matching `wall` gap is a throttled timer and is not suspicious; `contradicts` only when `serverTime` is **ahead** of `now()` by over 300 ms plus half the best sample's round trip (delay cannot cause that): broadcasts arriving 2 s late never contradict, one 2 s ahead does
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): clock estimate`

### Task 4: Room

**Files:** Create `lib/party/room.ts`; Test `tests/party/room.test.ts`, `tests/party/world.ts`

**Interfaces — Produces:**

```ts
export interface RoomDeps { now(): number; randomToken(): string; durationOf(mediaId: number): number; emit(to: string | 'all', event: 'timeline' | 'members' | 'ended' | 'system', data: unknown): void }
export class PartyRoom {
  constructor(code: string, mediaId: number, startPosition: number, deps: RoomDeps);
  status: 'waiting' | 'started' | 'ended';
  addMember(name: string, socketId: string, home: boolean): { memberId: string; token: string };
  resume(token: string, socketId: string): { memberId: string; replacedSocketId: string | null } | null; // null = noSeat
  disconnect(socketId: string): void; leave(memberId: string): void;
  start(memberId: string): boolean;
  command(memberId: string, commandId: string, c: Command): { ok: boolean; error?: 'notHost' | 'invalid' };
  handOver(fromId: string, toId: string): boolean;
  report(memberId: string, r: Report): void;      // may change the room at once
  tick(): void;                                    // every 250 ms
  snapshot(memberId: string): { timelines: Timeline[]; members: PublicMember[]; isHost: boolean; status: string; requests: JoinRequest[] };
  isExpired(): boolean;
}
export interface JoinRequest { requestId: string; name: string }
```

- [ ] **Step 1: Tests** with `world()` (fake clock, collected emits)
  - only the host commands; the same `commandId` twice applies once; malformed commands are `invalid` and change nothing
  - play, pause, play 300 ms apart all apply in order
  - names grant nothing; duplicates become `Sam 2`
  - host disconnect and resume at 29 s keeps the role; playback position advanced meanwhile
  - at 30 s the longest-present connected **home** member becomes host; only internet members left: paused, `Waiting for the host`, reclaim within 10 min
  - **a token works for 10 min after disconnect**: guest back at 40 s and at 2 min gets the same member; after 30 s the member is only missing from lists, waiting and role
  - a replaced host returns as guest; `handOver` to internet or disconnected is false
  - **disconnect of a replaced socket does not mark the seat away**
  - lobby empty 30 s expires; started room with everyone gone expires after 10 min
  - the host role is reserved only if nobody was connected at the 30 s mark, otherwise promote as above; at 10 min a waiting home guest is promoted, and only with none does the party end
  - everyone gone 12 s: still playing on return, no press needed. Gone over 30 s: paused at the position where the last member left, role reserved for the host; a guest returning first sees `Waiting for the host` and is not promoted; host at 9 min is still host
  - `durationOf` 0 means no clamp and no end; when it becomes known, `tick` emits a new rev copying `position`, `at`, `playing`, `intent` and `gathering` unchanged (a gather adopts the rev and keeps its kind and deadline); a 44 min guess never exists
  - the timeline stops at the duration from `tick`; guests whose `ended` is true are not stalled
  - `timeline` is emitted on change and every 2 s, paused too
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement** without gathering
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): room, roles and commands`

### Task 5: Gathering

**Files:** Create `lib/party/gathering.ts`; Modify `lib/party/room.ts`; Test `tests/party/gathering.test.ts`

**Interfaces — Produces:** `class Gathering { begin(now, rev, kind: 'start' | 'seek' | 'play' | 'stall', expected: string[]): void; cancel(): void; evaluate(now, members, timeline): 'waiting' | 'done'; canWaitForStall(memberId, now): boolean; status(memberId): MemberStatus }`. Ready: report `rev` and `mediaId` equal the timeline's, `loaded`, not stalled, `buffered >= 2` (or within 2 s of the end), within 0.15 s of the position. Active: connected, reported within 3 s, loaded, not hidden, blocked, cannotPlay or catching up. An **expected** member (present at start or media) is active without a report and without being loaded until its first loaded report for this `mediaId`, or 15 s.

- [ ] **Step 1: Tests**
  - **start waits for members still loading**: host ready 1.5 s, guest 4 s: plays after 4 s from position 0; nobody ready: plays at 15 s; someone joining at 2 s is not waited for
  - `media` behaves like start; **reports with the old `mediaId` never count**
  - seek while playing gathers and resumes when all are ready; readiness is acted on inside `report()`, not at the next tick
  - seek while paused does not gather; **a later Play gathers if a member is not ready**
  - 5 s limit marks the laggard catching up; hidden, blocked, cannotPlay, silent 3 s and disconnected are skipped; all skipped plays on the next tick
  - pause while gathering: `intent` false, never resumes; play while gathering keeps gathering; seek while gathering restarts with the same intent; `continue` ends it
  - **60% member**: stalls every 5 s for 5 simulated minutes: at most 2 gathers per 60 s, total stall waiting at most 10 s per 60 s, others play on, member `catchingUp`
  - a 12 s start wait followed by a seek at 20 s still waits for the seek; 50 presses in a row: the last seek still waits
  - three marks in 5 min are permanent until `waitForAll`
  - a tick arriving 4 s late shifts deadlines **and every `lastReportAt`** by the gap: nobody becomes silent
  - a member whose reports freeze 5 s while loading the next title is still waited for
  - fuzz, seeds 1-50, 2000 steps each: rev never falls; position finite and in range; no single `rev` gathers over 15.25 s at start/media or 5.25 s otherwise; at most one host; `intent` equals the last accepted play, pause, end or system pause (no home host, emptied room)
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): waiting rules`

### Task 6: Sync controller

**Files:** Create `lib/party/controller.ts`; Test `tests/party/controller.test.ts`

**Interfaces — Produces:**

```ts
export interface PlayerAdapter { mediaId(): number; position(): number; paused(): boolean; buffered(): number; isBuffered(to: number): boolean; stalled(): boolean; loaded(): boolean; seeking(): boolean; ended(): boolean; duration(): number; cannotPlay(): boolean; canChangeRate: boolean;
  play(): Promise<void>; pause(): void; seek(to: number): void; setRate(r: number): void; onChange(fn: () => void): () => void }
export class SyncController { constructor(o: { adapter: PlayerAdapter; queue: TimelineQueue; serverNow(): number | null; mustPause(): boolean; delayMs(): number; timers: { set(fn: () => void, ms: number): unknown; clear(h: unknown): void }; mono(): number });
  wake(): void /* queue or clock changed */; check(): void /* every 250 ms */; drift(): number | null; blocked(): boolean; unblock(): void; report(): Omit<Report, 'rtt' | 'hidden'>; stop(): void /* pauses, rate 1 */ }
```

The controller evaluates the queue at `serverNow() + delayMs`. It arms a timer for `nextChangeAfter`, so commands act at their moment. Play and seek costs are measured (mean of 5, seek cap 8 s) and compensated.

- [ ] **Step 1: Tests** with fake timers and a fake player
  - a pause at `at` acts within 5 ms of `at`, whatever the check phase; three members with different phases stop within 10 ms
  - `serverNow()` null: no new action and nothing paused; `mustPause()` true: paused
  - PC: drift 0.04 none; 0.2 changes rate on the third check, back to 1 under 0.03 or on pause; 0.3 jumps
  - no rate change: ahead 0.4 holds 400 ms, behind 0.4 jumps, 0.12 nothing
  - **a newer rev supersedes a running seek or hold**
  - paused position corrected once when over 0.05 off, then left alone
  - play rejected with `NotAllowedError`: `blocked`, no retry until `unblock`; `AbortError`: retried at 100, 200, 400 ms until it matches
  - once `ended`, ignores targets at or beyond its own duration (no play, no jump) and follows targets before it
  - drift corrections **within one rev while playing**: no jump into unbuffered video while stalled; backoff 2, 4, 8, 16 s, reset after 10 s in sync. **A new rev is exempt from the 3-check wait, the backoff and the stalled rule**, and seeks only when off by more than 0.05 s paused or 0.25 s playing: a stall gather 1.15 s ahead and a host seek to 3000 during a stall both seek; play after a gather, play after pause, and a duration rev while playing make **no** seek
  - a change of the active rev reports at once
  - adapter `mediaId` differing from the timeline: **pause is the only action** (the old film must not play on), report `loaded: false`
  - `delayMs` 200: at a timeline paused at 12.0 the target is 12.0; while playing it is 0.2 ahead
  - report's `rev` is the **active** rev
  - simulation, 30 min, 300 ms seek cost, 0.2% clock drift, one 1 s stall per 2 min: within 0.1 s no later than 5 s after each stall; under 1 seek per minute
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**; rate is `1 + clamp(behind / 4, ±0.05)`
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): sync controller`

### Task 7: Video adapter in a real browser

**Files:** Create `lib/party/videoAdapter.ts`; Test `tests/party/rig/adapter.test.mjs`

**Interfaces — Produces:** `class VideoAdapter implements PlayerAdapter { constructor(o: { canChangeRate: boolean }); attach(el: HTMLVideoElement | null): void /* rebinds; safe to call repeatedly */; dispose(): void }`. `mediaId()` is parsed from the element's own `src` (`/api/stream?id=`), never passed in; no match is 0. `attach` sets `preload = 'auto'` and `preservesPitch`. `cannotPlay`: media error 3 or 4, or, with `setExpectsAudio(true)`, `webkitAudioDecodedByteCount` still 0 after the position has advanced 3 s unpaused; an unavailable counter means unknown, not `cannotPlay`.

- [ ] **Step 1: Rig tests** (esbuild bundles adapter, controller and queue into a blank page): position matches `screenPosition` within 0.03 s; controller pause lands within 0.05 s of target on screen; 20 random seeks end within 0.1 s; replacing the `<video>` element mid-play keeps working; throttled clip reports `stalled`; an MKV with AC3 sets `cannotPlay` after 3 s of playing; **AAC paused for 20 s does not**; a paused video reaches 2 s buffered by itself; `mediaId()` follows the `src`; rate changes are applied and reset
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): video adapter`

### Task 8: Socket server, beside the old one

**Files:** Create `lib/party/server.ts`; Modify `server.ts` (one call, plus `pingInterval`/`pingTimeout`); Test `tests/party/socket.test.ts`

**Interfaces — Produces:** `attachParty(io: Server, o: { durationOf(mediaId: number): number; now?(): number }): { rooms: Map<string, PartyRoom>; close(): void }`, everyone `home: true`. Acknowledged with `{ ok, error? }`: `party:ping` → `{ serverTime }`; `party:create` `{ mediaId, name, startPosition, createId }` → seat; `party:info`, `party:list`, `party:join` (or `error: 'pending'`), `party:resume` (errors `noRoom`, `noSeat`), `party:command` `{ commandId, command }`, `party:start`, `party:approve`, `party:decline`, `party:cancelJoin`, `party:handOver`, `party:leave`, `party:chat`; unacknowledged `party:report`. Pushed: `party:timeline|members|started|ended|message|joinRequested|joinCancelled|approved|declined|replaced`. Seat: `{ ok, code, token, memberId, snapshot, messages }`. `auth.protocol !== PROTOCOL` gets `error: 'update'`. Old events are untouched here.

- [ ] **Step 1: Tests** on real sockets: both members get the same timeline; `at` is 150-1000 ms ahead; killed transport then resume keeps seat and host; second socket with the token replaces the first; create or join while seated leaves the old seat; repeating `createId` returns the same room; knock approve at 20 s, decline, 30 s timeout, and pending knocks survive a host refresh; every event with `undefined`, `null`, a string and no callback leaves the server up; **silent blackhole through `startProxy`: member inactive by 3 s, `reconnecting` by 11 s**; chat limits; process exits by itself after `close()`; old `create-room`/`join-room` still work
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**; `durationOf` caches per file size and mtime, using async ffprobe started at create, started for a `media` command before it is applied, and 0 until known (stored runtimes are averages and would cut films short)
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Packaging check**: `npx tsc -p tsconfig.electron.json --outDir <temp>`; `NODE_PATH=<repo>/node_modules node -e "require('<temp>/lib/party/server.js')"`; no `.js` beside sources
- [ ] **Step 6: Commit** — `feat(party): socket server`

### Task 9: Browser session

**Files:** Create `lib/party/session.ts`; Test `tests/party/session.test.ts`

**Interfaces — Produces:**

```ts
export interface SessionState { connection: 'connecting' | 'online' | 'offline'; room: null | { code: string; memberId: string; mediaId: number; isHost: boolean; status: string }; members: PublicMember[]; messages: ChatMessage[]; requests: JoinRequest[]; pending: boolean; ended: null | 'ended' | 'noSeat' | 'replaced' | 'update' | 'declined' | 'timeout'; timeline: Timeline | null }
export interface ChatMessage { id: number; name: string; text: string; timestamp: number; isSystem?: boolean }
export class PartySession { constructor(o: { io(): Socket; storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; mono(): number; wall(): number });
  readonly queue: TimelineQueue; subscribe(fn: () => void): () => void; getState(): SessionState; serverNow(): number | null; mustPause(): boolean; socket(): Socket; tick(): void;
  create(mediaId: number, name: string, startPosition: number): Promise<Ack>; join(code: string, name: string): Promise<Ack>; resume(code: string): Promise<Ack>; info(code: string): Promise<Ack>; list(): Promise<Ack>;
  start(): void; command(c: Command): void; report(r: Omit<Report, 'rtt'>): void; chat(text: string): void; approve(id: string): void; decline(id: string): void; cancelJoin(): void; handOver(id: string): void; leave(): void }
export interface Ack { ok: boolean; error?: string; [k: string]: unknown }
export function getSession(): PartySession;
```

Key `vidlock_party` in `sessionStorage`. `mustPause`: ended; no seat; or disconnected over 10 s, **until the resume is acknowledged**. Ids come from `crypto.getRandomValues`.

- [ ] **Step 1: Tests** against `attachParty`
  - **no packet precedes `party:resume` after a reconnect**; reports are volatile; commands queue with their ids, older than 10 s are dropped, only the newest seek is kept; an unacknowledged command is resent after resume
  - blackhole: offline at 5 s without a timeline, engine force-closed, `mustPause` at 15 s, back in sync after return
  - clock reset on every reconnect, on `suspicious` and on `contradicts`; `visibilitychange`, `online` and a `mono` gap over 2000 ms re-ping without reset
  - **no seat (join page, pending knock) is never closed for lack of timelines**; after a reconnect the 5 s starts again at the resume reply
  - `noRoom` ends the party; `noSeat` sets `ended`, resets the queue and offers to join again; offline 11 min then back: never plays between reconnecting and that reply
  - sleep with `mono` frozen and `wall` +20 min: re-pings before any timeline is applied
  - server restarted: `ended`, token removed, no retries; `replaced`: no reconnection
  - **leave a room at rev 40, join one at rev 1**: timelines accepted, members, messages and requests cleared
  - 20 seeks in 500 ms send at most 3 including the last; acks time out at 8 s
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement**; `auth: { protocol: PROTOCOL }`, `reconnectionDelay: 300`, `reconnectionDelayMax: 3000`
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): browser session`

### Task 10: Switch over

**Files:** Rewrite `hooks/useWatchParty.ts`, `app/(main)/watch/[roomCode]/page.tsx`; Modify `app/(main)/join/[roomCode]/page.tsx`, `components/WatchParty/{WatchPartyModal,CreateRoomModal,ChatPanel,JoinRequestToast}.tsx`, `components/Player/{MediaPlayer.tsx,usePlayer.ts}`, `hooks/useVoiceChat.ts` (socket source), `server.ts` (remove old party code); Delete `lib/socket.ts`, `lib/socket.js`; Test `tests/party/rig/switch.test.mjs`

**Interfaces:** `MediaPlayer` prop `watchPartyMode: { isHost; adapter: VideoAdapter; playing: boolean; onCommand(c: Command): void; memberCount?; unreadCount?; isChatOpen?; onToggleChat? }` replaces `onPlay/onPause/onSeek/register*`. `useWatchParty()` is `useSyncExternalStore` over `getSession()`. The watch page owns one `SyncController`.

- [ ] **Step 1: Rig tests**
  - create, lobby, start, play through the real UI: both within 0.1 s; nobody misses the first 0.5 s
  - Space, arrows, scrubbing, media keys and PiP call `onCommand` for the host, do nothing for guests, and never move the video directly; button changes within 50 ms; two quick presses end as pressed
  - host refresh keeps the role; `/watch/CODE` without a seat goes to `/join/CODE`; works on `lanOrigin`
  - party mode never requests `/api/hls`: an AC3 MKV shows `This device can't play this file yet` and is not waited for; a two-audio file plays track 0 and the audio menu is hidden until plan 2
  - both play within 3 s of both being `loaded`
  - solo playback: play, seek, resume, audio switch and HLS fallback as before
  - speed control and direct/HLS switch are hidden in a party; chat and knock work; voice offers reach only the same room
  - an old client emitting `create-room`, `join-room` or `rejoin-room` gets `{ success: false, error: 'Update the TV app' }`
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement.** Solo code paths change only where the prop is read. Leave happens from the Leave button and in-app navigation handlers, never effect cleanup (StrictMode mounts twice).
- [ ] **Step 4: Run** — PASS; `grep -rnE "wp_|sync-tick|playback-event|member-ready" app components hooks lib/party server.ts` empty
- [ ] **Step 5: Commit** — `feat(party): switch PC client and server to the sync core`

### Task 11: Screens

**Files:** Modify `components/WatchParty/{WatchPartyModal,CreateRoomModal,ChatPanel,MembersList,SyncOverlay}.tsx`, `components/PosterCard.tsx`, `components/Player/MediaPlayer.tsx`, `app/(main)/watch/[roomCode]/page.tsx`, `app/(main)/api/local-ip/route.ts`; Create `lib/party/lan.ts`; Test `tests/party/lan.test.ts`, `tests/party/rig/screens.test.mjs`

**Interfaces:** `pickLanAddress(i: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string | null`, skipping `docker|br-|veth|virbr|vmnet|vEthernet|tun|tap|tailscale`.

- [ ] **Step 1: Tests**
  - `docker0 172.17.0.1, br-x 172.20.0.1, wlp0 192.168.1.97` gives `192.168.1.97`; none gives `null`
  - share link uses it, never `localhost`; Copy works on `lanOrigin` (fallback without `navigator.clipboard`)
  - half-watched title offers `Resume from 0:40` / `Start over`; only the host calls `PUT /api/watch-progress`
  - member dots for every status; `Continue now`, `Wait for everyone`, `Make host` are host-only and work
  - autoplay blocked: `Tap to join playback`, others not held, one tap syncs
  - `ended`, `replaced`, `update` show their own message and a way home
  - Next episode button in party mode for a series: room kept, everyone on the new file within 0.1 s, also with `/api/media` delayed 3 s for one member (nobody reports ready with the old file, and the old film is silent within 0.3 s)
  - delay setting -500..500 ms, step 50, key `vidlock_party_delay`
  - 10 s of party playback renders `MediaPlayer` fewer than 15 times (`window.__renders` with `?rig=1`): time and progress move to a subscribed component
- [ ] **Step 2: Run** — FAIL
- [ ] **Step 3: Implement** in the existing look
- [ ] **Step 4: Run** — PASS
- [ ] **Step 5: Commit** — `feat(party): party screens`

### Task 12: Reliability gate

**Files:** Create `tests/party/rig/reliability.test.mjs`, `tests/party/rig/soak.mjs`; Modify `docs/superpowers/plans/watch-party-baseline.md`

Error is `screenPosition` against the observed server timeline. A run whose `cpuLag` exceeds 100 ms is discarded and repeated, counted and reported; more than half discarded fails the scenario.

- [ ] **Step 1: Scenarios, 5 valid runs each, one failure fails the gate.** No retries of failures, no widened limits; a limit that cannot be met goes to the owner.
  - host presses nothing 30 s; pause (all stopped within 0.3 s of the press's `at`, and of each other within 0.1 s); seek (playing again within 2 s, 0.1 s after 5 s)
  - 50 random presses 50-800 ms apart: final state is the last press
  - blackhole 20 s for a guest, then the host: seat and role kept, in sync 8 s after return
  - host refresh; host gone for good: new host within 30-35 s, playback never stops
  - 60% throttled guest (**asserts a stall happened**): total stall waiting within 10 s per 60 s, others in sync
  - 100 ms each way; 2 s stalls every 15 s (asserted)
  - frozen page 60 s; simulated sleep; wall clock ±5 s and +1 h
  - duplicated tab; server restart; all members offline 12 s (playing 8 s after return, no press) and 2 min (all seats back, host resumes); knock approved after 20 s
  - end of movie with one shorter file: everyone stopped, no restart for 20 s
  - four members; a joiner mid-movie; second party without reload; guest on `lanOrigin`
- [ ] **Step 2: Run** `npm run test:party:rig`. Each cause is fixed in its module with a unit test.
- [ ] **Step 3: Soak** `node tests/party/rig/soak.mjs --minutes 30`: 3 members, 20 min clip, host seeks to 0 before the end, random drop, stall or command every 20-60 s. Pass: 95% of settled samples within 0.1 s; never over 1 s for longer than 5 s; no page error; server memory growth under 50 MB after 5 min; no ffmpeg process at all.
- [ ] **Step 4: Record** before/after in `watch-party-baseline.md`, with every failure met on the way.
- [ ] **Step 5: Everything, headless**: `npm run test:party`, `npm run test:party:rig`, both `tsc`, `npm run build` **inside `.rig/app`**, and, with `VIDLOCK_ROOT=$PWD/.rig/app`, `cd application/new-webos-tools && npm test`, whose `real-server.test.mjs` covers `npm run start` and the TV app's `index.html` from disk. All pass, nothing skipped, nothing left running.
- [ ] **Step 6: Commit** — `test(party): reliability gate`; then merge this branch into the existing `integration/watch-party` with `--no-ff` and repeat step 5 there.

Until plan 2: files a device cannot play directly are not available in parties. Until plan 3: no party on any TV. `main` stays as it is until plan 2 passes.

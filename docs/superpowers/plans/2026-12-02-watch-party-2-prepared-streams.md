# Watch party 2: prepared streams and server speed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Members whose device cannot play a file directly (or plays it badly, as Chrome does with MKV on slow links) watch a fixed HLS copy on movie time, prepared before or during the party, while the server stops blocking its event loop.

**Architecture:** A preparation module (`lib/prepare/`) turns a title into fMP4 HLS rungs on disk, one job at a time at low priority, with a ready edge. `server.ts` serves those files statically with ranges. The party room learns who needs which rung and audio track, unlocks Start by the spec's rule, and caps the timeline at the ready edge. The client plays prepared rungs through hls.js inside the existing `VideoAdapter`, so the controller is unchanged.

**Tech Stack:** Node 22, TypeScript, custom `server.ts` around Next.js 16 (read `node_modules/next/dist/docs/` before route work), Socket.IO 4, better-sqlite3, FFmpeg/ffprobe (`lib/ffmpeg.ts`), hls.js 1.6, node:test via `npm run test:party`, the rig in `tests/party/rig/`.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md` sections 6.6, 6.7, 6.9 (preparation progress), 11.9, 11.10. Section 11 overrides the rest. Plan 1 ledger: `.superpowers/sdd/2026-12-01-watch-party-1-sync-core/progress.md` (rulings 7.4, carries to plan 2).

## Global Constraints

- Prepared file: fixed HLS, fMP4 segments, starting at movie time 0; segment time equals movie time; seeking needs no new FFmpeg.
- Layout: `<data>/prepared/<mediaId>-<fingerprint>/` with `master.m3u8`, `original/`, `low/`, `audio-<n>/`, `state.json`; fingerprint = size + mtime + recipe version.
- Rungs: original copies H.264 8-bit video (cut at keyframes), otherwise encodes H.264 up to 1080p (GPU when `getDetectedGPU()` has one); low = 720p H.264, 2 s keyframes, 2 Mbps (built only when internet guests are allowed — plan 4 sets that flag; here it is a parameter); audio-N = AAC stereo, copied when already AAC stereo.
- One preparation at a time, low-priority process; interrupted work starts over; partial output is never used as complete.
- Needed = original rung + chosen audio tracks for home members on prepared streams (+ low when allowed). Everyone direct: nothing prepared, Start immediate.
- Start unlocks when, at the measured preparation speed, playback cannot catch up, and at least 2 minutes are ready. The lobby shows the estimated wait.
- While any member plays prepared: seeks stop at the ready edge; within 5 s of it the timeline pauses ("Preparing…") until 30 s more is ready. Nobody is marked catching up for this.
- A member/track/rung added mid-party starts its preparation; that member waits with a progress message; the room does not stop for them and that rung's edge does not apply until they play it.
- Series: the next episode is prepared after the current one finishes; "Next episode" follows the Start rule; gathering's 5 s starts once unlocked.
- Failure (disk full, broken file): direct members carry on, others are told.
- Disk: limit 50 GB default, least recently used removed first, never one in use; refuse to start below 10 GB free. Both are settings.
- `/api/hls` stays for solo playback; parties never use it.
- Ruling 7.4: in parties, Matroska files play prepared for every member (Chrome's MKV buffered ranges are unusable for party readiness). A home member plays direct only for MP4/WebM whose codecs the device reports playable.
- Each member picks their own audio track and subtitles; the timeline is shared.
- Repo rules: tracked `lib/*.js` twins are what Next resolves first. A task that changes a `lib/*.ts` with a tracked `.js` twin regenerates it with `npx tsc -p tsconfig.electron.json` and commits that twin only (other twins must show no diff). New code goes in `lib/prepare/` and `lib/media/`, whose `*.js` are gitignored like `lib/party/*.js`.
- Owner's order (2026-12-02): write all code first, test at the end. Each task: unit tests test-first, rig tests written and able to start; full rig, load and real-episode runs happen in Task 7.
- Tests never touch port 2886, `data/`, or the repo's `.next`; headless only; nothing left running; the real episode is used read-only via `PARTY_REAL_EPISODE` and its name never appears in the repo.

## Review Focus

1. A file renamed, replaced or touched while being prepared or played: the fingerprint changes; the running job stops; members on the old copy keep playing it until the title changes; the old directory is removed only when unused.
2. Disk fills during a job: the job fails cleanly (no half `state.json` marked complete), members are told, direct members continue, nothing loops retrying.
3. Server restart mid-preparation: the directory without a complete `state.json` is treated as absent and started over; complete ones are reused without re-encoding.
4. A seek beyond the ready edge by the host: clamped to the edge, everyone lands on the same frame, and play resumes when 30 s more is ready.
5. A member switching audio track mid-party: only that member's stream changes; they re-place on the timeline without moving anyone else.

Each line has its test in the owning task (marked RF1-RF5).

---

### Task 1: Server speed

**Files:**
- Create: `lib/media/probe.ts`, `tests/party/probe.test.ts`
- Modify: `lib/db.ts` (+ regenerated `lib/db.js`), `app/(main)/api/media/route.ts`, `app/(main)/api/audio-tracks/route.ts`, `app/(main)/api/subtitles/route.ts`, `app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route.ts`, `server.ts`

**Interfaces:**
- Produces: `probe(path: string): Promise<ProbeResult>` where `ProbeResult = { duration: number; container: string; video: { codec: string; profile: string; pixFmt: string; width: number; height: number; is10bit: boolean } | null; audio: { index: number; codec: string; channels: number; language: string | null; title: string | null }[]; subtitles: { index: number; codec: string; language: string | null; title: string | null }[] }`. Cached by `path + size + mtimeMs`; concurrent calls for one key share one ffprobe; failures are not cached; ffprobe via `execFile` with timeout 15 s, `windowsHide`.
- Produces: `keyframeBefore(path: string, t: number): Promise<number>` (async replacement for `findNearestKeyframeBefore`).
- Produces: `getMediaById(id)` as a single-row query with the same return shape.

- [ ] **Step 1: Tests** in `tests/party/probe.test.ts` with an ffmpeg-made 10 s clip (H.264 + two audio tracks, one subtitle) in a temp dir: fields as above; second call does not spawn (count via an injected `execFile`); `touch` of the file re-probes; 5 concurrent calls spawn once; a failing ffprobe rejects and the next call retries; `keyframeBefore(clip, 7.3)` returns a keyframe ≤ 7.3 within the clip's GOP. `getMediaById` equals the old full-scan result for every row of a seeded temp DB and runs one statement (spy on `db.prepare`).
- [ ] **Step 2: Run** `npx tsx --test tests/party/probe.test.ts` — FAIL.
- [ ] **Step 3: Implement** `lib/media/probe.ts`; switch the four routes from `execSync` to `probe()`/`keyframeBefore()`; `getMediaById` single row (and `getMediaByFilepath` likewise); regenerate `lib/db.js`. `grep -rn "execSync" app lib server.ts` must show nothing on request paths.
- [ ] **Step 4: Rig test written** (run in Task 7): `tests/party/rig/speed.test.mjs` — with a 40-file library, opening the library, a player and `/api/audio-tracks` for 10 titles while a party plays never delays a `party:*` ack by more than 50 ms (measured round trip vs. idle).
- [ ] **Step 5: Run** `npm run test:party`, both `tsc` — PASS. **Commit** `perf(server): async cached probing, single-row media lookup`.

### Task 2: Solo HLS fixes (spec 11.10)

**Files:** Modify `app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route.ts`, `components/Player/usePlayer.ts`, `server.ts`; Test `tests/party/hlsRoute.test.ts`, rig `tests/party/rig/solo-hls.test.mjs`

**Interfaces:** Produces `X-HLS-Actual-Start` on every playlist response, taken from the start the encoder really used (the keyframe), kept after FFmpeg exits (stored in the stream's dir as `start.txt`).

- [ ] **Step 1: Tests**: the header survives the encoder exiting (asked 21 s on a clip with 7 s GOP gives 14, also on the 2nd playlist fetch after exit); a finished stream's directory is removed 10 min after its last access even when FFmpeg already exited (inject the clock); solo player with an MKV/AC3 clip asked to resume at 21 s shows time 21.0 ± 0.1 and subtitle cue timing within 0.1 s (rig, written now, run in Task 7).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement**: client maps element time to movie time with the actual start (seek bar, subtitles, progress save); purge sweeps finished dirs by last access. **Step 4: Run** — PASS. **Commit** `fix(player): solo HLS keeps its real start, finished streams are purged`.

### Task 3: Preparation engine

**Files:** Create `lib/prepare/{recipe,store,job,queue}.ts`; Test `tests/party/prepare.test.ts`

**Interfaces:**
- `recipeFor(p: ProbeResult, o: { gpu: GPUCapability; low: boolean; audio: number[] }): Rung[]` with `Rung = { name: 'original' | 'low' | \`audio-${number}\`; args: string[]; copy: boolean }`; `RECIPE_VERSION = 1`.
- `store`: `dirOf(mediaId: number, fp: string): string`; `fingerprint(st: fs.Stats): string`; `readState(dir): PrepState | null` where `PrepState = { recipe: number; complete: Record<string, boolean>; readyEdge: Record<string, number>; duration: number; startedAt: number; speed: number /* movie s per wall s */ }`; `ensureSpace(bytesNeeded: number): Promise<void>` evicting LRU (by `lastUsed` touched on segment serve), never a dir marked in use, rejecting `DiskFull` when free would drop under the minimum.
- `PrepQueue`: `need(mediaId: number, rungs: string[], opts): PrepHandle` where `PrepHandle = { status(): { state: 'queued' | 'running' | 'ready' | 'failed'; edge: Record<string, number>; speed: number; eta: number | null; error?: string }; onChange(fn): () => void; release(): void }`; one job at a time; jobs ordered by request time, the current party's rungs before "prepare beforehand" and next-episode jobs; `release` of the last holder of a queued job drops it; a running job keeps going unless the fingerprint changed.
- Job: `spawn(FFMPEG, args)` with `os.setPriority(child.pid, 19)` (Windows: `PRIORITY_LOW`), `-f hls -hls_segment_type fmp4 -hls_time 4 -hls_playlist_type event -start_number 0`, writing to `<rung>/`; the ready edge advances from `-progress pipe:1` `out_time_ms` after a segment file is closed (only segments listed in the playlist count); `complete` written atomically (`state.json.tmp` then rename) only after FFmpeg exits 0 and the playlist ends with `#EXT-X-ENDLIST`; `master.m3u8` lists video rungs and audio groups.

- Settings: `prepare_disk_limit_gb` (50) and `prepare_min_free_gb` (10), stored and served where `/api/config` keeps settings, editable on the settings page.

- [ ] **Step 1: Tests** with real ffmpeg on 20 s clips: H.264 8-bit copies (no `libx264` in args); HEVC/10-bit encodes (`-c:v libx264` or the GPU encoder, `-vf scale=-2:min(1080\,ih)`); AAC stereo copies, AC3 5.1 → `aac -ac 2`; segment `n` starts at `4n` s (ffprobe of `original/seg_3.m4s` start time 12.0 ± 0.05) — movie time 0 based; edge never ahead of a closed listed segment; kill mid-job → `readState` reports incomplete and the next `need` starts over (RF3); fingerprint change mid-job stops it and leaves the old complete dir untouched (RF1); `ensureSpace` evicts least recently used, skips in-use, throws `DiskFull` at the minimum (inject `statfs`), and a job hitting `ENOSPC` fails with `state:'failed'` and no `complete` flag (RF2); two `need` calls for different titles run one after the other; `release` drops a queued job.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Commit** `feat(prepare): HLS rungs on movie time, one at a time, with a ready edge`.

### Task 4: Serving prepared files

**Files:** Modify `server.ts`; Create `lib/prepare/serve.ts`; Test `tests/party/prepareServe.test.ts`

**Interfaces:** `servePrepared(req, res): boolean` mounted before Next for `GET|HEAD /prepared/<mediaId>-<fp>/<path>`; only names matching `^(master\.m3u8|(original|low|audio-\d+)/(index\.m3u8|init\.mp4|seg_\d+\.m4s))$`; `Range` → 206 with correct `Content-Range`; `Cache-Control: no-cache` for playlists, `max-age=31536000, immutable` for segments of a complete rung, `no-cache` otherwise; touches `lastUsed`; a segment beyond the ready edge → 404; playlists of an incomplete rung are served as written (EVENT type). CORS like the API (TV file origin), through the existing `tv-cors.cjs` rules.

- [ ] **Step 1: Tests**: 200/206/416 cases; `..`, encoded `%2e%2e`, absolute and backslash paths → 404 without touching the disk outside `<data>/prepared`; unknown fingerprint → 404; segment past the edge → 404; HEAD has no body; served bytes equal the file; `OPTIONS` from origin `null` gets the TV CORS headers.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Commit** `feat(prepare): static serving with ranges for prepared rungs`.

### Task 5: The party and preparation

**Files:** Modify `lib/party/{protocol,room,server,gathering}.ts`; Create `lib/party/prepared.ts`; Test `tests/party/prepared.test.ts`, additions to `tests/party/room.test.ts`, `tests/party/server.test.ts`

**Interfaces:**
- Report gains `plays: 'direct' | 'prepared'` and `audio: number`; `PROTOCOL` becomes 3 (old TV app gets "Update the TV app").
- Join/resume gains `canDirect: boolean` (client decides: not Matroska, `canPlayType` of container+codecs from `probe` via `/api/media-info`).
- Public room state gains `prep: { state: 'none' | 'preparing' | 'ready' | 'failed'; percent: number; eta: number | null; error?: string } | null`, and per member `waiting: 'prepare' | null`.
- Timeline: unchanged shape; the room clamps `seek.to` to `edge - 1` and appends a pause step with `intent: 'play'` and `gathering: 'prepare'` when playing position reaches `edge - 5`, then a play step when the edge passes `position + 30` (or the rung is complete).
- `prepared.ts`: `planFor(room): { mediaId: number; rungs: string[] }` (union over members on prepared of `original` + `audio-<n>`; `low` when `room.allowInternet` — false until plan 4); `startUnlocked(status, duration, now): { ok: boolean; etaSec: number | null }` — ok when complete, or `ready ≥ 120 s` and `speed > 1` with `(duration - edge) / (speed - 1) ≤ edge - position(at start=0)`, i.e. playback cannot catch up.

- [ ] **Step 1: Tests**: everyone `canDirect` → `prep` null and Start immediate; one MKV member → queue gets `original`+`audio-0`, Start disabled with an ETA until unlock (fake queue with scripted speed: unlock exactly when the rule says, never before 120 s ready); host seek past the edge lands at `edge - 1` for all (RF4); playing reaches `edge - 5` → paused with `gathering:'prepare'`, nobody catching up, play resumes when `edge ≥ position + 30`; a member joining mid-party who needs prepared waits (`waiting:'prepare'`) while the room keeps playing and the edge does not cap the room until they report `plays:'prepared'`; audio change by one member starts `audio-<n>` for them only and the room's timeline is untouched (RF5); failure → `prep.state:'failed'`, direct members keep playing, prepared members get the notice; series: after the current title completes, the next episode is queued; next-episode Start follows `startUnlocked`, and gathering's 5 s starts once unlocked; the media switching releases the old handle.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:party` — PASS. **Commit** `feat(party): preparation needed by members, start rule, ready edge`.

### Task 6: Client: prepared playback, audio per member, screens

**Files:** Modify `lib/party/videoAdapter.ts`, `hooks/usePartyPlayer.ts`, `components/Player/{MediaPlayer.tsx,usePartyControls.ts}`, `components/WatchParty/{CreateRoomModal,WatchPartyModal,SyncOverlay,MembersList}.tsx`, `app/(main)/watch/[roomCode]/page.tsx`, the detail page's actions (`app/(main)/media/[id]` or where "Play" lives), `app/(main)/api/media-info/route.ts`; Create `lib/party/streams.ts`, `app/(main)/api/prepare/route.ts`; Test `tests/party/streams.test.ts`, `tests/party/videoAdapter.test.ts`, rig `tests/party/rig/prepared.test.mjs`

**Interfaces:**
- `streams.ts`: `chooseStream(info: { container: string; video: string; audio: string[] }, can: (mime: string) => string, inParty: boolean): 'direct' | 'prepared'` (Matroska in a party → prepared; mp4/webm with `canPlayType` "probably"/"maybe" for video+audio → direct).
- `VideoAdapter.attach(el, { src, kind: 'direct' | 'hls', audio })`: for `hls` it owns an hls.js instance (`maxBufferLength 30`, `backBufferLength 30`, `startPosition -1`, native HLS only where `Hls.isSupported()` is false); `loaded/buffered/isBuffered/progress/failed/cannotPlay` derive from hls.js events and `video.buffered` as today; fatal network errors follow the existing retry schedule; `MEDIA_ERROR` once `recoverMediaError()`, twice → `cannotPlay`. Audio track switch on HLS uses `hls.audioTrack` (prepared audio groups); on direct it is not offered.
- `POST /api/prepare { mediaId }` queues "prepare beforehand" (detail page button "Prepare for watch party", shows progress from `GET /api/prepare?mediaId=`).
- Lobby and side panel show `prep` (percent, ETA, "Preparing…" overlay at the edge, failure text); member dot shows "preparing" for `waiting:'prepare'`.

- [ ] **Step 1: Tests**: `chooseStream` table (mkv/hevc/ac3 in party → prepared; mp4 h264/aac → direct; mp4 when `canPlayType` "" → prepared; solo is never decided here); adapter with a fake hls.js: reports through loading, a fatal network error retried on schedule, media error recovered once then `cannotPlay`, `dispose` destroys hls.js, a src change aborts the old instance; rig (written now, run in Task 7): a party with one direct (mp4) and one prepared (mkv) member stays within 0.1 s on screen for 3 min; an audio-track change by the guest leaves the host untouched; the host's seek past the edge clamps; the "Preparing…" overlay appears and clears.
- [ ] **Step 2: Run** unit — FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:party`, both `tsc`, eslint on changed files — PASS. **Commit** `feat(party): prepared streams in the player, own audio track, preparation on screen`.

### Task 7: Test everything (owner: test at the end)

**Files:** Modify `docs/superpowers/plans/watch-party-baseline.md`

- [ ] **Step 1:** `npm run test:party`; both `tsc`; full rig (`npm run test:party:rig` in the background, per file if needed) including plan 1's switch/screens/reliability and plan 2's speed/solo-hls/prepared tests; with `PARTY_REAL_EPISODE` set: a party where the MKV episode plays prepared for both members, 10 seeks within the edge then play: median/p95/worst by `currentTime`, and the far-seek readiness that ruling 7.4 measured (target: playable within 2 s at 20 Mbps).
- [ ] **Step 2:** Each failure: cause first (systematic debugging), fixed in its module with a unit test; no widened limits without the owner.
- [ ] **Step 3:** Record numbers in the baseline document. **Commit** `test(party): plan 2 measured`.

# Watch party 2: prepared streams and server speed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Members whose device cannot play a file directly (or plays it badly, as Chrome does with MKV on slow links) watch a fixed HLS copy on movie time, prepared before or during the party, while the server stops blocking its event loop.

**Architecture:** A preparation module (`lib/prepare/`) turns a title into fMP4 HLS rungs on disk. It runs one FFmpeg per title with one output per rung, at low priority, and has a ready edge per rung. `server.ts` serves those files statically with ranges. The party room learns who plays which rung and audio track, unlocks Start by the spec's rule, and caps the timeline at the edge of the rungs actually played. The client plays prepared rungs through hls.js, behind a source abstraction inside `VideoAdapter`. The controller is unchanged.

**Tech Stack:** Node 22, TypeScript, custom `server.ts` around Next.js 16 (read `node_modules/next/dist/docs/` before route work), Socket.IO 4, better-sqlite3, FFmpeg 7.0.2 / ffprobe 4.0.2 from `lib/ffmpeg.ts` (`FFMPEG`, `FFPROBE`; tests use these, not the system ffmpeg), hls.js 1.6, node:test via `npm run test:party`, the rig in `tests/party/rig/`.

**Spec:** `docs/superpowers/specs/2026-12-01-watch-party-sync-design.md` sections 6.6, 6.7, 6.9 (preparation progress), 11.9, 11.10. Section 11 overrides the rest (start waits are 15 s, 11.1). Plan 1 ledger: `.superpowers/sdd/2026-12-01-watch-party-1-sync-core/progress.md` (ruling 7.4 carries to plan 2). Review decisions: `.superpowers/sdd/plans-2-4/plan-2-review-decisions.md`.

## Global Constraints

- **Prepared file and movie time.** A prepared file is fixed HLS with fMP4 segments, and seeking needs no new FFmpeg.
  - Movie time = source timestamp − format `start_time`. This is what Chrome shows for direct play; the rig checks it.
  - hls.js maps the first video `tfdt` to playlist time 0 and ignores edit lists and composition offsets. So every output of a job gets `-output_ts_offset 1`, which keeps the source's A/V relation (verified). The job then stores `offset = tfdt(original/seg_0) − 1` in `state.json`.
  - Players map `movie = element time + offset` both ways.
  - Copied video is cut at keyframes, so segments are not 4 s apart. Each segment's first pts equals the sum of the EXTINFs before it, within 1 frame.
- **Layout.** `<prepared>/<mediaId>-<fingerprint>/` holds `original/`, `low/`, `audio-<n>/`, `state.json`; each rung has `index.m3u8`, `init.mp4`, `seg_<n>.m4s`.
  - `<prepared>` = setting `prepare_dir`, default `<data>/prepared`.
  - fingerprint = size + mtime + `RECIPE_VERSION`.
  - The master playlist is generated per request (per member), not stored.
- **Rungs.**
  - **original:** copies H.264 only when it is 8-bit 4:2:0 (`yuv420p`/`yuvj420p`) at profile High or lower. Otherwise it encodes H.264 up to 1080p, always `format=yuv420p -profile:v high -level 4.1`, with keyframes every 4 s, on the GPU when `getDetectedGPU()` has one.
  - **low:** 720p H.264, 2 s keyframes, 2 Mbps. Built only when internet guests are allowed; plan 4 sets that flag, here it is a parameter.
  - **audio-N:** AAC stereo, copied when already AAC stereo (HE-AAC included).
- **One FFmpeg per title.** It produces all needed rungs as separate outputs; one job runs at a time, so never two video encodes. An audio-only job added mid-party may run beside it.
  - Priority: below normal. Windows: `os.constants.priority.PRIORITY_BELOW_NORMAL`. Linux/mac: spawn through `nice -n 10` when `nice` exists, else `os.setPriority(pid, 10)`.
  - Interrupted rungs start over, and partial output is never used as complete.
- **Ready edge.** A rung's edge = sum of the EXTINFs in its playlist (segments written with `-hls_flags temp_file`, so a listed segment is complete).
  - The room uses `served edge = edge − targetDuration − 1 s`, so a client's playlist, reloaded once per target duration, already lists it.
  - Room edge = min of the served edges of the rungs that members playing prepared actually play (`original` or `low`, plus each one's `audio-<n>`).
- **Needed.** Original rung + chosen audio tracks of home members on prepared (+ low when allowed). If everyone plays direct, nothing is prepared and Start is immediate.
- **Start rule.** With E = room edge, p = start position, D = duration, s = speed (movie s per wall s over the last 60 s × 0.8), m = 5 s:
  - Unlocked when every needed rung is complete, or when `E − p ≥ 120 && (D − E)/s ≤ (D − p) − m`.
  - `eta = max((120 − (E − p))/s, (D − E)/s − (D − p − m), 0)` s. The lobby shows it.
- **Edge cap.** While any member plays prepared, seeks stop at the room edge − 1. Within 5 s of it the room pauses (`prep.holding`, "Preparing…") until the edge passes position + 30 s or the rungs are complete. Nobody is marked catching up for this.
- **Mid-party additions.** A member, track or rung added mid-party starts its preparation. That member waits with a progress message and starts by the start rule with p = room position + 15 s (the load allowance). The room does not stop for them, and their rungs' edges apply only once they report playing them.
- **Series.** The next episode is prepared after the current one's preparation completes. "Next episode" follows the start rule, and the 15 s start wait (11.1) begins only once it is unlocked.
- **Failure** (disk full, broken file): direct members carry on, the others are told.
- **Disk.**
  - Limit 50 GB by default; least recently used removed first, never one in use. Refuse to start when free space would fall below 10 GB.
  - All three are settings: `prepare_disk_limit_gb`, `prepare_min_free_gb`, `prepare_dir`.
  - Size estimate per rung: copy = source size, encode = 8 Mbps × duration, low = 2.2 Mbps × duration, audio = 128 kbps × duration.
- **/api/hls** stays for solo playback; parties never use it.
- **Who plays what.**
  - Ruling 7.4: in parties, Matroska plays prepared for every member, decided by the server.
  - A home member plays direct only for MP4/WebM whose codecs the device reports playable, and only with the first audio track. Choosing another track moves that member to prepared.
  - Each member picks their own audio track and subtitles; the timeline is shared.
- **Singletons.** `PrepQueue` and the probe cache are `globalThis` singletons (the `lib/gpu-detect.ts` pattern), because Next bundles its own copy of `lib/` modules.
- **Repo rules.**
  - Tracked `lib/*.js` twins are what Next resolves first. A task that changes a `lib/*.ts` with a tracked `.js` twin regenerates it with `npx tsc -p tsconfig.electron.json` and commits that twin only; other twins must show no diff.
  - New code goes in `lib/prepare/` and `lib/media/`. Task 1 adds `/lib/media/*.js` and `/lib/prepare/*.js` to `.gitignore` and to the `clean:party` script, because that `tsc` emits all of `lib/**`.
- **Owner's order** (2026-12-02): write all code first, test at the end. Each task writes unit tests test-first and rig tests that are able to start; full rig, load and real-episode runs happen in Task 7. Nothing merges to `main` before Task 7 passes and the owner agrees (11.9).
- **Test hygiene.** Tests never touch port 2886, `data/`, or the repo's `.next`; headless only; nothing left running. The real episode is used read-only via `PARTY_REAL_EPISODE`, and its name never appears in the repo.

## Review Focus

1. A file renamed, replaced or touched while being prepared or played:
   - The fingerprint changes (stat checked every 10 s while a job runs) and the running job stops.
   - Members on a complete old copy keep playing it until the title changes; on an incomplete one they get the failure notice and preparation restarts on the new fingerprint.
   - The old directory is served while in use and removed only when unused.
2. Disk fills during a job: the job fails cleanly (no rung marked complete), members are told, direct members continue, and nothing loops retrying.
3. Server restart mid-preparation: incomplete rungs are treated as absent and started over; complete ones are reused without re-encoding.
4. A seek beyond the edge by the host: clamped to room edge − 1. Everyone lands on the same frame, nobody's hls.js jumps or stalls (served edge lag, I2), and play resumes when 30 s more is ready.
5. A member switching audio track mid-party: only that member's source changes; they re-place on the timeline without moving anyone else.
6. Mixed direct and prepared members show the same frame, judged by `requestVideoFrameCallback` `mediaTime` or the picture, never by `currentTime`. Clips: a 25 fps B-frame clip, and one whose video starts after its audio.
7. Start rule: an encode slower than real time unlocks before completion when the rule allows; a resume position shifts the thresholds; the ETA counts down steadily.

Each line has its test in the owning task (marked RF1-RF7). Further risks are tests in their tasks:
- exactly one video job across Next and the server (Task 3);
- 8-bit 4:2:0 High ≤ 4.1 output (Task 3);
- Windows rename and delete while serving (Tasks 3, 4);
- a title change between MKV and MP4 recomputing who plays prepared (Task 5).

---

### Task 1: Server speed

**Files:**
- Create: `lib/media/probe.ts`, `tests/party/probe.test.ts`
- Modify: `lib/db.ts` (+ regenerated `lib/db.js`), `app/(main)/api/media/route.ts`, `app/(main)/api/audio-tracks/route.ts`, `app/(main)/api/subtitles/route.ts`, `app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route.ts`, `app/(main)/api/media-info/route.ts`, `server.ts`, `.gitignore`, `package.json` (`clean:party` also cleans `lib/media`, `lib/prepare`)

**Interfaces:**
- Produces `probe(path: string): Promise<ProbeResult>`, where:
  ```ts
  ProbeResult = {
    duration: number; startTime: number; container: string;
    video: { codec: string; profile: string; level: number; pixFmt: string;
             width: number; height: number; is10bit: boolean; firstPts: number } | null;
    audio: { index: number; codec: string; profile: string; channels: number;
             language: string | null; title: string | null }[];
    subtitles: { index: number; codec: string; language: string | null; title: string | null }[];
  }
  ```
  - Cached by `path + size + mtimeMs` in a `globalThis` map.
  - Concurrent calls for one key share one ffprobe; failures are not cached.
  - ffprobe runs via `execFile` with timeout 15 s and `windowsHide`.
- Produces `keyframeBefore(path: string, t: number): Promise<number>`, the async replacement for `findNearestKeyframeBefore`. It is used for UI hints only; Task 2 measures the real start.
- Produces `codecString(p: ProbeResult, audioIndex: number): { video: string; audio: string }`, giving RFC 6381 strings (e.g. `avc1.640028`, `mp4a.40.2` / `mp4a.40.5`).
- Produces `getMediaById(id)` as a single-row query with the same return shape (`available` computed as before); `getMediaByFilepath` likewise.

- [ ] **Step 1: Tests** in `tests/party/probe.test.ts`, with an ffmpeg-made 10 s clip (H.264 + two audio tracks, one subtitle) in a temp dir:
  - All fields as above.
  - A second call does not spawn (count via an injected `execFile`).
  - `touch` of the file re-probes.
  - 5 concurrent calls spawn once.
  - A failing ffprobe rejects, and the next call retries.
  - `keyframeBefore(clip, 7.3)` returns a keyframe ≤ 7.3 within the clip's GOP.
  - `codecString` of the clip is `avc1.64xxxx` / `mp4a.40.2`.
  - `getMediaById` equals the old full-scan result for every row of a seeded temp DB and runs one statement (spy on `db.prepare`).
- [ ] **Step 2: Run** `npx tsx --test tests/party/probe.test.ts` — FAIL.
- [ ] **Step 3: Implement** `lib/media/probe.ts`.
  - Switch the four routes from `execSync` to `probe()`/`keyframeBefore()`.
  - `/api/media-info` returns its old fields plus `{ container, video: string, audio: string[] }` from `codecString` (one entry per audio track).
  - `getMediaById`/`getMediaByFilepath` become single-row queries; regenerate `lib/db.js`.
  - Add the `.gitignore` lines and extend the clean script.
  - Checks:
    - `grep -rn "execSync" app lib server.ts` shows nothing on request paths;
    - `grep -n "console.log" lib/party/server.ts` shows only create, end and host-change lines (6.7: no per-tick logs).
- [ ] **Step 4: Rig test written** (run in Task 7): `tests/party/rig/speed.test.mjs`. With a 40-file library, opening the library, a player and `/api/audio-tracks` for 10 titles while a party plays never delays a `party:*` ack by more than 50 ms (measured round trip vs. idle).
- [ ] **Step 5: Run** `npm run test:party`, both `tsc` — PASS. **Commit** `perf(server): async cached probing, single-row media lookup`.

### Task 2: Solo HLS fixes (spec 11.10)

**Files:** Modify `app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route.ts`, `components/Player/usePlayer.ts`, `server.ts`; Test `tests/party/hlsRoute.test.ts`, rig `tests/party/rig/solo-hls.test.mjs`

**Interfaces:**
- The segmenter gets `-copyts` and the output options `-muxdelay 0 -muxpreload 0`.
- When `seg0.ts` appears, its video `start_time` is probed once and written to `start.txt` in the stream's directory. Measured: asked 21 s on a B-frame clip with a 7 s GOP gives 14.000, also when 21 is a keyframe.
- Every playlist response carries `X-HLS-Actual-Start` from `start.txt`, also after FFmpeg exits. The keyframe probe is never used for it.
- Finished streams: the last access per directory is kept apart from `activeTranscodes`. The sweep removes any stream dir 10 min after its last access, running or exited.

- [ ] **Step 1: Tests**:
  - On a clip with B-frames (`-bf 2`) and a 7 s GOP, asked 21 s gives a header of 14, also on the 2nd playlist fetch after FFmpeg exited.
  - A finished stream's directory is removed 10 min after its last access even when FFmpeg already exited (inject the clock).
  - Rig, written now and run in Task 7: the solo player with an MKV/AC3 clip asked to resume at 21 s shows time 21.0 ± 0.1, and subtitle cue timing is within 0.1 s.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** The client maps element time to movie time with the header's start (seek bar, subtitles, progress save).
- [ ] **Step 4: Run** — PASS. **Commit** `fix(player): solo HLS keeps its real start, finished streams are purged`.

### Task 3: Preparation engine

**Files:** Create `lib/prepare/{recipe,store,job,queue}.ts`; Modify `app/(main)/api/config/route.ts`, `app/(main)/settings/page.tsx`; Test `tests/party/prepare.test.ts`

**Interfaces:**
- **recipe:** `recipeFor(p: ProbeResult, o: { gpu: GPUCapability; rungs: RungName[] }): { args: string[]; outputs: Record<RungName, { copy: boolean }> }`.
  - One FFmpeg command with one hls output per rung; `RungName = 'original' | 'low' | \`audio-${number}\``; `RECIPE_VERSION = 1`.
  - Every output gets `-output_ts_offset 1 -f hls -hls_segment_type fmp4 -hls_time 4 -hls_playlist_type event -hls_flags temp_file -start_number 0 -hls_fmp4_init_filename init.mp4 -hls_segment_filename <rung>/seg_%d.m4s <rung>/index.m3u8`.
  - original copy: `-map 0:v:0 -c:v copy`.
  - original encode, CPU: `-c:v libx264 -preset veryfast -vf scale=-2:'min(1080,ih)',format=yuv420p -profile:v high -level 4.1 -force_key_frames expr:gte(t,n_forced*4)`.
  - original encode, GPU: the hwaccel/filter/encoder branches moved out of the hls route's `buildHlsArgs` into `lib/media/encode.ts` and shared by both. VAAPI uses `scale_vaapi=…:format=nv12`; NVENC adds `-forced-idr 1`.
  - low: the same as the encode with 720 and `n_forced*2`, `-b:v 2M -maxrate 2M -bufsize 4M`.
  - audio-N: `-map 0:a:N -c:a copy` when AAC with 2 channels, else `-c:a aac -ac 2 -b:a 128k`.
- **store:**
  - `dirOf(mediaId: number, fp: string): string`; `fingerprint(st: fs.Stats): string`; `readState(dir): PrepState | null`, where:
    ```ts
    PrepState = {
      recipe: number; duration: number; offset: number; startedAt: number;
      complete: Record<string, boolean>;
      edge: Record<string, number>; targetDuration: Record<string, number>;
    }
    ```
  - `state.json` is written atomically (`state.json.tmp`, then rename).
  - `lastUsed` lives in memory and is persisted once a minute to `<prepared>/used.json`, never in `state.json`.
  - `estimate(p: ProbeResult, rungs): number` uses the size estimates in Global Constraints.
  - `ensureSpace(bytes: number): Promise<void>` runs inside the queue, serialized with `need()`. It evicts LRU with `fs.promises.rm`, never a directory that is in use (held by a handle, a running job, or served in the last 60 s). EBUSY/EPERM leave the directory for the next pass. It rejects `DiskFull` when free space would drop under `prepare_min_free_gb`.
- **PrepQueue** (`globalThis.__prepQueue`): `need(mediaId: number, rungs: RungName[], o: { priority: 'party' | 'ahead' | 'next' }): PrepHandle`, where:
  ```ts
  PrepHandle = {
    status(): {
      state: 'queued' | 'running' | 'ready' | 'failed';
      edge: Record<string, number>; targetDuration: Record<string, number>;
      complete: Record<string, boolean>;
      offset: number; speed: number; duration: number; error?: string;
    };
    onChange(fn): () => void;
    release(): void;
  }
  ```
  - Jobs run one at a time. A rung missing from the running video job for the same title starts as an audio-only job beside it, or joins the next job when it is a video rung.
  - Order: priority `party` before `ahead` before `next`, then request time.
  - `release` by the last holder of a queued job drops it. A running job keeps going unless the fingerprint changed (stat every 10 s).
  - `speed` = movie seconds added per wall second over the last 60 s.
- **job:** `spawn(...)` with priority as in Global Constraints and `windowsHide`.
  - The first job waits for `detectBestEncoder()` (started at boot, not awaited there) for up to 10 s.
  - Each rung's edge is read from its playlist on every change (polled every 1 s, async), and the rung's `targetDuration` from `#EXT-X-TARGETDURATION`.
  - `offset` is read from `original/seg_0.m4s` (`tfdt` / timescale − 1) once it is listed.
  - `complete[rung]` is set only after FFmpeg exits 0 and the playlist ends with `#EXT-X-ENDLIST`.
- **Settings:** `prepare_disk_limit_gb` (50), `prepare_min_free_gb` (10), `prepare_dir` (`<data>/prepared`). Read and written through `getConfig`/`setConfig`, added to both GET and POST of `/api/config`, editable on the settings page.

- [ ] **Step 1: Tests** with real ffmpeg on 20 s clips:
  - **Copy and encode choices:**
    - H.264 8-bit 4:2:0 High copies (no `libx264` in args);
    - H.264 4:2:2 8-bit, HEVC and 10-bit encode, and the output's ffprobe is `High`, `yuv420p`, level ≤ 41;
    - AAC stereo copies, AC3 5.1 → `aac -ac 2`;
    - one spawn per title with all needed rungs as outputs.
  - **Movie time:**
    - every listed segment's first pts equals the sum of the EXTINFs before it ± 1 frame, for the copy (7 s GOP, B-frames) and the encode;
    - `offset` maps the first displayed video frame to its source movie time ± 1 frame;
    - audio-vs-video equals the source ± 1 frame;
    - all of this on a clip starting at 0, one whose video starts 1.5 s after its audio, and one starting at 10 s.
  - **Edge:**
    - the edge never covers an unlisted or `.tmp` segment;
    - kill mid-job → `readState` reports the rungs incomplete and the next `need` starts them over (RF3);
    - a fingerprint change mid-job stops it and leaves the old complete dir untouched and servable (RF1).
  - **Disk:**
    - `ensureSpace` evicts least recently used, skips in-use, and throws `DiskFull` at the minimum (inject `statfs`);
    - a job hitting `ENOSPC` fails with `state:'failed'` and no `complete` flag, and is not retried (RF2);
    - removal hitting EBUSY leaves the dir for later (inject `rm`).
  - **Queue:**
    - two `need` calls for different titles run one after the other;
    - an `audio-1` need during a running video job runs beside it, and a second video need waits;
    - `release` drops a queued job;
    - importing the queue module twice (fresh module cache) yields the same instance.
  - **Priority:** the spawn goes through `nice -n 10` on Linux when available; Windows uses `PRIORITY_BELOW_NORMAL` (inject `platform`).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Commit** `feat(prepare): HLS rungs on movie time, one job per title, with ready edges`.

### Task 4: Serving prepared files

**Files:** Modify `server.ts`, `tv-cors.cjs`; Create `lib/prepare/serve.ts`; Test `tests/party/prepareServe.test.ts`

**Interfaces:**
- `servePrepared(req, res): boolean`, mounted after the `tv-cors.cjs` call and before Next, for `GET|HEAD /prepared/<mediaId>-<fp>/<path>`.
- **Allowed names:** only `^(master\.m3u8|(original|low|audio-\d+)/(index\.m3u8|init\.mp4|seg_\d+\.m4s))$`.
- **master.m3u8:** generated per request from `?rung=original|low&audio=<n>`. It lists that one video rung, with `CODECS` from `codecString` and `AUDIO="a"`, and that one audio rendition. If the audio rung has no listed segment yet → 404.
- **Playlists:** read whole into memory (no open handle while FFmpeg renames). An incomplete rung's playlist is served as written (EVENT type).
- **Range:** `Range` → 206 with a correct `Content-Range`.
- **Cache-Control:** `no-cache` for playlists, `max-age=31536000, immutable` for listed segments and `init.mp4`.
- **Other rules:** a segment not yet listed → 404. Serving touches `lastUsed` and the "served in the last 60 s" mark. A fingerprint is known when its directory has a `state.json`, current or old.
- **CORS:** `tv-cors.cjs` adds `^\/prepared\/` to its readable rule (GET, HEAD).

- [ ] **Step 1: Tests**:
  - 200/206/416 cases.
  - `..`, encoded `%2e%2e`, absolute and backslash paths → 404 without touching the disk outside `<prepared>`.
  - Unknown fingerprint → 404; an old fingerprint still on disk → 200.
  - An unlisted segment → 404.
  - HEAD has no body; served bytes equal the file.
  - The master for `rung=original&audio=1` lists exactly those two, with codec strings.
  - `OPTIONS` and `GET` from origin `null` get the TV CORS headers.
  - A playlist replaced by rename while being served returns either the old or the new full text.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Commit** `feat(prepare): static serving with ranges for prepared rungs`.

### Task 5: The party and preparation

**Files:** Modify `lib/party/{protocol,room,server}.ts`, `server.ts` (deps: `prepQueue`, `probe`, `nextEpisodeOf`), `lib/db.ts` (+ `lib/db.js`: `getNextEpisode(mediaId)`, moved from `app/(main)/api/next-episode/route.ts`, which then calls it); Create `lib/party/prepared.ts`; Test `tests/party/prepared.test.ts`, additions to `tests/party/room.test.ts`, `tests/party/server.test.ts`

**Interfaces:**
- **Report** gains `plays: 'direct' | 'prepared'`, `audio: number` and `canDirect: boolean`, all for `report.mediaId`.
  - `take()` validates them; the defaults are `'prepared'`, `0`, `false`.
  - The server overrides `canDirect` to false for Matroska (ruling 7.4, from `probe`).
  - `PROTOCOL` becomes 3. Old clients get `update`, and the web "update" screen offers a reload.
- **Public room state** gains:
  - `prep: { state: 'none' | 'preparing' | 'ready' | 'failed'; percent: number; eta: number | null; holding: boolean; error?: string } | null`;
  - per member, `waiting: 'prepare' | null`.
- **Timeline:** the shape is unchanged; `intent` and `gathering` stay booleans.
  - The prepare pause publishes `{ playing: false, intent: true, gathering: false }` with `prep.holding = true`.
  - Resume goes through `play()` (`mustWaitToPlay`) when the room edge ≥ position + 30 or the rungs are complete, and only if `intent` is still true. A host pause cancels it, and `continue` does not override it.
- **Room:**
  - `setPrep(mediaId: number, s: PrepStatus | null): void` settles, takes the status and settles again.
  - "Playing position reaches room edge − 5" is a Mark in `firstMark()`, at `t.at + (edge − 5 − t.position) × 1000`.
  - Every path that publishes `playing: true` checks the edge: `go`, `play`, `resumePlay`, `start`, `changeTitle`, `checkDuration`.
  - `seek.to` is clamped to room edge − 1.
  - `start()` and the next-episode start are refused while locked. The 15 s start wait (`gathering.begin`) is deferred until unlocked, with the timeline held at intent true.
- **`prepared.ts`:**
  - `planFor(room): { mediaId: number; rungs: RungName[] }` = the union, over members with `canDirect` false or `plays: 'prepared'`, of `original` + `audio-<audio>`, plus `low` when `room.allowInternet` (false until plan 4).
  - `roomEdge(status, members): number` = min over the rungs reported as played (`plays: 'prepared'`), each at `edge − targetDuration − 1`, or `Infinity` when nobody plays prepared or all those rungs are complete.
  - `startUnlocked(o: { status: PrepStatus; edge: number; position: number; duration: number }): { ok: boolean; etaSec: number | null }`, by the start rule (s = `status.speed × 0.8`, m = 5).
  - `mayJoin(o: { status; edge; roomPosition; duration }) = startUnlocked({ ..., position: roomPosition + 15 })`.
- **Series:** when the current title's rungs are complete and it is an episode, `need(next, sameRungs, { priority: 'next' })`. A title change releases the old handle.

- [ ] **Step 1: Tests**:
  - **No preparation:** everyone `canDirect` on MP4 → `prep` null and Start immediate.
  - **Locked start:** one MKV member → the queue gets `original` + `audio-0` in one need, and Start is refused with an ETA until unlocked.
  - **Start rule (RF7):**
    - D=6000, p=0, s(raw)=1.0 (×0.8 = 0.8) unlocks at E ≥ 1204 ± 1 and not before;
    - s=1.875 (×0.8 = 1.5) unlocks at E = 120;
    - p=750 shifts both thresholds by 750;
    - complete always unlocks;
    - the ETA from the fake queue counts down steadily.
  - **Clamp (RF4):** a host seek past the edge lands at room edge − 1 for all.
  - **Prepare pause:**
    - playing reaches room edge − 5 at the exact Mark time, also when `tick()` runs 2 s late → paused with `prep.holding`, `intent` true, nobody catching up;
    - play resumes when the edge ≥ position + 30;
    - a host pause during holding stays paused after the edge passes.
  - **Mid-party joiner:** a joiner needing prepared gets `waiting:'prepare'` while the room plays; the edge does not cap the room until they report `plays:'prepared'`; `mayJoin` is false while the rule fails.
  - **Audio change (RF5):** by a direct member → they move to prepared and `audio-<n>` is needed for them only; the room timeline is untouched.
  - **Title change:** MKV → MP4 with all members able → `prep` becomes null.
  - **Failure:** `prep.state:'failed'`, direct members keep playing, prepared members get the notice.
  - **Series:** after the current title completes, the next episode is queued with `next` priority; the next-episode Start follows `startUnlocked`, and the 15 s start wait begins only once it is unlocked.
  - **Handles:** a title change releases the old handle.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:party` — PASS. **Commit** `feat(party): preparation needed by members, start rule, ready edge`.

### Task 6: Client: prepared playback, audio per member, screens

**Files:** Modify `lib/party/videoAdapter.ts`, `hooks/usePartyPlayer.ts`, `components/Player/{MediaPlayer.tsx,usePartyControls.ts}`, `components/WatchParty/{CreateRoomModal,WatchPartyModal,SyncOverlay,MembersList}.tsx`, `app/(main)/watch/[roomCode]/page.tsx`, `components/MediaDetail/MediaDetailPageView.tsx` (rendered by `app/(main)/movies/[slug]` and `app/(main)/shows/[slug]`); Create `lib/party/streams.ts`, `lib/party/sources.ts`, `app/(main)/api/prepare/route.ts`; Test `tests/party/streams.test.ts`, `tests/party/videoAdapter.test.ts`, rig `tests/party/rig/prepared.test.mjs`

**Interfaces:**
- **`streams.ts`:** `chooseStream(info: { container: string; video: string; audio: string[] }, audioTrack: number, can: (mime: string) => string, inParty: boolean): 'direct' | 'prepared'`.
  - Matroska in a party → prepared.
  - `audioTrack > 0` → prepared.
  - mp4/webm with `canPlayType` "probably"/"maybe" for `video/<container>; codecs="<video>, <audio[0]>"` → direct.
- **`sources.ts`:** `interface Source { mediaId: number; failed(): boolean; reload(): void; settled(): boolean; duration(): number; dispose(): void }`, with `DirectSource` (today's `src` attribute logic) and `HlsSource`.
  - `HlsSource` uses `new o.Hls({ startPosition: <timeline position − offset>, maxBufferLength: 30, backBufferLength: 30 })` and loads `/prepared/<id>-<fp>/master.m3u8?rung=…&audio=…`.
  - `failed`, `reload` and `settled` come from hls.js events: fatal network → `startLoad()` on the existing retry schedule; `MEDIA_ERROR` once → `recoverMediaError()`, twice → `cannotPlay`.
  - `duration()` is the title's duration, not the growing playlist edge.
  - Native HLS only where `Hls.isSupported()` is false.
- **`VideoAdapter`:**
  - The options gain `Hls?: HlsConstructor`, injected (the web passes `import Hls from 'hls.js'`, plan 3's TV passes `window.Hls`). `videoAdapter.ts` never imports hls.js.
  - `attach(el, { mediaId, kind: 'direct' | 'hls', src, offset, duration })`.
  - `mediaId()`, `failed()`, `loaded()`, `duration()` and reload go through the source. `position()`/`seek()` map with `offset`.
- **MediaPlayer:** the `<video key>` has no audio track in party mode, and audio changes switch the source in place.
- **`/api/prepare`:**
  - `POST /api/prepare { mediaId }` queues `ahead` on the `globalThis` queue.
  - `GET /api/prepare?mediaId=` returns `{ state, percent, eta }`.
  - The detail page gets a button "Prepare for watch party" (per episode for shows).
- **Screens:** the lobby and side panel show `prep` (percent, ETA, failure text) and a "Preparing…" overlay while `prep.holding`. The member dot shows "preparing" for `waiting:'prepare'`.

- [ ] **Step 1: Tests**:
  - **`chooseStream` table:**
    - mkv / hevc / ac3 in a party → prepared;
    - mp4 h264/aac → direct, and with `audioTrack` 1 → prepared;
    - mp4 when `canPlayType` "" → prepared;
    - solo is never decided here.
  - **Adapter with a fake hls.js:**
    - `mediaId()` equals the attached id with a `blob:` src;
    - it reports through loading;
    - `startPosition` equals the timeline position − offset;
    - a fatal network error is retried on schedule and never calls `el.load()`;
    - a media error is recovered once, then `cannotPlay`;
    - `position()` = `currentTime + offset`;
    - `duration()` is the title's;
    - `dispose` destroys hls.js, and a src change aborts the old instance.
  - **Rig (RF6), written now and run in Task 7:**
    - one direct (mp4) and one prepared (mkv) member stay within 0.1 s by `requestVideoFrameCallback` `mediaTime` or the picture for 3 min, on a 25 fps B-frame clip;
    - the same on a clip whose video starts 1.5 s after its audio, which also records Chrome's direct-play time for it;
    - an audio-track change by the guest leaves the host untouched;
    - the host's seek past the edge clamps with no hls.js live-sync jump in the guest's log;
    - the "Preparing…" overlay appears and clears.
- [ ] **Step 2: Run** unit — FAIL. **Step 3: Implement.** **Step 4: Run** `npm run test:party`, both `tsc`, eslint on changed files — PASS. **Commit** `feat(party): prepared streams in the player, own audio track, preparation on screen`.

### Task 7: Test everything (owner: test at the end)

**Files:** Modify `docs/superpowers/plans/watch-party-baseline.md`

- [ ] **Step 1:** Run:
  - `npm run test:party` and both `tsc`;
  - the full rig (`npm run test:party:rig` in the background, per file if needed), including plan 1's switch/screens/reliability tests and plan 2's speed/solo-hls/prepared tests;
  - with `PARTY_REAL_EPISODE` set: a party where the MKV episode plays prepared for both members, then 10 seeks within the edge then play, with median/p95/worst by `mediaTime`, and the far-seek readiness that ruling 7.4 measured (target: playable within 2 s at 20 Mbps).
  - On Windows (packaged exe), when the owner can: prepare while watching on the same PC; the edge keeps ahead and no rename/delete error is logged.
- [ ] **Step 2:** Each failure: cause first (systematic debugging), fixed in its module with a unit test; no widened limits without the owner.
- [ ] **Step 3:** Record the numbers in the baseline document. **Commit** `test(party): plan 2 measured`. Merge to `main` only after this passes and the owner agrees.

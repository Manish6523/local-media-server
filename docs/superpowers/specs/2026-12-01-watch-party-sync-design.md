# Watch party: reliable sync design

Status: approved 2026-12-01 ("it should be reliable"). Section 11 lists changes made after approval, for the owner to check. No code has been changed for this.

**Labels.** *Asked*: the owner said it. *Chosen*: the owner picked it when offered. Everything else is a
proposal by the author, open to correction.

## 1. Intent

*Asked:* make the watch party "super efficient, reliable, lagfree", in sync for "both host and party", in
the webOS app and the exe. It must work on the same network and over the internet. The TV is from 2024-25.

Today the server remembers the host's last button press and assumes playback went to plan. Nobody's real
position is known, so people drift apart without anyone noticing.

## 2. Goals, non-goals, anti-goals

Targets. Drift means the difference between a member's video position and the server timeline, after
playback has settled (5 s without a command or buffering). These are to be proven, not promised.

| | PC / exe / phone browser | TV | Internet PC |
|---|---|---|---|
| Drift, 95% of the time | 0.1 s | 0.3 s | 0.5 s |
| Pause reaches everyone | 0.3 s | 0.5 s | 1 s |
| Resume after a seek (prepared file) | 2 s | 3 s | 4 s |
| Party survives a 20 s network drop | yes | yes | yes |

Also: the host refreshing keeps the host role; pause stays paused after a seek; every press counts.

**Non-goals**
- `application/webos-app` (webOS 3.x) and the `/tv` web page do not get the new party. An old client that
  connects is told to update.
- TVs outside the host's home are supported only if they can open the public address; not a test target.
- Voice chat stays as it is for home members. It is not offered on the TV. *Chosen:* internet guests do not
  get it; it is hidden for them and the gate refuses its events and `/api/turn-config`.
- Parties for online (non-library) titles. One server instance only. Rooms end when the server restarts.

**Anti-goals**: it would have failed if
- it looks in sync in its own numbers but not on screen (this happened: 0.03 s logged, about 2 s visible);
- one weak member can freeze everyone for good;
- exposing a party to the internet exposes the library, files, settings or API keys.

## 3. How it works today, and what is wrong

Measured with a real host and guest in two headless Chromes on the sample library. The machine was busy
(load 7-10), so patterns matter more than exact numbers.

| Finding | Evidence |
|---|---|
| Host presses nothing: guest runs separately | 3.3 s apart, 1 of 3 runs |
| Host stuck at 0 until a skip | 2 of 3 runs. Rejoining sends the host "pause at 0" (`server.ts`, `rejoin-room`); the host has no initial-load guard; play at 1 s or less is discarded (`useWatchParty.ts` `emitPlayback`, `watch/[roomCode]/page.tsx` `onPlay`) |
| Skip while paused resumes | 3 of 3. `completeReadyCheck` always sets `isPlaying = true` |
| Second press within 0.3 s ignored | 3 of 3. 1500 ms `isProcessingServerEvent` lock |
| Guest clock 5 s slow, entering through the lobby | Pause ran 5.3 s late. The hook remounts and its clock offset is lost because the socket is already connected |
| Host refresh loses host role | Member is removed on disconnect, then rejoins as a new guest |
| HLS host, direct-play guest | About 2 s apart on screen, single run. Clients ignore `X-HLS-Actual-Start`, which is itself lost when FFmpeg exits (44 became 45) |
| Socket delay while loading or starting streams | Worst 0.27 s with 14 files. `execSync` ffprobe and full-library reads share the event loop |

Also found by reading: no rejoin after a network drop on web; a seat can be taken by anyone who knows the
code and a member's name; `member-ready` carries no seek identity, so a stale one can release a later
seek; the exe builds its share link from `localhost`, which no guest can open; `new-webos-build` has no
watch party at all.

**What works and is kept:** rooms and codes, lobby, knock-to-join, chat, host-only control, voice
signalling, and Socket.IO as transport.

## 4. Constraints

- TV: webOS 24/25, Chromium 108/120, MSE available. LG lists playback speeds other than 1.0 as **not
  supported**, so TVs never use `playbackRate`. App code stays ES2019 (its supported floor is webOS 5).
- The development machine had only CPU H.264 encoding when checked. Other installs may have a GPU
  (`lib/gpu-detect.ts`).
- *Asked:* no public address reaches the server today (`vidlock.manish.casa` is not live). It must not be
  pointed at port 2886 again; the public address goes to the gate only.
- This work is based on `fix/webos-new-build` (*chosen:* committed first), on branch `feat/watch-party-sync`.
- The server has no login. It is a custom Node server (`server.ts`) around Next.js 16; read
  `node_modules/next/dist/docs/` before changing routes (AGENTS.md).
- The exe runs its own server (`fork(server.js)`), normally on 2886 but on another port if that is taken.
- Upload speed: **not yet known**. Until given, plan for 10 Mbps.
- If Cloudflare is used for the public address, its terms on serving video must be checked first.

## 5. Approaches

| | Trade-off | |
|---|---|---|
| A. Patch the bugs | Small. HLS positions and internet guests stay unreliable | Rejected |
| **B. New sync core, plus files prepared before the party** | Medium. Costs preparation time and disk | ***Chosen*** |
| C. B, plus on-demand conversion at any position | No waiting, but heavy on a CPU-only host and the riskiest | Later, if waiting annoys |

## 6. Design

### 6.1 Server timeline

The server owns the timeline. Every client, host included, follows it.

```
timeline = { rev, playing, position, at }     // at = server ms; may be up to 1 s in the future
position(now) = playing ? position + max(0, now - at) / 1000 : position
```

- `rev` increases with every change. Clients ignore any timeline with a lower `rev` than the one they hold.
- The host sends intent only: `play`, `pause`, `seek(to)`, plus a client command id so retries after a
  reconnect are not applied twice. The server computes positions. `0` is a valid position.
- Pause stops at the timeline's position at `at`. Seek keeps the playing/paused state it found.
- `at = now + lead`, where lead is the slowest active member's median round trip, clamped to 150-1000 ms.
- The host's own player does not act on the press; it acts at `at` like everyone else, but the button
  changes immediately so the press feels instant.
- Rapid seeks: the client sends at most one per 250 ms while scrubbing, and always the last one.
- Full timeline is broadcast on change and every 2 s, also while paused.

### 6.2 Clock

Each client keeps one clock per connection, outside any page component, so it survives navigation.
Eight quick pings on connect, then one every 10 s and after reconnecting. Offset comes from the fastest
round trip of the last 16. `performance.now()` is the local base, so changes to the device clock do not
matter. A client applies no timeline until its first offset exists.

### 6.3 Sync controller

One framework-free module, written once, with adapters. Pure decision function plus a thin driver, so
decisions can be tested without video. Source lives in `lib/party/`; a build step emits an ES2019 bundle
into `application/new-webos-build/vendor/` (that bundle is committed).

A player adapter exposes: movie position, play, pause, seek, buffered-ahead seconds, stalled flag,
`canChangeRate`, and change events. It always speaks **movie time**; stream offsets never leave it.

Runs every 250 ms against the target position (timeline plus the member's TV delay setting):

| Drift | PC (`canChangeRate`) | TV |
|---|---|---|
| Below 0.05 s (PC) / 0.15 s (TV) | nothing | nothing |
| up to 1 s | speed within ±5%, pitch preserved; back to 1.0 under 0.03 s | ahead: pause for the difference. Behind: jump |
| over 1 s | jump | jump |

- Drift must persist for 3 checks. Corrections are at least 2 s apart (TV: 5 s).
- A jump aims ahead by the device's own measured seek time (running average of its last 5).
- The controller is the only thing allowed to call play, pause or seek during a party. Autoplay, the
  native seek listeners and user speed control are off. Actions by the controller are never sent back.
- If the browser blocks sound autoplay, show "Tap to join playback". That member is not waited for.
- TV delay setting: -500 to +500 ms, saved on the TV, default 0, reachable from the player menu. It also
  exists on PC for external speakers.

### 6.4 Reports and the buffering rule

Every second each client reports `rev`, movie position, buffered-ahead, stalled, round trip, stream kind.

- After a **seek or start**, the server holds the timeline paused at the target ("gathering") until every
  *active* member reports ready **for that `rev`** (has 2 s buffered at the target), or 5 s pass, then
  sets `at` and plays. If the room was paused, it stays paused and nobody is waited for.
- **Stall during play**: a member stalled over 1 s makes the room gather once, up to 5 s. After that they
  are marked *catching up* for 60 s: not waited for, and jump back when they can.
- *Active* excludes members who are disconnected, catching up, blocked by autoplay, in the background
  (phones, hidden tabs), or not yet loaded. New joiners never stop a running party.
- A member catching up three times within 5 minutes stays that way until the host presses "Wait for
  everyone".
- Everyone sees who is being waited for. The host can press "Continue now".
- At the end of the movie the timeline stops; nobody is auto-advanced. The host may start the next
  episode, which keeps the room (new `mediaId`, new `rev`, position 0, gathering).

### 6.5 Identity and reconnection

- Joining returns a random 128-bit member token. Reconnecting needs the token; names grant nothing.
  Duplicate names get a number. The browser keeps it in `sessionStorage` (exe, web) or `localStorage` (TV).
- On disconnect the seat and role are held for 30 s and shown as "reconnecting". Playback continues,
  because the timeline lives on the server. After 30 s: the seat goes, and if it was the host's, the
  longest-present connected home-network member becomes host.
- *(author's call after review)* Internet members can never be host, by promotion or handover. With no
  home member left, the timeline pauses with "Waiting for the host". The old host's token can reclaim the
  role for 10 minutes; then the party ends.
- A returning host who was replaced returns as a guest; the new host can hand the role back.
- While disconnected a client keeps playing on its last timeline for up to 10 s, then pauses.
- "Leave" gives up the seat at once. An empty room is deleted after 30 s.
- Opening the same seat in a second tab moves the seat there.

### 6.6 Prepared streams

A prepared file is fixed HLS with fMP4 segments, starting at movie time 0, so seeking needs no new FFmpeg
and segment time equals movie time.

```
<data>/prepared/<mediaId>-<fingerprint>/    fingerprint = size + mtime + recipe version
   master.m3u8   original/…   low/…   audio-0/…   audio-1/…   state.json
```

| Rung | When | How |
|---|---|---|
| original | H.264 8-bit | video copied, cut at keyframes |
| original | anything else | encoded to H.264, up to 1080p, GPU if available |
| low | host allows internet guests | 720p H.264, 2 s keyframes, see 6.8 |
| audio-N | every track | AAC stereo; copied if already AAC stereo |

- Who plays what: a home-network member whose device can play the file uses today's direct stream; all
  others use the prepared stream. Both are on movie time, so they can be mixed. Internet members always
  use prepared. Each member picks their own audio track and subtitles.
- TV and PC play it through hls.js (MSE). Native HLS only where MSE is missing.
- One preparation at a time, low priority process, resumes by starting over if interrupted; partial
  output is never used as complete. Progress shows in the lobby. A title can also be prepared beforehand
  from its detail page.
- *(author's calls after review)* Preparation is needed only for what current members play. If everyone
  direct plays, nothing is prepared and Start is immediate. "Needed" means the original rung and the chosen
  audio tracks for home members on prepared streams, plus the low rung if internet guests are allowed.
- Start unlocks when, at the measured preparation speed, playback cannot catch up with it, and at least
  2 minutes are ready. The lobby shows the estimated wait. A slow CPU encode may mean waiting for most of it.
- While any member uses the prepared stream, the ready edge caps the timeline: seeks stop there, and if
  playback gets within 5 s of it the timeline pauses ("Preparing…") until 30 s is ready. Members are not
  marked catching up for this.
- Adding a member, audio track or the low rung during a party starts that preparation; that member waits
  with a progress message and the running party does not stop for them, nor does that rung's edge apply to
  the room until they are playing it.
- When a series episode is playing, the next one is prepared after the current one finishes preparing.
  "Next episode" follows the same Start rule; gathering's 5 s begins only once it is unlocked.
- If preparation fails (disk full, broken file), members who can direct play still can; others are told.
- Disk: default limit 50 GB, least recently used removed first, never one in use; refuses to start if
  free space would fall below 10 GB. Both are settings.
- The existing `/api/hls` route stays for solo playback. Parties do not use it.

### 6.7 Server speed

- Cache ffprobe results by path, size and mtime; replace `execSync` on request paths with async calls.
- `getMediaById` becomes a single-row query instead of reading the whole library.
- Segments are served by plain static file handling with range support, outside Next.js.
- Party messages are not logged per tick.
- The web player stops re-rendering on every `timeupdate` (only the progress bar subscribes), and video
  listeners are bound once.

### 6.8 Internet access

**A separate gate.** A second listener (default port 2887, **off by default**, loopback unless changed)
is the only thing a tunnel or port-forward points to. It serves an allowlist and nothing else: the join
and watch pages with their static assets, party socket events, and party-scoped media routes (details,
artwork, subtitles, prepared segments) for the room's current title. Port 2886 keeps serving the home
network as today. Being on the gate, not a header, is what makes a member an internet member.

- Invite: `https://<public address>/join/<code>#<secret>`, 128-bit secret, made per party, ends with the
  party or when the host presses "New link". Failed attempts are rate-limited per address and in total.
- *(author's call after review)* The party screen shows two links: "Same Wi-Fi" (LAN address) and
  "Internet" (public address). Each is labelled; only the first is turned into a QR code on the TV and PC
  by default.
- *(author's call after review)* Supported setups: a tunnel or reverse proxy that provides HTTPS and
  connects from this computer or one configured proxy address. Only those may supply the client address,
  through one configured header; otherwise the limit counts the connection itself. A port-forward without
  HTTPS in front is not supported, and the gate refuses to enable without an `https://` public address.
  The limits only slow guessing; the 128-bit secret is the protection.
- The host approves every internet guest (the existing knock), also before the party starts.
- After approval the member token is an HttpOnly cookie on the gate; media routes check that it belongs
  to a room showing that title. Subtitles are addressed by media and track number, never by file path.
- Socket events on the gate are limited to what a guest needs. `list-rooms` and `create-room` are refused.
- The socket server's `origin: "*"` becomes: the home origins, the TV's `null`/file origin, and the
  public address.
- The public address is a setting the owner fills in. Setting up the tunnel or HTTPS is the owner's job,
  with a short guide in the docs.
- Bandwidth: the owner enters an upload speed (10 Mbps until given). Low rung bitrate = 2 Mbps plus
  128 kbps audio. The gate admits `floor(0.8 x upload / 2.2)` internet guests (10 Mbps gives 3). They get
  *original* only if there is room for everyone at that rate.

This does not add login to port 2886. Anyone on the home network can still use the server.

### 6.9 Screens

**PC / exe:** existing modal, lobby and side panel stay. Added: preparation progress, per-member state
dot (in sync / catching up / reconnecting), "Continue now", "Wait for everyone", hand over host, TV delay,
invite link with copy. Links use the LAN and public
addresses described in 6.8, never `localhost`.

**Exe joining another host:** "Join party" accepts a link or address and code. Home-network and internet
links open in the same window from that host's server, with a visible "Back to my library". Remote pages
get no preload bridge and no Node access.

**TV:** "Watch Party" in the sidebar and on the detail page.

```
┌ Watch Party ───────────────────────────────┐
│  Join with code   [ K 7 M 2 Q P ]          │
│  Host this title  Neon Harbor              │
├────────────────────────────────────────────┤
│  Room K7M2QP        Preparing… 64%         │
│  ● Manish (host)  ● TV-Living  ◐ Aman      │
│  [ Start ]   [ Leave ]                     │
└────────────────────────────────────────────┘
```

The TV can host and join, approve knocks, and shows chat as short toasts. Typing chat on the TV is not
included. Back in the player asks before leaving the party. As a guest, transport keys show "The host
controls playback". The party lives in `player.html` and one new page; the member token and room survive
the app's page changes.

### 6.10 Watch progress *(author's call after review)*

Only the host's client saves watch progress, since progress is one shared row per title. Creating a party
for a half-watched title offers "Resume from 12:30" or "Start over"; the choice is the first position.

### 6.11 Compatibility

The new protocol has a version number in the handshake. The server ships with the web client, so they
match. A TV app with an older version is refused with "Update the TV app".

## 7. Order of work, each step ending in something testable

1. Drift test rig: two to four browsers, real server, position **read from the picture** (the sample
   videos show their own time; make a clip with a machine-readable frame counter), plus delay, loss and
   clock-skew injection. Record today's numbers.
2. Timeline, clock, identity on the server.
3. Controller and the PC/exe player.
4. Preparation and server speed.
5. TV.
6. Gate, invites, exe joining.
7. Real devices: the TV, packaged exe on Windows, home Wi-Fi, a friend over the internet.

Steps 1-5 give a complete home-network party. Nothing is exposed to the internet before step 6 is done
and reviewed.

## 8. How we know it works

- Pure tests for timeline, clock and controller decisions.
- Rig scenarios: every row in section 3; 30 minutes unattended; a 20 s drop for host and guest; one
  throttled guest; seek storms; mixed direct and prepared; clocks 5 s fast and slow.
- Gate: every route outside the allowlist is refused; another room's token, an expired invite and path
  tricks fail.
- TV sync is judged by filming both screens showing the frame counter, not by the app's own report.

## 9. Left to the builder

Event names and payload layout, file layout beyond what is stated, hls.js settings, exact controller
tuning within the targets, wording, styling within the existing look, test framework choice.

## 10. Open

- Upload speed (assumed 10 Mbps).
- Which tunnel or proxy provides the public address. Only the guide depends on it.

## 11. Changes after approval

Made after independent reviews of the build plan. Where they differ, these replace the text above.

1. **Start waits (6.4).** At start and at "next episode", members present are waited for up to 15 s while
   they load (hidden, blocked and disconnected ones are not). Without this, everyone missed the opening.
2. **Weak members (6.4).** A member who caused one wait is marked catching up on their next stall within
   60 s, even if the first wait succeeded. The room waits for **stalls** at most 10 s in any 60 s; start
   and seek waits are separate.
3. **Correction (6.3).** PC: speed up to ±5% for drift of at most 0.5 s; above that, jump. While a jump has to
   wait (spacing or backoff), steer by speed up to 1 s. (Was 0.25 s: on a busy machine a seek misses by about
   0.3 s, so jumps repeated and then backed off, leaving the player that far off. Placing for a new command
   still seeks when off by more than 0.25 s.) At 5% a 1 s error takes
   about 20 s to fix. Ready means within 0.15 s of the target. For drift during playback only: no jump into
   unbuffered video while stalled, and repeated jumps back off 2, 4, 8, 16 s. New commands are exempt, and
   seek only when really off.
4. **Exact moments (6.3).** A timer fires at each command's own time; the 250 ms check is only for drift.
   State changes are reported at once; the 1 s report is a heartbeat.
5. **Silent drops (6.5).** Members silent for 3 s are not waited for; a client holding a seat that hears
   nothing for 5 s treats itself as offline. The defaults would have taken up to 45 s.
6. **Room lifetime (6.5).** Seat tokens work for 10 minutes after a disconnect; after 30 s the member only
   leaves the lists and the host role. Nobody connected for up to 30 s: it keeps playing. Longer: it pauses
   where the last member left, with the host role reserved; at 10 minutes a waiting home guest takes over,
   or the party ends. A lobby still ends after 30 s.
7. **Timeline (6.1)** also carries `intent`, so the button is right while the room waits, and the title's
   measured duration, unknown until probed (stored runtimes are rounded or averages and would cut films
   short).
8. **Delay setting (6.3)** shifts the clock a device follows, not the position, so paused frames match.
9. **Order (7).** Parties use direct play only, with the first audio track, until preparation (step 4) is
   done; the old HLS path is not adapted for parties. Nothing merges to `main` before step 4 passes.
10. **Found, not party work:** in solo HLS playback of MKV files FFmpeg can start one keyframe interval
    before the position the server reports (measured: asked 21 s, got 14 s), which shifts subtitles and
    the time shown, and finished HLS files are not purged until restart. Fixed in plan 2.

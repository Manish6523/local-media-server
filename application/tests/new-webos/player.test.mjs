import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launch, library, sleep } from './harness.mjs';

let server, page;
before(async () => { server = await startServer(); page = await launch(server.origin); });
after(async () => { await page.close(); await server.close(); });
beforeEach(async () => {
  await page.goto('icon.png'); // unload the previous page before resetting the mock
  Object.assign(server.state, { media: library(), delays: {}, overrides: {} });
  server.state.fail.clear(); server.state.hang.clear(); server.state.requests.length = 0;
  page.errors.length = 0;
});

const VIDEO = "document.getElementById('tv-video')";
const READY = `window.playerApp && playerApp.mediaItem && ${VIDEO}.readyState >= 2`;

/** Replaces hls.js with a recorder so stream restarts can be counted without a real transcoder. */
const FAKE_HLS = `(() => {
  window.hlsLog = { created: 0, alive: 0 };
  window.Hls = class {
    static isSupported() { return true; }
    constructor() { hlsLog.created++; hlsLog.alive++; }
    loadSource(u) { this.url = u; }
    attachMedia() {}
    on() {}
    destroy() { if (!this.dead) { this.dead = true; hlsLog.alive--; } }
  };
  window.Hls.Events = {};
  return true;
})()`;

const hlsStarts = () => server.state.requests.filter((r) => r.path.startsWith('/api/hls/')).map((r) => Number(r.path.split('/')[5]));
const progressSaves = () => server.find('/api/watch-progress', 'PUT').map((r) => r.body.currentTime);

test('a title containing % does not stop playback setup', async () => {
  server.state.media[0].title = '100% Wolf';
  await page.goto(`player.html?id=1&title=${encodeURIComponent('100% Wolf')}`);
  await page.waitFor(`${VIDEO}.src.indexOf('/api/stream?id=1') !== -1`);
  assert.deepEqual(page.errors, []);
});

test('Back from the player returns to detail, and detail Back does not reopen the player', async () => {
  await page.goto('index.html');
  await page.eval("location.href = 'detail.html?id=1'");
  await page.waitFor("location.pathname === '/detail.html' && window.detailApp && document.getElementById('detail-btn-play').getAttribute('href') !== '#'");
  await page.eval("document.getElementById('detail-btn-play').click()");
  await page.waitFor(`location.pathname === '/player.html' && ${READY}`);
  await page.eval("document.getElementById('player-btn-back').click()");
  await page.waitFor("location.pathname === '/detail.html' && !!document.getElementById('detail-btn-back') && !!window.detailApp");
  await sleep(300);
  await page.eval("document.getElementById('detail-btn-back').click()");
  await page.waitFor("location.pathname === '/index.html'");
});

test('Cancel on the Up Next card stops the next episode from starting', async () => {
  await page.goto('player.html?id=11');
  await page.waitFor(`${READY} && playerApp.nextEpisode`);
  await page.eval(`document.getElementById('player-upnext-cancel').click(); ${VIDEO}.onended(); true`);
  await sleep(3200);
  assert.equal(await page.eval('location.search'), '?id=11');
});

test('the next episode replaces the player in history instead of stacking it', async () => {
  await page.goto('player.html?id=11');
  await page.waitFor(`${READY} && playerApp.nextEpisode`);
  const length = await page.eval('history.length');
  await page.eval("document.getElementById('player-btn-next-ep').click()");
  await page.waitFor("location.search.indexOf('id=12') !== -1 && !!window.playerApp");
  assert.equal(await page.eval('history.length'), length);
});

test('progress keeps saving after rewinding', async () => {
  await page.goto('player.html?id=1');
  await page.waitFor(READY);
  await page.eval(`${VIDEO}.pause(); ${VIDEO}.currentTime = 50`);
  await sleep(500);
  server.state.requests.length = 0;
  await page.eval(`${VIDEO}.currentTime = 20`);
  await sleep(700);
  assert.ok(progressSaves().includes(20), `saved positions: ${progressSaves()}`);
});

test('leaving the player waits for the final progress save', async () => {
  // Back returns to the previous page, so arrive from detail as a viewer would
  await page.goto('detail.html?id=1');
  await page.eval("location.href = 'player.html?id=1'");
  await page.waitFor(`location.pathname === '/player.html' && ${READY}`);
  await page.eval(`${VIDEO}.pause(); ${VIDEO}.currentTime = 33`);
  await sleep(600);
  server.state.delays['/api/watch-progress'] = 250;
  server.state.requests.length = 0;
  await page.eval("document.getElementById('player-btn-back').click()");
  await page.waitFor("location.pathname === '/detail.html'");
  await sleep(500);
  const save = server.find('/api/watch-progress', 'PUT').find((r) => r.body.currentTime === 33);
  const nextPage = server.find('/api/config')[0]; // first request made by the detail page
  assert.ok(save && nextPage);
  assert.ok(nextPage.at - save.at >= 240, `detail loaded ${nextPage.at - save.at}ms after the save was sent`);
});

test('resumes direct play from the saved position', async () => {
  server.state.media[0].watch_progress = 30;
  await page.goto('player.html?id=1');
  await page.waitFor(`${VIDEO}.currentTime >= 30`);
});

for (const [name, delays] of [
  ['codec probe answers first', { '/api/media': 600 }],
  ['library answers first', { '/api/media-info': 600 }]
]) {
  test(`resumes a transcoded file exactly once when the ${name}`, async () => {
    server.state.media[0].watch_progress = 30;
    server.state.delays = delays;
    server.state.overrides['/api/media-info'] = ({ send }) => send(200, { videoCodec: 'h264', audioCodec: 'ac3', container: 'mkv', streamingTier: 'remux' });
    await page.goto('player.html?id=1');
    await sleep(1800);
    const starts = [...new Set(hlsStarts())];
    assert.deepEqual(starts, [30], `HLS starts requested: ${starts}`);
    assert.ok(await page.eval(`${VIDEO}.currentTime < 5`), 'resume offset applied twice');
  });
}

async function startFakeHls() {
  await page.goto('player.html?id=1');
  await page.waitFor(READY);
  await page.eval(FAKE_HLS);
  await page.eval(`${VIDEO}.pause(); ${VIDEO}.removeAttribute('src'); ${VIDEO}.load(); playerApp.totalDurationSec = 3600; playerApp.startHlsStream(0, 100)`);
  server.state.requests.length = 0;
}

test('rapid seeks restart the transcode once, at the final position', async () => {
  await startFakeHls();
  await page.eval('for (let i = 0; i < 5; i++) playerApp.seekBy(10); true');
  await sleep(1500);
  assert.deepEqual([...new Set(hlsStarts())], [150]);
  assert.equal(await page.eval('hlsLog.alive'), 1);
});

test('overlapping stream starts leave a single player instance', async () => {
  await startFakeHls();
  server.state.delays['/api/hls/1/0/200/playlist.m3u8'] = 400;
  await page.eval('Promise.all([playerApp.startHlsStream(0, 200), playerApp.startHlsStream(0, 300)]).then(() => true)');
  assert.equal(await page.eval('hlsLog.alive'), 1);
  assert.equal(await page.eval('playerApp.hlsOffsetSec'), 300);
});

test('selects the subtitle that was just downloaded, wherever the server lists it', async () => {
  let downloaded = false;
  const old = { label: 'Zulu', language: 'zu', url: '/api/subtitle-file?path=%2Fvideos%2Fzulu.srt' };
  const fresh = { label: 'Fresh', language: 'en', url: '/api/subtitle-file?path=%2Fvideos%2Ffresh.srt' };
  server.state.overrides['/api/subtitles'] = ({ send }) => send(200, downloaded ? [fresh, old] : [old]);
  server.state.overrides['/api/subtitles/download'] = ({ send }) => { downloaded = true; send(200, { success: true, path: '/videos/fresh.srt' }); };
  server.state.overrides['/api/subtitle-file'] = ({ res }) => { res.writeHead(200); res.end('WEBVTT\n\n00:00.000 --> 00:59.000\nhi\n'); };
  await page.goto('player.html?id=1');
  await page.waitFor(`${READY} && playerApp.availableSubtitles.length === 1`);
  await page.eval("playerApp.downloadOnlineSubtitle({ file_id: 1, name: 'fresh', language: 'en' })");
  assert.equal(await page.eval('playerApp.availableSubtitles[playerApp.currentSubIndex].label'), 'Fresh');
});

test('online subtitle names and episode filenames are shown as text, not HTML', async () => {
  const evil = '<img src=x onerror="window.__xss=1">';
  server.state.media[3].filename = `${evil}.mp4`;
  server.state.overrides['/api/subtitles/search'] = ({ send }) => send(200, { results: [{ file_id: 1, name: evil, language: evil, downloads: evil }] });
  server.state.overrides['/api/audio-tracks'] = ({ send }) => send(200, [{ index: 0, label: evil }]);
  await page.goto('player.html?id=11');
  await page.waitFor(`${READY} && playerApp.availableAudioTracks.length === 1`);
  await page.eval("playerApp.openTrackMenu('audio'); playerApp.openTrackMenu('episodes'); playerApp.subMenuTab = 'online'; playerApp.searchOnlineSubtitles()");
  await sleep(400);
  assert.equal(await page.eval('window.__xss'), undefined);
});

test('remote Back closes an open player menu before leaving', async () => {
  await page.goto('player.html?id=1');
  await page.waitFor(READY);
  await page.eval("document.getElementById('player-btn-speed').click()");
  await page.key(461);
  await sleep(200);
  assert.equal(await page.eval('location.pathname'), '/player.html');
  assert.equal(await page.eval('playerApp.activeMenuType'), null);
});

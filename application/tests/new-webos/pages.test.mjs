import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launch, library, sleep } from './harness.mjs';

let server, page;
before(async () => { server = await startServer(); page = await launch(server.origin); });
after(async () => { await page.close(); await server.close(); });
beforeEach(async () => {
  await page.goto('icon.png');
  Object.assign(server.state, { media: library(), delays: {}, overrides: {} });
  server.state.fail.clear(); server.state.hang.clear(); server.state.requests.length = 0;
  page.errors.length = 0;
});

const cards = (grid) => `Array.from(document.querySelectorAll('#${grid} .media-card')).map(c => c.innerText.replace(/\\s+/g, ' ').trim())`;
const focusedId = "(document.querySelector('.focused') || {}).outerHTML || ''";
const inSidebar = "!!document.querySelector('#sidebar-nav .focused')";
const errorShown = "!!document.querySelector('#load-error') && document.querySelector('#load-error').offsetHeight > 0";
const PAGES = ['index.html', 'movies.html', 'series.html', 'favorites.html', 'search.html', 'detail.html?id=1', 'settings.html'];

test('every page loads without script errors and has one sidebar with the right active tab', async () => {
  const tabs = { 'index.html': 'Home', 'movies.html': 'Movies', 'series.html': 'Series', 'favorites.html': 'Favorites', 'search.html': 'Search', 'settings.html': 'Settings' };
  for (const file of PAGES) {
    await page.goto(file);
    await sleep(500);
    assert.equal(await page.eval("document.querySelectorAll('#sidebar-nav').length"), 1, file);
    if (tabs[file]) assert.equal(await page.eval("document.querySelector('#sidebar-nav .active-tab').title"), tabs[file], file);
    assert.deepEqual(page.errors, [], file);
  }
});

test('genre chips find titles by genre and series show real season and episode counts', async () => {
  await page.goto('search.html');
  await page.waitFor("document.querySelectorAll('.quick-chip').length > 0");
  await page.eval("Array.from(document.querySelectorAll('.quick-chip')).find(c => c.innerText.trim() === 'Comedy').click()");
  await sleep(500);
  assert.deepEqual((await page.eval(cards('search-grid'))).map((t) => /Funny Movie/.test(t)), [true]);
  await page.eval("const i = document.getElementById('search-input'); i.value = 'space'; i.dispatchEvent(new Event('input')); true");
  await sleep(500);
  const found = await page.eval(cards('search-grid'));
  assert.equal(found.length, 1);
  assert.match(found[0], /2S · 3E/);
});

test('remote Back moves to the sidebar, then returns Home', async () => {
  await page.goto('movies.html');
  await page.waitFor("!!document.querySelector('.media-card.focused')");
  await page.key(461);
  assert.equal(await page.eval(inSidebar), true, await page.eval(focusedId));
  await page.key(461);
  await page.waitFor("location.pathname === '/index.html'");
});

test('remote Back on detail returns to the previous page', async () => {
  await page.goto('movies.html');
  await page.eval("location.href = 'detail.html?id=1'");
  await page.waitFor("location.pathname === '/detail.html' && !!window.detailApp && !!document.querySelector('.focused')");
  await page.key(461);
  await page.waitFor("location.pathname === '/movies.html'");
});

test('remote Back on settings closes the folder browser first', async () => {
  server.state.overrides['/api/browse-fs'] = ({ send }) => send(200, { path: '/videos', items: [], videoCount: 0 });
  await page.goto('settings.html');
  await page.waitFor('!!window.settingsApp');
  await page.eval("document.getElementById('btn-toggle-folder-browser').click()");
  await sleep(300);
  await page.key(461);
  assert.equal(await page.eval("document.getElementById('folder-browser-panel').classList.contains('hidden')"), true);
  assert.equal(await page.eval('location.pathname'), '/settings.html');
});

for (const file of ['index.html', 'movies.html', 'series.html', 'favorites.html', 'search.html', 'detail.html?id=1']) {
  test(`${file}: a failing server shows an error with a focusable Retry`, async () => {
    server.state.fail.add('*');
    await page.goto(file);
    await page.waitFor(errorShown);
    await page.waitFor("!!document.querySelector('#load-error .focused')");
    server.state.fail.clear();
    await page.eval("document.querySelector('#load-error button').click()");
    await page.waitFor(`!document.querySelector('#load-error') && !window.__previousDocument`);
  });
}

test('a server that never answers is reported instead of loading forever', async () => {
  const quick = await launch(server.origin, { init: 'window.VIDLOCK_TIMEOUT_MS = 700;' });
  try {
    server.state.hang.add('*');
    await quick.goto('index.html');
    await quick.waitFor(errorShown, 4000);
  } finally { await quick.close(); }
});

test('the sidebar status dot turns red when the server is unreachable', async () => {
  server.state.fail.add('*');
  await page.goto('movies.html');
  await page.waitFor("document.getElementById('sidebar-status-dot').className.indexOf('rose') !== -1");
});

test('the server address comes from one place', async () => {
  await page.goto('settings.html');
  await page.waitFor(`document.getElementById('label-server-ip').innerText === ${JSON.stringify(server.origin.replace('http://', ''))}`);
});

for (const [label, last] of [
  ['an error event', { error: 'disk exploded' }],
  ['a dropped connection', null]
]) {
  test(`a library scan that ends in ${label} is not reported as finished`, async () => {
    server.state.overrides['/api/scan'] = ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ message: 'Starting', progress: 0 })}\n\n`);
      if (last) res.write(`data: ${JSON.stringify(last)}\n\n`);
      setTimeout(() => res.end(), 100);
    };
    await page.goto('settings.html');
    await page.waitFor('!!window.settingsApp');
    await page.eval("document.getElementById('btn-scan-library').click()");
    await sleep(700);
    assert.match(await page.eval("document.getElementById('scan-btn-text').innerText"), /Fail/i);
  });
}

test('Windows drive shortcuts are hidden for a Linux server', async () => {
  await page.goto('settings.html');
  await page.waitFor("document.getElementById('sys-platform').innerText.indexOf('Linux') !== -1");
  assert.equal(await page.eval("document.getElementById('fb-btn-drive-c').offsetParent === null && document.getElementById('fb-btn-drive-c').classList.contains('hidden')"), true);
});

for (const file of ['detail.html?id=11', 'index.html']) {
  test(`${file}: favoriting a series marks every episode`, async () => {
    server.state.media = library().filter((m) => m.type === 'show');
    await page.goto(file);
    const btn = file === 'index.html' ? 'hero-btn-fav' : 'detail-btn-fav';
    await page.waitFor(`!!document.getElementById('${btn}').onclick`);
    await page.eval(`document.getElementById('${btn}').click()`);
    await sleep(500);
    assert.deepEqual(server.find('/api/toggle-favorite').map((r) => r.body.id).sort((a, b) => a - b), [11, 12, 21]);
    assert.deepEqual(server.state.media.map((m) => m.is_favorite), [1, 1, 1]);
  });
}

test('a series with one favorited episode appears once, with full counts', async () => {
  server.state.media[3].is_favorite = 1;
  await page.goto('favorites.html');
  await page.waitFor("document.querySelectorAll('#fav-grid .media-card').length > 0");
  const found = await page.eval(cards('fav-grid'));
  assert.equal(found.length, 1);
  assert.match(found[0], /2S · 3E/);
});

test('detail opens the season that the Resume button plays', async () => {
  server.state.media[4].watch_progress = 20; // S2E1
  await page.goto('detail.html?id=11');
  await page.waitFor("document.getElementById('detail-play-text').innerText.indexOf('Resume') !== -1");
  assert.match(await page.eval("document.getElementById('detail-play-text').innerText"), /S2:E1/);
  assert.equal(await page.eval("document.querySelector('.season-tab.bg-white').innerText.trim()"), 'Season 2');
});

test('names from the server are shown as text, not HTML', async () => {
  const evil = '<img src=x onerror="window.__xss=1">';
  server.state.media = library().map((m) => ({ ...m, title: evil + m.type, genres: `Drama,Action,${evil}`, rating: evil, year: m.type === 'movie' ? evil : null, filename: evil + '.mp4', overview: evil, is_favorite: 1, watch_progress: 5 }));
  server.state.config.mediaPaths = [evil];
  server.state.overrides['/api/browse-fs'] = ({ send }) => send(200, { path: '/v', items: [{ name: evil, path: '/v/x' }], videoCount: 0 });
  for (const file of [...PAGES, 'detail.html?id=11']) {
    await page.goto(file);
    await sleep(500);
    if (file === 'settings.html') {
      await page.eval("document.getElementById('btn-toggle-folder-browser').click()");
      await sleep(300);
    }
    assert.equal(await page.eval('window.__xss'), undefined, file);
  }
  server.state.config.mediaPaths = ['/videos'];
});

test('layout still works: sidebar width, hidden elements and card shape', async () => {
  await page.goto('movies.html');
  await page.waitFor("document.querySelectorAll('.media-card').length > 0");
  await sleep(600);
  assert.equal(await page.eval("document.getElementById('sidebar-nav').offsetWidth >= 80"), true);
  const ratio = await page.eval("(() => { const c = document.querySelectorAll('.media-card')[1]; return c.offsetHeight / c.offsetWidth; })()");
  assert.ok(Math.abs(ratio - 1.5) < 0.05, `poster ratio ${ratio}`);
});

test('the load error keeps remote focus off the page behind it', async () => {
  server.state.fail.add('*');
  await page.goto('index.html');
  await page.waitFor("!!document.querySelector('#load-error .focused')");
  for (const key of [38, 38, 40, 40, 39, 39]) {
    await page.key(key);
    assert.equal(await page.eval("!!document.querySelector('#load-error .focused, #sidebar-nav .focused')"), true, `key ${key}`);
  }
});

test('pressing Favorite twice quickly ends where it started', async () => {
  server.state.delays['/api/toggle-favorite'] = 200;
  await page.goto('detail.html?id=1');
  await page.waitFor("!!document.getElementById('detail-btn-fav').onclick");
  await page.eval("const b = document.getElementById('detail-btn-fav'); b.click(); b.click(); true");
  await sleep(700);
  assert.deepEqual(server.find('/api/toggle-favorite').map((r) => r.body.isFavorite), [true, false]);
});

test('Test Connection gives up on a server that never answers', async () => {
  const quick = await launch(server.origin, { init: 'window.VIDLOCK_TIMEOUT_MS = 700;' });
  try {
    await quick.goto('settings.html');
    await quick.waitFor('!!window.settingsApp');
    server.state.hang.add('/api/tv-pair/status'); // the connection test (plan 3 Task 5)
    await quick.eval("document.getElementById('btn-test-connection').click()");
    await quick.waitFor("/Could not reach/.test(document.getElementById('server-status-msg').innerText)", 3000);
  } finally { await quick.close(); }
});

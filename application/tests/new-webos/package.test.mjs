// Checks on the files that get packaged: engine compatibility, offline assets and metadata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { APP_DIR, startServer, launch, sleep } from './harness.mjs';

const require = createRequire(new URL('../../new-webos-tools/package.json', import.meta.url));
const files = (ext) => fs.readdirSync(APP_DIR).filter((f) => f.endsWith(ext));
const read = (f) => fs.readFileSync(path.join(APP_DIR, f), 'utf8');
const pngSize = (f) => { const b = fs.readFileSync(path.join(APP_DIR, f)); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };

test('app scripts parse as ES2019 (webOS 5, Chromium 68: no ?. or ??)', () => {
  const acorn = require('acorn');
  for (const f of files('.js')) {
    assert.doesNotThrow(() => acorn.parse(read(f), { ecmaVersion: 2019 }), f);
  }
  for (const f of files('.html')) {
    for (const [, code] of read(f).matchAll(/<script>([\s\S]*?)<\/script>/g)) acorn.parse(code, { ecmaVersion: 2019 });
  }
});

test('CSS is compiled ahead of time for the old engine', () => {
  assert.ok(!fs.existsSync(path.join(APP_DIR, 'vendor/tailwindcss.js')), 'browser compiler still shipped');
  for (const f of files('.html')) assert.ok(!/tailwind(css\.js|\.config)/.test(read(f)), f);
  const css = read('vendor/tailwind.css');
  assert.ok(!/[{;]inset:/.test(css), 'inset shorthand needs Chromium 87');
  assert.match(css, /\.sidebar-label|\.w-20/);
});

test('no selector list lets :has() disable the focus style on older engines', () => {
  for (const f of [...files('.html'), ...files('.css')]) assert.ok(!/:has\(/.test(read(f)), f);
});

test('nothing is loaded from the internet', () => {
  for (const f of [...files('.html'), ...files('.css'), 'vendor/tailwind.css', 'vendor/fonts.css']) {
    assert.ok(!/(@import[^;]*https?:|(src|href)=["']https?:\/\/(?!10\.|localhost)|url\(\s*["']?https?:)/.test(read(f)), f);
  }
});

test('every local file referenced by a page or stylesheet exists', () => {
  for (const f of files('.html')) {
    for (const [, ref] of read(f).matchAll(/(?:src|href)="([^"#?]+\.(?:js|css|png|html))/g)) {
      assert.ok(fs.existsSync(path.join(APP_DIR, ref)), `${f} -> ${ref}`);
    }
  }
  for (const [, ref] of read('vendor/fonts.css').matchAll(/url\(['"]?([^'")]+)/g)) {
    assert.ok(fs.existsSync(path.join(APP_DIR, 'vendor', ref)), ref);
  }
});

test('icons have the sizes webOS expects', () => {
  assert.deepEqual(pngSize('icon.png'), [80, 80]);
  assert.deepEqual(pngSize('largeIcon.png'), [130, 130]);
});

test('the app receives the remote Back key itself', () => {
  assert.equal(JSON.parse(read('appinfo.json')).disableBackHistoryAPI, true);
});

test('unused code is gone and the server address is written once', () => {
  assert.ok(!fs.existsSync(path.join(APP_DIR, 'app.js')));
  const hits = [...files('.js'), ...files('.html')].reduce((n, f) => n + (read(f).match(/10\.253\.193\.203/g) || []).length, 0);
  assert.equal(hits, 1);
});

test('fallbacks keep card shape and spacing on engines without aspect-ratio or flex gap', async () => {
  const server = await startServer();
  const page = await launch(server.origin, { init: 'window.VIDLOCK_FORCE_COMPAT = true;' });
  try {
    await page.goto('index.html');
    await page.waitFor("document.querySelectorAll('#media-rails .media-card').length > 1");
    await sleep(500);
    const r = await page.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#media-rails .media-card'));
      const row = cards.map(c => c.parentElement).find(p => p.children.length > 1);
      const second = row.children[1];
      return { inline: second.style.height, margin: parseFloat(second.style.marginLeft), ratio: second.offsetHeight / second.offsetWidth };
    })()`);
    assert.ok(r.inline, 'no explicit height applied');
    assert.ok(r.margin > 0, 'no spacing fallback applied');
    assert.ok(Math.abs(r.ratio - 1.5) < 0.05, `ratio ${r.ratio}`);
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); await server.close(); }
});

// Pairing the TV with its server (plan 3 Task 5): codes, tokens, limits, and the routes only the PC may use.
import test, { mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A database of its own: never data/.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-tvpair-'));
process.env.VIDLOCK_DATA_PATH = dir;

type Pairing = typeof import('../../lib/tvPairing');
let P: Pairing;
let db: typeof import('../../lib/db');
const KEY = Symbol.for('vidlock.tvPairing');

before(async () => {
  P = await import('../../lib/tvPairing');
  db = await import('../../lib/db');
});
after(() => {
  try { db.getDb().sqliteDb.close(); } catch { /* not opened */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A fresh start: no code, no failures, no pairings. */
function reset() {
  delete (globalThis as Record<symbol, unknown>)[KEY];
  db.setConfig('tv_pairings', null);
}

/** A code that differs from `code` in its first character. */
const wrong = (code: string) => (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
const stored = () => JSON.parse(db.getConfig('tv_pairings') || '[]') as { id: string; name: string; hash: string }[];

test('a code: 6 characters of the alphabet, valid 5 minutes, pairs once', () => {
  reset();
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const { code, expiresAt } = P.newCode();
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(expiresAt, 1_000_000 + 300_000);
    const first = P.pair(code, 'Living room');
    assert.ok(first);
    assert.equal(P.pair(code, 'Living room'), null, 'second use');
    // lower case and spaces around are the same code
    const again = P.newCode().code;
    assert.ok(P.pair(` ${again.toLowerCase()} `, 'x'));
  } finally { mock.timers.reset(); }
});

test('after 300 s the code no longer pairs', () => {
  reset();
  mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
  try {
    const { code } = P.newCode();
    mock.timers.tick(300_000);
    assert.equal(P.pair(code, 'TV'), null);
  } finally { mock.timers.reset(); }
});

test('a new code replaces the previous one', () => {
  reset();
  const old = P.newCode().code;
  let fresh = P.newCode().code;
  while (fresh === old) fresh = P.newCode().code;
  assert.equal(P.pair(old, 'TV'), null);
  assert.ok(P.pair(fresh, 'TV'));
});

test('5 wrong attempts end the code: the right one then fails', () => {
  reset();
  const { code } = P.newCode();
  for (let i = 0; i < 5; i++) assert.equal(P.pair(wrong(code), 'TV'), null);
  assert.equal(P.pair(code, 'TV'), null);
  assert.equal(P.codeExpiresAt(), null);
});

test('4 wrong attempts do not end it', () => {
  reset();
  const { code } = P.newCode();
  for (let i = 0; i < 4; i++) P.pair(wrong(code), 'TV');
  assert.ok(P.pair(code, 'TV'));
});

test('21 wrong attempts in 10 min across codes: the 21st and a right one within the window fail; after it, pairing works', () => {
  reset();
  mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  try {
    for (let i = 0; i < 20; i++) {
      if (i % 4 === 0) P.newCode();
      assert.equal(P.pair('ZZZZZ', 'TV'), null); // wrong length counts as wrong
      mock.timers.tick(1000);
    }
    const { code } = P.newCode();
    assert.equal(P.pair(wrong(code), 'TV'), null, '21st');
    assert.equal(P.pair(code, 'TV'), null, 'a right one within the window');
    mock.timers.tick(600_000);
    const later = P.newCode().code;
    assert.ok(P.pair(later, 'TV'), 'after the window');
  } finally { mock.timers.reset(); }
});

test('the token is 43 base64url characters and only its sha256 is stored', async () => {
  reset();
  const { code } = P.newCode();
  const paired = P.pair(code, 'Bedroom')!;
  assert.match(paired.token, /^[A-Za-z0-9_-]{43}$/);
  const raw = db.getConfig('tv_pairings')!;
  assert.ok(!raw.includes(paired.token), 'token stored');
  const crypto = await import('node:crypto');
  const [entry] = stored();
  assert.equal(entry.hash, crypto.createHash('sha256').update(paired.token).digest('hex'));
  assert.equal(entry.id, paired.id);
  assert.equal(entry.name, 'Bedroom');
  assert.deepEqual(Object.keys(P.pairings()[0]).sort(), ['createdAt', 'id', 'lastSeen', 'name']);
});

test('names are cleaned like a member name; empty is "TV"', () => {
  reset();
  P.pair(P.newCode().code, '  ‮evil\u0007 ');
  P.pair(P.newCode().code, '');
  P.pair(P.newCode().code, 42);
  P.pair(P.newCode().code, 'x'.repeat(100));
  assert.deepEqual(P.pairings().map((p) => p.name), ['evil', 'TV', 'TV', 'x'.repeat(40)]);
});

test('tvTokenValid: the token, nothing else; false after unpair; survives a restart (read from config)', () => {
  reset();
  const { token, id } = P.pair(P.newCode().code, 'TV')!;
  assert.equal(P.tvTokenValid(token), true);
  for (const bad of [undefined, null, 42, '', 'x', token.slice(1), token + 'A', token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))]) {
    assert.equal(P.tvTokenValid(bad), false, String(bad));
  }
  delete (globalThis as Record<symbol, unknown>)[KEY]; // as after a restart
  assert.equal(P.tvTokenValid(token), true);
  assert.equal(P.unpair(id), true);
  assert.equal(P.tvTokenValid(token), false);
  assert.equal(P.unpair(id), false);
  assert.deepEqual(stored(), []);
});

test('lastSeen moves at most once a minute', () => {
  reset();
  mock.timers.enable({ apis: ['Date'], now: 9_000_000 });
  try {
    const { token } = P.pair(P.newCode().code, 'TV')!;
    mock.timers.tick(30_000);
    P.tvTokenValid(token);
    assert.equal(P.pairings()[0].lastSeen, 9_000_000);
    mock.timers.tick(30_000);
    P.tvTokenValid(token);
    assert.equal(P.pairings()[0].lastSeen, 9_060_000);
    assert.equal((stored()[0] as unknown as { lastSeen: number }).lastSeen, 9_060_000);
  } finally { mock.timers.reset(); }
});

test('the 11th pairing drops the oldest', () => {
  reset();
  mock.timers.enable({ apis: ['Date'], now: 10_000_000 });
  try {
    const tokens: string[] = [];
    for (let i = 0; i < 11; i++) {
      tokens.push(P.pair(P.newCode().code, `TV ${i}`)!.token);
      mock.timers.tick(1000);
    }
    assert.equal(P.pairings().length, 10);
    assert.equal(P.pairings()[0].name, 'TV 1');
    assert.equal(P.tvTokenValid(tokens[0]), false);
    assert.equal(P.tvTokenValid(tokens[10]), true);
  } finally { mock.timers.reset(); }
});

// ---- who may use the routes (proxy.ts runs before every /api route)

async function through(method: string, url: string, headers: Record<string, string>) {
  const { NextRequest } = await import('next/server');
  const { proxy } = await import('../../proxy');
  const res = proxy(new NextRequest(`http://192.168.1.5:2886${url}`, { method, headers: { host: '192.168.1.5:2886', ...headers } }));
  return { status: res.status, passes: res.headers.get('x-middleware-next') === '1', allowHeaders: res.headers.get('access-control-allow-headers') };
}

test('POST /api/tv-pair/code with Origin: null → 403; from the PC page it passes', async () => {
  assert.equal((await through('POST', '/api/tv-pair/code', { origin: 'null' })).status, 403);
  assert.equal((await through('POST', '/api/tv-pair/code', { origin: 'file://' })).status, 403);
  assert.equal((await through('POST', '/api/tv-pair/code', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await through('POST', '/api/tv-pair/code', { origin: 'http://192.168.1.5:2886' })).passes, true);
  assert.equal((await through('POST', '/api/tv-pair/code', {})).passes, true);
});

test('DELETE /api/tv-pair/<id> with Origin: null and a valid token → 403', async () => {
  reset();
  const { token, id } = P.pair(P.newCode().code, 'TV')!;
  const r = await through('DELETE', `/api/tv-pair/${id}`, { origin: 'null', 'x-vidlock-tv': token });
  assert.equal(r.status, 403);
  assert.equal(P.tvTokenValid(token), true);
  assert.equal((await through('DELETE', `/api/tv-pair/${id}`, { origin: 'http://192.168.1.5:2886' })).passes, true);
});

test('the TV may pair and test from its origin; it may not list the paired TVs', async () => {
  assert.equal((await through('POST', '/api/tv-pair', { origin: 'null' })).passes, true);
  assert.equal((await through('GET', '/api/tv-pair/status', { origin: 'null' })).passes, true);
  assert.equal((await through('GET', '/api/tv-pair', { origin: 'null' })).status, 403);
  assert.equal((await through('GET', '/api/tv-pair', {})).passes, true);
});

test('the CORS preflight from the TV allows the X-Vidlock-TV header (proxy.ts and tv-cors.cjs)', async () => {
  const r = await through('OPTIONS', '/api/config', { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-vidlock-tv' });
  assert.equal(r.status, 200);
  assert.match(r.allowHeaders || '', /X-Vidlock-TV/);
  const { createRequire } = await import('node:module');
  const tvCors = createRequire(__filename)('../../tv-cors.cjs');
  const set: Record<string, string> = {};
  const res = { statusCode: 0, setHeader: (k: string, v: string) => { set[k.toLowerCase()] = v; }, end() {} };
  const answered = tvCors({ url: '/api/media', method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'GET' } }, res);
  assert.equal(answered, true);
  assert.match(set['access-control-allow-headers'], /X-Vidlock-TV/);
});

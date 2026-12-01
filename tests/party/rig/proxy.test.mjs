// Faults the proxy injects must reach bytes that have not been delivered yet, however they got there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startProxy } from './proxy.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;

/** Writes `total` bytes as fast as the network takes them and counts the bytes the kernel accepted. */
async function bulkSource(total, { allowHalfOpen = false } = {}) {
  const sockets = new Set();
  const stats = { flushed: 0 };
  const server = net.createServer({ allowHalfOpen }, (s) => {
    sockets.add(s);
    s.on('error', () => {});
    const chunk = Buffer.alloc(64 * 1024, 1);
    let sent = 0;
    const more = () => {
      while (sent < total) {
        sent += chunk.length;
        if (!s.write(chunk, () => { stats.flushed += chunk.length; })) { s.once('drain', more); return; }
      }
    };
    more();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, stats, close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); } };
}

const connect = (proxy) => new Promise((resolve) => {
  const s = net.connect({ port: Number(new URL(proxy.origin).port), host: '127.0.0.1', allowHalfOpen: true }, () => resolve(s));
  s.got = 0; s.text = ''; s.ended = false; s.hungUp = false;
  s.on('data', (d) => { s.got += d.length; if (s.got < 1000) s.text += d; });
  s.on('end', () => { s.ended = true; });
  s.on('close', () => { s.hungUp = true; });
  s.on('error', () => {});
});

test('faults set after a stalled reader reach the bytes already taken from the source', { timeout: 60000 }, async () => {
  const source = await bulkSource(60 * MB);
  const proxy = await startProxy(source.port);
  const s = await connect(proxy);
  try {
    s.pause();                      // a browser that is not reading
    await sleep(1500);
    assert.ok(source.stats.flushed < 16 * MB, `the proxy took ${(source.stats.flushed / MB).toFixed(1)} MB of 60 MB from the source`);
    proxy.set({ kbps: 2400 });      // 300 KB/s
    s.resume();
    await sleep(3000);
    assert.ok(s.got < 16 * MB, `${(s.got / MB).toFixed(1)} MB arrived through a 2400 kbps limit`);
    proxy.set({ blackhole: true });
    await sleep(1000);              // what the kernel already held may still be read
    const settled = s.got;
    await sleep(2000);
    assert.equal(s.got, settled, 'no byte passes a blackhole');
  } finally { s.destroy(); await proxy.close(); await source.close(); }
});

test('two connections share one link limit', { timeout: 60000 }, async () => {
  const a = await bulkSource(60 * MB);
  const proxyA = await startProxy(a.port);
  const s1 = await connect(proxyA);
  try {
    proxyA.set({ kbps: 1600 });     // 200 KB/s for the whole link
    const s2 = await connect(proxyA);
    await sleep(4000);
    const total = s1.got + s2.got;
    assert.ok(total < 200 * 1024 * 4 * 1.3, `both together got ${(total / 1024).toFixed(0)} KB in 4 s`);
    assert.ok(total > 200 * 1024 * 4 * 0.5, `and not far below the limit: ${(total / 1024).toFixed(0)} KB`);
    s2.destroy();
  } finally { s1.destroy(); await proxyA.close(); await a.close(); }
});

/** A server that sends nothing until told to, then sends `data` and ends. */
async function endingServer() {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (s) => { sockets.add(s); s.on('error', () => {}); s.on('data', () => {}); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    end: (data) => { for (const s of sockets) data ? s.end(data) : s.end(); },
    close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  };
}

test('the end of a stream waits behind the blackhole', { timeout: 30000 }, async () => {
  const server = await endingServer();
  const proxy = await startProxy(server.port);
  const s = await connect(proxy);
  try {
    await sleep(200);
    proxy.set({ blackhole: true });
    server.end();
    await sleep(1500);
    assert.equal(s.ended, false, 'the client was not told the stream ended');
    assert.equal(s.hungUp, false, 'the client socket stayed open');
    proxy.set({ blackhole: false });
    for (let i = 0; i < 100 && !s.ended; i++) await sleep(20);
    assert.equal(s.ended, true, 'the end arrives once the blackhole lifts');
  } finally { s.destroy(); await proxy.close(); await server.close(); }
});

test('bytes written just before the end are delivered under a delay', { timeout: 30000 }, async () => {
  const server = await endingServer();
  const proxy = await startProxy(server.port);
  proxy.set({ delayMs: 100 });
  const s = await connect(proxy);
  try {
    await sleep(300);
    server.end('hello');
    for (let i = 0; i < 100 && !s.ended; i++) await sleep(20);
    assert.equal(s.text, 'hello');
    assert.equal(s.ended, true);
  } finally { s.destroy(); await proxy.close(); await server.close(); }
});

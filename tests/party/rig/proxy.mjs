// A TCP proxy in front of the rig server that makes the network worse on demand. It works below HTTP, so
// range requests and websockets are affected alike.
import net from 'node:net';

const HIGH = 256 * 1024; // bytes a direction may hold before it stops reading from its source

/**
 * startProxy(port) -> { origin, set({ delayMs, kbps, blackhole }), dropAll(), close() }
 * delayMs is added each way (a round trip costs twice). kbps limits the server -> browser direction for
 * the whole link, however many connections share it. blackhole holds every byte and every close in both
 * directions and keeps the sockets open; held data flows again when it is switched off.
 * Each direction reads from its source only while it holds little, so a fault set later still meets
 * the data that has not been delivered yet.
 */
export async function startProxy(port, host = '127.0.0.1') {
  const settings = { delayMs: 0, kbps: 0, blackhole: false };
  const link = { nextFree: 0 }; // when the shared throttle allows the next byte
  const sockets = new Set();
  const lanes = new Set();

  /** One direction. Queue items are data or the end of the stream, each released at its own time. */
  function lane(from, to, limited) {
    const queue = [];
    let held = 0;
    let timer = null;
    let draining = false;
    const pump = () => {
      timer = null;
      while (queue.length && !settings.blackhole && !draining) {
        const now = Date.now();
        const head = queue[0];
        if (head.due > now) { timer = setTimeout(pump, head.due - now); return; }
        if (head.end) { queue.shift(); if (!to.destroyed) to.end(); continue; }
        let piece = head.data;
        if (limited && settings.kbps > 0) {
          if (link.nextFree > now) { timer = setTimeout(pump, link.nextFree - now); return; }
          // 20 ms worth of bytes at a time keeps the stream smooth.
          const step = Math.max(1, Math.floor((settings.kbps * 125) / 50));
          piece = head.data.subarray(0, step);
          head.data = head.data.subarray(step);
          if (!head.data.length) queue.shift();
          link.nextFree = Math.max(now, link.nextFree) + (piece.length * 1000) / (settings.kbps * 125);
        } else queue.shift();
        held -= piece.length;
        if (!to.destroyed && !to.write(piece)) {
          draining = true;
          to.once('drain', () => { draining = false; pump(); });
        }
        if (held < HIGH / 2 && !from.destroyed) from.resume();
      }
      if (queue.length && settings.blackhole) timer = setTimeout(pump, 50);
    };
    const handle = {
      wake: () => { if (timer) clearTimeout(timer); pump(); },
      stop: () => { if (timer) clearTimeout(timer); lanes.delete(handle); },
    };
    lanes.add(handle);
    from.on('data', (data) => {
      queue.push({ data, due: Date.now() + settings.delayMs });
      held += data.length;
      if (held >= HIGH) from.pause();
      if (!timer) pump();
    });
    from.on('end', () => { queue.push({ end: true, due: Date.now() + settings.delayMs }); if (!timer) pump(); });
    return handle;
  }

  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ port, host, allowHalfOpen: true });
    sockets.add(client).add(upstream);
    const a = lane(client, upstream, false);
    const b = lane(upstream, client, true);
    const done = () => { a.stop(); b.stop(); client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('error', done).on('close', done);
    upstream.on('error', done).on('close', done);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    set(next) {
      Object.assign(settings, next);
      for (const l of [...lanes]) l.wake();
    },
    dropAll() { for (const s of sockets) s.destroy(); },
    async close() {
      for (const l of [...lanes]) l.stop();
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

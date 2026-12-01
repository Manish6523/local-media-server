// A TCP proxy in front of the rig server that makes the network worse on demand. It works below HTTP, so
// range requests and websockets are affected alike.
import net from 'node:net';

/**
 * startProxy(port) -> { origin, set({ delayMs, kbps, blackhole }), dropAll(), close() }
 * delayMs is added each way (a round trip costs twice). kbps limits the server -> browser direction.
 * blackhole holds every byte in both directions and keeps the sockets open; held bytes flow again when it
 * is switched off.
 */
export async function startProxy(port, host = '127.0.0.1') {
  const settings = { delayMs: 0, kbps: 0, blackhole: false };
  const sockets = new Set();
  const lanes = new Set();

  /** One direction: chunks leave after `delayMs`, never faster than `kbps`, never while blackholed. */
  function lane(from, to, limited) {
    const queue = [];
    let timer = null;
    let nextFree = 0; // when the throttle allows the next byte
    const state = { closeAfterFlush: false };
    const pump = () => {
      timer = null;
      const now = Date.now();
      while (queue.length && !settings.blackhole) {
        const head = queue[0];
        if (head.due > now) { timer = setTimeout(pump, head.due - now); return; }
        if (limited && settings.kbps > 0) {
          if (nextFree > now) { timer = setTimeout(pump, nextFree - now); return; }
          // 20 ms worth of bytes at a time keeps the stream smooth.
          const step = Math.max(1, Math.floor((settings.kbps * 125) / 50));
          const piece = head.data.subarray(0, step);
          head.data = head.data.subarray(step);
          if (!head.data.length) queue.shift();
          nextFree = Math.max(now, nextFree) + (piece.length * 1000) / (settings.kbps * 125);
          if (!to.destroyed) to.write(piece);
        } else {
          queue.shift();
          if (!to.destroyed) to.write(head.data);
        }
      }
      if (!queue.length && state.closeAfterFlush && !to.destroyed) to.end();
      if (queue.length && settings.blackhole) timer = setTimeout(pump, 50);
    };
    const handle = {
      wake: () => { if (timer) clearTimeout(timer); pump(); },
      stop: () => { if (timer) clearTimeout(timer); lanes.delete(handle); },
    };
    lanes.add(handle);
    from.on('data', (data) => { queue.push({ data, due: Date.now() + settings.delayMs }); if (!timer) pump(); });
    from.on('end', () => { state.closeAfterFlush = true; if (!timer) pump(); });
    return handle;
  }

  const server = net.createServer((client) => {
    const upstream = net.connect(port, host);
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

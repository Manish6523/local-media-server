// An HTTP-level proxy in front of the rig server that records every request (method, URL, headers), so a test can
// check what a browser sent. WebSocket upgrades are passed through and recorded too. (Plan 3 Task 4 adds rewriting
// of response headers.)
import http from 'node:http';
import net from 'node:net';

/** startHttpProxy(targetPort) -> { origin, port, requests, clear(), close() } */
export async function startHttpProxy(targetPort, host = '127.0.0.1') {
  const requests = [];
  const sockets = new Set();
  const note = (req) => requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, at: Date.now() });

  const server = http.createServer((req, res) => {
    note(req);
    const upstream = http.request({ host, port: targetPort, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.rawHeaders);
      answer.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => {
    note(req);
    const upstream = net.connect(targetPort, host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    for (const s of [socket, upstream]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => { socket.destroy(); upstream.destroy(); }); }
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, host, r));
  const port = server.address().port;
  return {
    origin: `http://${host}:${port}`,
    port,
    requests,
    clear: () => { requests.length = 0; },
    close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

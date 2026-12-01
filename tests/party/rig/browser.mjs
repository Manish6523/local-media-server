// A headless Chrome driven over the DevTools protocol; derived from application/tests/new-webos/harness.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { track, stop, trackDir, forgetDir } from './reap.mjs';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * launch(origin, { init, clockSkewMs, autoplay, width, height }) -> page driver.
 * `init` runs before any page script on every navigation. `clockSkewMs` shifts Date.now() (and `new Date()`)
 * in the page, as a guest whose clock is wrong would see it. `autoplay` (default true) lets video start
 * without a click. `freeze()` / `resume()` stop and restart the page the way a sleeping tab is stopped.
 */
export async function launch(origin, { init = '', clockSkewMs = 0, autoplay = true, width = 1280, height = 720, args = [] } = {}) {
  const profile = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-rig-chrome-')));
  const chrome = track(spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    `--autoplay-policy=${autoplay ? 'no-user-gesture-required' : 'document-user-activation-required'}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ...args, 'about:blank'], { stdio: 'ignore', detached: true }));
  const cleanup = async () => {
    await stop(chrome);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    forgetDir(profile);
  };
  let ws;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 200 && !(fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n')); i++) await sleep(50);
    if (!fs.existsSync(portFile)) throw new Error('Chrome did not start');
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  } catch (e) { await cleanup(); throw e; }

  let seq = 0;
  const pending = new Map();
  const errors = [];
  const logs = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push((d.exception && d.exception.description) || d.text);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      logs.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      if (logs.length > 2000) logs.shift();
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const skew = clockSkewMs ? `(() => {
    const Real = Date, skew = ${Number(clockSkewMs)};
    class Skewed extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + skew); } static now() { return Real.now() + skew; } }
    window.Date = Skewed;
  })();` : '';
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `${skew}\n${init}` });

  const page = {
    errors, logs, cdp,
    async eval(expression) {
      const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async waitFor(expression, timeout = 5000) {
      const end = Date.now() + timeout;
      let last;
      while (Date.now() < end) {
        try { if (await page.eval(expression)) return; } catch (e) { last = e; }
        await sleep(50);
      }
      throw new Error(`Timed out waiting for: ${expression}${last ? `\n${last.message}` : ''}`);
    },
    async goto(url, ready = "document.readyState === 'complete'") {
      await page.eval('window.__previousDocument = true').catch(() => {});
      await cdp('Page.navigate', { url: /^[a-z]+:/.test(url) ? url : `${origin}/${url.replace(/^\//, '')}` });
      await page.waitFor(`!window.__previousDocument && ${ready}`, 30000);
    },
    /** Dispatches a key to `document`, the way the app's shortcut handlers listen for it. */
    key: (key) => page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })), true`),
    /** A real click in the middle of the element, which the browser counts as the user's. */
    async click(expression) {
      const at = await page.eval(`(() => { const r = (${expression}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
    },
    freeze: () => cdp('Page.setWebLifecycleState', { state: 'frozen' }),
    resume: () => cdp('Page.setWebLifecycleState', { state: 'active' }),
    async screenshot(file) {
      const r = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
    pid: chrome.pid,
    async close() {
      ws.close();
      await cleanup();
    },
  };
  return page;
}

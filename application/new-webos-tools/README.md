# Multi-page webOS client: build and test

The app is in `../new-webos-build`. Package that folder only:

```sh
cd application
ares-package --no-minify ./new-webos-build
```

Supported engines: **webOS 5 (Chromium 68) and newer**. For webOS 3.x use `../webos-app`.

```sh
cd application/new-webos-tools
npm install
npm run build:css   # after changing any class name in the app
npm test            # needs Node 22+, Google Chrome (or CHROME_BIN) and ffmpeg
```

`real-server.test.mjs` also runs the real server (`npm run start`) and opens the app from disk as a packaged
app does. It is skipped until you run this once at the repository root:

```sh
npm ci && npm run build
```

Rules for app code:

- No `?.`, `??` or other syntax newer than ES2019.
- Escape server data with `UI.escape` before putting it into `innerHTML`.
- `compat.js` supplies `aspect-ratio` and flexbox `gap` on engines that lack them.
- `disableBackHistoryAPI` is on, so `nav.js` handles the remote's Back key. A page overrides it with `window.onTVBack`.

The other tests run against a mock server. All run in headless desktop Chrome. They do not replace a check on a real TV.

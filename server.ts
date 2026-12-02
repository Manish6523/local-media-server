import { createServer } from "http";
import { parse } from "url";
import next from "next";
import { Server as SocketIOServer } from "socket.io";
import fs from "fs";
import os from "os";
import path from "path";
import { attachParty, probedDurations } from "./lib/party/server";
import { attachVoice } from "./lib/party/voice";
import { MESSAGE_MAX, PING_INTERVAL, PING_TIMEOUT } from "./lib/party/protocol";
import { startHlsSweep, stopHlsStreams } from "./lib/media/hlsStreams";

if (!process.env.NODE_ENV) {
  (process.env as any).NODE_ENV = process.env.npm_lifecycle_event === 'dev' ? 'development' : 'production';
}
const dev = process.env.NODE_ENV !== 'production';
const hostname = process.env.HOSTNAME || '0.0.0.0';
const port = parseInt(process.env.PORT || '2886', 10);

const isPackaged = process.env.IS_PACKAGED === 'true';
const dir = isPackaged && process.env.APP_RESOURCES_PATH ? process.env.APP_RESOURCES_PATH : __dirname;

if (isPackaged) {
  require('module').globalPaths.push(path.join(__dirname, 'node_modules'));
}

const app = next({ dev, hostname, port, dir, webpack: true } as any);
const handle = app.getRequestHandler();

// ─── GPU Detection ───────────────────────────────────────────────
// Probe once at boot via lib/gpu-detect.ts — supports NVENC, VAAPI, QSV, CPU fallback.
import { detectBestEncoder } from "./lib/gpu-detect";

/** What apps from before the new party ask for. */
const OLD_EVENTS = ["create-room", "join-room", "rejoin-room", "get-room-info", "list-rooms"];

// ─── Boot ────────────────────────────────────────────────────────

app.prepare().then(async () => {
  // Detect best GPU encoder (NVENC → VAAPI → QSV → CPU)
  detectBestEncoder().catch(err => console.error('[GPU] Detection error:', err));

  const CACHE_BASE = path.join(os.tmpdir(), "vidlock-cache");

  // Cleanup HLS cache on startup
  if (fs.existsSync(CACHE_BASE)) {
    try {
      fs.rmSync(CACHE_BASE, { recursive: true, force: true });
    } catch (e) {
      console.error("[Server] Error cleaning HLS cache on startup:", e);
    }
  }

  // Solo HLS streams are removed 10 min after their last access, running or exited (spec 11.10). The registry is
  // shared with the route's copy of lib/ through globalThis, so this sweep runs from boot, not from the first request.
  startHlsSweep();

  // Also clean up on exit: the segmenters first, so none writes into the removed cache.
  const cleanupAndExit = () => {
    stopHlsStreams();
    if (fs.existsSync(CACHE_BASE)) {
      try {
        fs.rmSync(CACHE_BASE, { recursive: true, force: true });
      } catch { }
    }
    process.exit(0);
  };
  process.on("SIGINT", cleanupAndExit);
  process.on("SIGTERM", cleanupAndExit);

  const httpServer = createServer((req, res) => {
    if (require("./tv-cors.cjs")(req, res)) return;
    const parsedUrl = parse(req.url!, true);

    // Handle Socket.io path specifically
    if (parsedUrl.pathname?.startsWith("/socket.io/")) {
      return;
    }

    handle(req, res, parsedUrl);
  });

  const io = new SocketIOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
    transports: ["websocket", "polling"],
    pingInterval: PING_INTERVAL,
    pingTimeout: PING_TIMEOUT,
    maxHttpBufferSize: MESSAGE_MAX,
  });

  // Not before Next has loaded .env: these read it when loaded, and so must use the same folder as the pages.
  const [{ getDb }, { FFPROBE }, { probe }] = await Promise.all([import("./lib/db"), import("./lib/ffmpeg"), import("./lib/media/probe")]);
  // One column: getMediaById also looks on disk (a sync stat) for whether the file is there, on the thread that keeps parties in time.
  const fileOf = (mediaId: number) => (getDb().sqliteDb
    .prepare("SELECT filepath FROM media_assets WHERE id = ?").get(mediaId) as { filepath: string } | undefined)?.filepath ?? null;
  // The routes' probe cache (a globalThis singleton): a title opened in the library is not probed again for its party.
  const durations = probedDurations({ ffprobe: FFPROBE, fileOf, seconds: async (file) => (await probe(file)).duration });
  const party = attachParty(io, { durationOf: durations.durationOf, mediaExists: (mediaId) => fileOf(mediaId) !== null });
  attachVoice(io, party);
  process.on("exit", durations.close);

  io.on("connection", (socket) => {
    for (const event of OLD_EVENTS) {
      socket.on(event, (...args: unknown[]) => {
        const reply = args[args.length - 1];
        if (typeof reply === "function") reply({ success: false, error: "Update the TV app" });
      });
    }
  });

  const PORT = parseInt(process.env.PORT as string, 10) || 2886;
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`> VidLock ready on http://localhost:${PORT} and network http://[IP-Address]:${PORT}`);
  });
});

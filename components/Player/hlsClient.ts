// The solo player's side of /api/hls (spec 11.10): where the stream really starts, read from its playlist, and a
// keep-alive read so a paused viewer's stream is not purged (the server removes a stream 10 min after its last access).

/** How often a mounted HLS source reads its playlist; the server purges a stream after 10 min without one. */
export const KEEPALIVE_MS = 60_000;
const RETRY_MS = 1_000;
const ATTEMPTS = 5;

export interface StreamStart {
  /** Movie time at element time 0. */
  start: number;
  /** False when the server could not measure it (yet) or the read failed: then it is the position asked. */
  measured: boolean;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The start in a playlist response, when the server measured it. */
async function readStart(res: Response): Promise<number | null> {
  await res.body?.cancel().catch(() => {});
  if (!res.ok || res.headers.get("X-HLS-Start-Measured") === "0") return null;
  const start = parseFloat(res.headers.get("X-HLS-Actual-Start") ?? "");
  return Number.isFinite(start) ? start : null;
}

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

/**
 * Reads the playlist (which also starts the stream) for its X-HLS-Actual-Start. A failed read, or a start the server
 * could not measure yet, is tried again; after `attempts` the position asked is used.
 */
export async function fetchStreamStart(
  url: string,
  asked: number,
  opts: { fetch?: Fetch; signal?: AbortSignal; attempts?: number; retryMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<StreamStart> {
  const doFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const sleep = opts.sleep ?? ((ms: number) => wait(ms, opts.signal));
  const attempts = opts.attempts ?? ATTEMPTS;
  for (let i = 0; i < attempts && !opts.signal?.aborted; i++) {
    if (i > 0) await sleep(opts.retryMs ?? RETRY_MS);
    try {
      const start = await readStart(await doFetch(url, { signal: opts.signal, cache: "no-store" }));
      if (start !== null) return { start, measured: true };
    } catch { /* tried again */ }
  }
  return { start: asked, measured: false };
}

/**
 * Reads the playlist every KEEPALIVE_MS while an HLS source is mounted, so the stream counts as accessed even while
 * paused. A measured start it reads is passed on (it corrects a start that was not measured at first).
 * Returns the function that stops it.
 */
export function keepStreamAlive(
  url: string,
  onStart: (s: StreamStart) => void,
  opts: { fetch?: Fetch; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval } = {},
): () => void {
  const doFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const every = opts.setInterval ?? setInterval;
  const stop = opts.clearInterval ?? clearInterval;
  const timer = every(() => {
    doFetch(url, { cache: "no-store" })
      .then(readStart)
      .then((start) => { if (start !== null) onStart({ start, measured: true }); })
      .catch(() => { /* the next one */ });
  }, KEEPALIVE_MS);
  return () => stop(timer);
}

import crypto from "crypto";
import { getConfig, setConfig } from "./db";

/**
 * Pairing a TV with this server. The PC settings page makes a short code; the TV sends it once and gets a token,
 * which it then sends on every request (`X-Vidlock-TV`), so that a page of another website (which can also send
 * `Origin: null`) cannot pass for the TV. Only the sha256 of each token is kept.
 */

export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;
export const CODE_TTL_MS = 300_000;
/** Wrong attempts that end the current code. */
const CODE_TRIES = 5;
/** Wrong attempts in total, whatever the code, within the window. */
const FAILURES_MAX = 20;
const FAILURES_WINDOW_MS = 600_000;
export const PAIRINGS_MAX = 10;
const SEEN_EVERY_MS = 60_000;
const NAME_MAX = 40;
const CONFIG_KEY = "tv_pairings";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface Pairing { id: string; name: string; hash: string; createdAt: number; lastSeen: number }
export type PublicPairing = Omit<Pairing, "hash">;

interface State {
  code: { value: string; expiresAt: number; wrong: number } | null;
  failures: number[];
  list: Pairing[] | null;
}

/** One state for the whole process: Next's route bundles and server.ts load this file as separate modules. */
function state(): State {
  const g = globalThis as unknown as Record<symbol, State | undefined>;
  const key = Symbol.for("vidlock.tvPairing");
  return (g[key] ??= { code: null, failures: [], list: null });
}

function list(): Pairing[] {
  const s = state();
  if (s.list) return s.list;
  let parsed: unknown = [];
  try { parsed = JSON.parse(getConfig(CONFIG_KEY) || "[]"); } catch { parsed = []; }
  s.list = Array.isArray(parsed) ? parsed.filter((p): p is Pairing =>
    !!p && typeof p.id === "string" && typeof p.hash === "string" && typeof p.name === "string"
    && typeof p.createdAt === "number" && typeof p.lastSeen === "number") : [];
  return s.list;
}

function save(): void {
  setConfig(CONFIG_KEY, JSON.stringify(list()));
}

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

/** Cleaned like a member's name: no control or format characters, at most 40 characters, "TV" when empty. */
function cleanName(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
  return Array.from(text || "TV").slice(0, NAME_MAX).join("").trim() || "TV";
}

/** A new code; the previous one stops working. */
export function newCode(): { code: string; expiresAt: number } {
  let value = "";
  for (let i = 0; i < CODE_LENGTH; i++) value += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  const expiresAt = Date.now() + CODE_TTL_MS;
  state().code = { value, expiresAt, wrong: 0 };
  return { code: value, expiresAt };
}

/** When the current code ends, or null when there is none. */
export function codeExpiresAt(): number | null {
  const c = state().code;
  return c && c.expiresAt > Date.now() ? c.expiresAt : null;
}

/** The token for a right code (once), else null. */
export function pair(code: unknown, name: unknown): { token: string; id: string } | null {
  const s = state();
  const now = Date.now();
  s.failures = s.failures.filter((t) => now - t < FAILURES_WINDOW_MS);
  if (s.failures.length >= FAILURES_MAX) return null;

  const current = s.code && s.code.expiresAt > now ? s.code : null;
  if (!current) s.code = null;
  const sent = Buffer.from(typeof code === "string" ? code.trim().toUpperCase() : "");
  const expected = Buffer.from(current ? current.value : "");
  const right = current !== null && sent.length === expected.length && crypto.timingSafeEqual(sent, expected);
  if (!right) {
    s.failures.push(now);
    if (current && ++current.wrong >= CODE_TRIES) s.code = null;
    return null;
  }

  s.code = null;
  const token = crypto.randomBytes(32).toString("base64url");
  const id = crypto.randomUUID();
  const all = list();
  all.push({ id, name: cleanName(name), hash: sha256(token), createdAt: now, lastSeen: now });
  all.sort((a, b) => a.createdAt - b.createdAt);
  while (all.length > PAIRINGS_MAX) all.shift();
  save();
  return { token, id };
}

/** Whether this is the token of a paired TV. Notes when the TV was last seen, at most once a minute. */
export function tvTokenValid(token: unknown): boolean {
  if (typeof token !== "string" || !TOKEN.test(token)) return false;
  const hash = sha256(token);
  const found = list().find((p) => p.hash === hash);
  if (!found) return false;
  const now = Date.now();
  if (now - found.lastSeen >= SEEN_EVERY_MS) {
    found.lastSeen = now;
    save();
  }
  return true;
}

export function pairings(): PublicPairing[] {
  return list().map(({ id, name, createdAt, lastSeen }) => ({ id, name, createdAt, lastSeen }));
}

export function unpair(id: string): boolean {
  const all = list();
  const at = all.findIndex((p) => p.id === id);
  if (at === -1) return false;
  all.splice(at, 1);
  save();
  return true;
}

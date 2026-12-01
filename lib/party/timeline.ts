import { LEAD_MAX, LEAD_MIN, type Timeline } from './protocol';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const limit = (t: Timeline, p: number) => clamp(p, 0, t.duration > 0 ? t.duration : Infinity);

/** Movie position (s) at server time `now` (ms). Playback advances from `at`, never before it. */
export function positionAt(t: Timeline, now: number): number {
  const elapsed = t.playing ? Math.max(0, now - t.at) / 1000 : 0;
  return limit(t, t.position + elapsed);
}

/** Slowest member's round trip, clamped to LEAD_MIN..LEAD_MAX. */
export function leadFor(rtts: number[]): number {
  const finite = rtts.filter(Number.isFinite);
  return clamp(finite.length ? Math.max(...finite) : 0, LEAD_MIN, LEAD_MAX);
}

/** Moment a command issued at `now` takes effect; never before the current timeline's `at`. */
export function nextAt(t: Timeline, now: number, lead: number): number {
  return Math.max(t.at, now + lead);
}

export function applyPlay(t: Timeline, at: number): Timeline {
  const p = positionAt(t, at);
  const restart = t.duration > 0 && p >= t.duration;
  return { ...t, rev: t.rev + 1, playing: true, intent: true, position: restart ? 0 : p, at };
}

export function applyPause(t: Timeline, at: number): Timeline {
  return { ...t, rev: t.rev + 1, playing: false, intent: false, position: positionAt(t, at), at };
}

export function applySeek(t: Timeline, to: number, at: number): Timeline {
  const position = Number.isFinite(to) ? limit(t, to) : positionAt(t, at);
  return { ...t, rev: t.rev + 1, position, at };
}

/** Null until playback reaches the end; then a stopped timeline at the exact end moment. */
export function applyEnd(t: Timeline, now: number): Timeline | null {
  if (!t.playing || t.duration <= 0 || positionAt(t, now) < t.duration) return null;
  const at = t.at + (t.duration - t.position) * 1000;
  return { ...t, rev: t.rev + 1, playing: false, intent: false, position: t.duration, at };
}

/** Accepted timelines ordered by `at`, so every pending step takes effect at its moment. */
export class TimelineQueue {
  private steps: Timeline[] = [];

  accept(t: Timeline): boolean {
    const known = this.steps.find((s) => s.rev === t.rev);
    if (known) {
      known.serverTime = t.serverTime;
      return false;
    }
    const latest = this.latest();
    if (latest && t.rev < latest.rev) return false;
    let i = this.steps.length;
    while (i > 0 && this.steps[i - 1].at > t.at) i--;
    this.steps.splice(i, 0, t);
    return true;
  }

  /** Last step whose `at` has passed; before the first, the first accepted. Drops earlier steps. */
  active(now: number): Timeline | null {
    if (!this.steps.length) return null;
    let i = 0;
    while (i + 1 < this.steps.length && this.steps[i + 1].at <= now) i++;
    this.steps.splice(0, i); // i is 0 until a step has taken effect
    return this.steps[0];
  }

  nextChangeAfter(now: number): number | null {
    return this.steps.find((s) => s.at > now)?.at ?? null;
  }

  latest(): Timeline | null {
    return this.steps.reduce<Timeline | null>((m, s) => (!m || s.rev > m.rev ? s : m), null);
  }

  reset(): void {
    this.steps = [];
  }
}

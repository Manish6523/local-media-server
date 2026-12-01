import {
  CLOCK_SAMPLES, CLOCK_WALL_EXTRA, CLOCK_CONTRADICTION,
} from './protocol';

interface Sample { offset: number; rtt: number }

/** Estimate of the server clock. `mono` is performance.now(), `wall` is Date.now(). */
export class ServerClock {
  private samples: Sample[] = [];
  private last: { mono: number; wall: number } | null = null;

  /** sent and received are on the mono base; server is the server's clock at reply time. */
  add(sent: number, server: number, received: number): void {
    const rtt = received - sent;
    if (!Number.isFinite(rtt) || !Number.isFinite(server) || rtt < 0) return;
    this.samples.push({ offset: server - (sent + received) / 2, rtt });
    if (this.samples.length > CLOCK_SAMPLES) this.samples.shift();
  }

  private best(): Sample | null {
    if (this.samples.length === 0) return null;
    let best = this.samples[0];
    for (const s of this.samples) if (s.rtt <= best.rtt) best = s;
    return best;
  }

  /** Estimated server time at `mono`, or null with no samples: do not schedule against the server yet. */
  now(mono: number): number | null {
    const b = this.best();
    return b ? mono + b.offset : null;
  }


  /** Median round trip of the retained samples (ms), or null. Reported to the server. */
  rtt(): number | null {
    if (this.samples.length === 0) return null;
    const r = this.samples.map((s) => s.rtt).sort((a, b) => a - b);
    const m = r.length >> 1;
    return r.length % 2 ? r[m] : (r[m - 1] + r[m]) / 2;
  }

  /** Forget everything (estimate and suspicious baseline); call when the estimate is known wrong. */
  reset(): void {
    this.samples = [];
    this.last = null;
  }

  /**
   * True once when wall time advanced over CLOCK_WALL_EXTRA more than mono since the previous
   * call: mono stopped (sleep) so the estimate is wrong; caller should reset() and re-ping.
   * A mono gap with a matching wall gap (throttled timer, or sleep while mono kept counting)
   * leaves the offset right and is not suspicious; the caller may re-ping without reset.
   * A wall clock moving backwards is not suspicious. First call after construction/reset is false.
   */
  suspicious(mono: number, wall: number): boolean {
    const prev = this.last;
    this.last = { mono, wall };
    if (!prev) return false;
    return (wall - prev.wall) - (mono - prev.mono) > CLOCK_WALL_EXTRA;
  }

  /**
   * True when a broadcast's serverTime is ahead of the estimate by more than CLOCK_CONTRADICTION
   * plus half the best sample's round trip (the largest error that sample can have). Delay
   * only makes broadcasts late, so lateness never contradicts. Caller should reset() and re-ping.
   * False with no estimate.
   */
  contradicts(mono: number, serverTime: number): boolean {
    const b = this.best();
    return b !== null && serverTime - (mono + b.offset) > CLOCK_CONTRADICTION + b.rtt / 2;
  }
}

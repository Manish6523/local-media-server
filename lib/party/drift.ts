// When drift is worth a correction: how far off for how long, and how soon after the last one. Times are ms.
export const RATE_DONE = 0.03;

const CHECKS = 3;
const NONE_PC = 0.05;
const NONE_TV = 0.15;
const RATE_LIMIT = 0.25;
const HOLD_LIMIT = 1;
const SPACING_PC = 2000;
const SPACING_TV = 5000;
const BACKOFF = [2000, 4000, 8000, 16_000];
const BACKOFF_RESET = 10_000;
/** A stall or seek without progress for this long ends only by another seek; twice as long after each such seek. */
const ESCAPE_MIN = 8000;
const ESCAPE_MAX = 64_000;

export type DriftVerdict = 'near' | 'wait' | 'small' | 'jump';

export class DriftJudge {
  private side = 0;
  private out = 0;
  private far = 0;
  private jumps = 0;
  private escapes = 0;
  private lastJump = -Infinity;
  private lastCorrection = -Infinity;
  private inSyncSince: number | null = null;

  /** `d`: seconds behind, at one check. `far` is true on every check in the jump band. */
  judge(d: number, now: number, canChangeRate: boolean): { verdict: DriftVerdict; far: boolean } {
    const off = Math.abs(d);
    const isNear = off < (canChangeRate ? NONE_PC : NONE_TV);
    const limit = canChangeRate ? RATE_LIMIT : d < 0 ? HOLD_LIMIT : 0;
    const isFar = !isNear && off > limit;

    this.inSyncSince = isNear ? this.inSyncSince ?? now : null;
    if (this.inSyncSince !== null && now - this.inSyncSince >= BACKOFF_RESET) this.jumps = this.escapes = 0;

    const side = Math.sign(d);
    if (side !== this.side) this.out = this.far = 0;
    this.side = side;
    this.out = isNear ? 0 : this.out + 1;
    this.far = isFar ? this.far + 1 : 0;
    const verdict = this.far >= CHECKS ? 'jump' : isNear ? 'near' : isFar || this.out < CHECKS ? 'wait' : 'small';
    return { verdict, far: isFar };
  }

  /** Drift has to persist anew. */
  restart(): void {
    this.side = this.out = this.far = 0;
    this.inSyncSince = null;
  }

  /** The backoff and the escapes are within one rev. */
  newRev(): void {
    this.jumps = this.escapes = 0;
    this.lastJump = -Infinity;
  }

  mayCorrect(now: number, canChangeRate: boolean): boolean {
    return now - this.lastCorrection >= (canChangeRate ? SPACING_PC : SPACING_TV);
  }

  mayJump(now: number, canChangeRate: boolean): boolean {
    const backoff = this.jumps ? BACKOFF[Math.min(this.jumps, BACKOFF.length) - 1] : 0;
    return this.mayCorrect(now, canChangeRate) && now - this.lastJump >= backoff;
  }

  corrected(now: number): void {
    this.lastCorrection = now;
  }

  jumped(now: number): void {
    this.jumps++;
    this.lastJump = this.lastCorrection = now;
  }

  /** How long a stall or seek may go without progress. */
  escapeAfter(): number {
    return Math.min(ESCAPE_MAX, ESCAPE_MIN * 2 ** this.escapes);
  }

  /** A jump out of it. */
  escaped(now: number): void {
    this.escapes++;
    this.jumped(now);
  }
}

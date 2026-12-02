// A page that is leaving says so several times (hidden, pagehide, unmount): one save is enough.

/** Within `windowMs` of the last final save, at the same position (within `same` s), no other is sent. */
export class FinalSaveGate {
  private last: { at: number; position: number } | null = null;

  constructor(private readonly windowMs = 1000, private readonly same = 0.5) {}

  pass(position: number, now: number): boolean {
    const { last } = this;
    if (last && now - last.at < this.windowMs && Math.abs(position - last.position) < this.same) return false;
    this.last = { at: now, position };
    return true;
  }
}

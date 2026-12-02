// What seeking and starting cost on this device (ms), learned from clean examples.
const SAMPLES = 5;

/** The median of the last 5, so one bad example changes nothing. */
export class Cost {
  private samples: number[] = [];

  /** `sampleMax` limits each example, `useMax` what is made of them. */
  constructor(private readonly sampleMax: number, private readonly useMax: number) {}

  learn(ms: number): void {
    this.samples.push(Math.min(this.sampleMax, Math.max(0, ms)));
    if (this.samples.length > SAMPLES) this.samples.shift();
  }

  /** How many examples it has. */
  count(): number {
    return this.samples.length;
  }

  /** While nothing is known, what `other` says, up to `most`, else 0. Of an even number, the lower one in the middle. */
  value(other?: Cost, most = Infinity): number {
    const s = [...this.samples].sort((a, b) => a - b);
    return s.length ? Math.min(this.useMax, s[(s.length - 1) >> 1]) : Math.min(most, other?.value() ?? 0);
  }
}

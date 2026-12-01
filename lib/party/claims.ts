// Requests for a seat that may be sent again because their answer was lost. The id the client made up for the
// request leads back to the seat it was given, until the client shows that it has it.

/** `token` is null until there is a seat. */
export interface Claim { token: string | null; at: number; spent: boolean }

const LIFETIME = 60_000;

export class Claims {
  private readonly claims = new Map<string, Claim>();

  constructor(private readonly now: () => number) {}

  find(id: string): Claim | null {
    const c = this.claims.get(id);
    return c && this.now() - c.at < LIFETIME ? c : null;
  }

  /** A new one, or the one there is, with its time starting over. */
  open(id: string): Claim {
    const known = this.find(id);
    if (known) {
      known.at = this.now();
      return known;
    }
    for (const [old, c] of this.claims) if (this.now() - c.at >= LIFETIME) this.claims.delete(old);
    const claim: Claim = { token: null, at: this.now(), spent: false };
    this.claims.set(id, claim);
    return claim;
  }

  /** There is a seat, and from now on this long to ask for it again. */
  fulfil(claim: Claim, token: string): void {
    claim.token = token;
    claim.at = this.now();
  }

  /** Somebody has used this token. */
  spend(token: string): void {
    for (const c of this.claims.values()) if (c.token === token) c.spent = true;
  }

  clear(): void {
    this.claims.clear();
  }
}

import { createHmac, randomBytes } from "node:crypto";

// Rate limits, in memory only. An IP address is never kept: it is turned into an HMAC under a
// random key that exists only in this process and is replaced every day, so yesterday's counters
// can't be matched to today's and nothing on disk links an address to anything. A counter is
// forgotten when its window ends; windows keyed by address are at most 10 minutes.

export interface Limit {
  max: number;
  windowMs: number;
}

/** docs/plans/chat-app-plan.md section 11. */
export const LIMITS = {
  enroll: { max: 10, windowMs: 60_000 },
  login: { max: 10, windowMs: 60_000 },
  username: { max: 30, windowMs: 60_000 },
  /** Every request from one address, a backstop under the specific ones. */
  request: { max: 600, windowMs: 60_000 },
  /** Per account. */
  message: { max: 60, windowMs: 60_000 },
  keys: { max: 30, windowMs: 3600_000 },
} satisfies Record<string, Limit>;

export type Bucket = keyof typeof LIMITS;

export class RateLimiter {
  private key = randomBytes(32);
  private keyDay = "";
  private readonly counters = new Map<string, { n: number; resetAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** The address, as an opaque id that only lives as long as today's key. */
  addressId(ip: string): string {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.keyDay) {
      this.key = randomBytes(32);
      this.keyDay = today;
      // Counters under the old key can never match again; drop them now.
      for (const k of this.counters.keys()) if (k.includes(":ip:")) this.counters.delete(k);
    }
    return "ip:" + createHmac("sha256", this.key).update(ip).digest("base64url");
  }

  /** Count one hit; false when over the limit. `who` is an addressId or "acct:<id>". */
  hit(bucket: Bucket, who: string): boolean {
    const { max, windowMs } = LIMITS[bucket];
    const k = `${bucket}:${who}`;
    const now = this.now();
    const c = this.counters.get(k);
    if (!c || c.resetAt <= now) {
      this.counters.set(k, { n: 1, resetAt: now + windowMs });
      return true;
    }
    c.n++;
    return c.n <= max;
  }

  sweep(): number {
    const now = this.now();
    let n = 0;
    for (const [k, c] of this.counters) {
      if (c.resetAt > now) continue;
      this.counters.delete(k);
      n++;
    }
    return n;
  }

  get size(): number {
    return this.counters.size;
  }
}

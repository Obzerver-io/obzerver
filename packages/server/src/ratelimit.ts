// In-memory rate limits (one server process; nothing to configure). Token buckets: `capacity` requests
// at once, refilled at `perSecond`. take() says whether a request may go ahead, and if not, when to retry.

export interface Bucket { capacity: number; perSecond: number }

export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private sweeps = 0;

  constructor(private readonly bucket: Bucket) {}

  /** Use one token for `key`. Returns 0 when allowed, otherwise seconds until a token is available. */
  take(key: string, now = Date.now(), cost = 1): number {
    const { capacity, perSecond } = this.bucket;
    if (!(capacity > 0) || !(perSecond > 0)) return 0;
    const b = this.buckets.get(key) ?? { tokens: capacity, at: now };
    b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    this.buckets.set(key, b);
    if (++this.sweeps % 1000 === 0) this.sweep(now);
    if (b.tokens >= cost) { b.tokens -= cost; return 0; }
    return Math.max(1, Math.ceil((cost - b.tokens) / perSecond));
  }

  /** Seconds until `key` may try again, without using a token. */
  peek(key: string, now = Date.now()): number {
    const b = this.buckets.get(key);
    if (!b) return 0;
    const tokens = Math.min(this.bucket.capacity, b.tokens + ((now - b.at) / 1000) * this.bucket.perSecond);
    return tokens >= 1 ? 0 : Math.max(1, Math.ceil((1 - tokens) / this.bucket.perSecond));
  }

  reset(key: string): void { this.buckets.delete(key); }

  /** Forget buckets that have refilled completely. */
  private sweep(now: number): void {
    const full = this.bucket.capacity / this.bucket.perSecond * 1000;
    for (const [k, b] of this.buckets) if (now - b.at > full) this.buckets.delete(k);
  }
}

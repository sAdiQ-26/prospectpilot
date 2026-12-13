/**
 * Fixed-window, in-memory rate limiter keyed by client identifier.
 *
 * Protects the LLM- and provider-backed search endpoint from abuse in a
 * single-instance deployment. For multi-instance / serverless production use,
 * replace with a shared store (e.g. Redis / Upstash) — see README.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** `limit` may be passed per call so configuration changes apply without a restart. */
  check(key: string, limit: number = this.limit): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const t = this.now();
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + this.windowMs };
      this.hits.set(key, entry);
    }
    if (this.hits.size > 10_000) this.prune(t);

    if (entry.count >= limit) {
      return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil((entry.resetAt - t) / 1000) };
    }
    entry.count++;
    return { allowed: true, remaining: limit - entry.count, retryAfterSeconds: 0 };
  }

  private prune(t: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
  }
}

/**
 * Client key for rate limiting.
 *
 * X-Forwarded-For / X-Real-IP are client-controlled unless a trusted proxy
 * overwrites them, so they are only used when `trustProxyHeaders` is set
 * (automatically on Vercel; TRUST_PROXY_HEADERS=true elsewhere). Otherwise all
 * clients share one quota: stricter, but it can't be bypassed by spoofing.
 */
export function clientKey(headers: Headers, trustProxyHeaders: boolean): string {
  if (!trustProxyHeaders) return "shared";
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || "shared";
}

/** Process-wide limiters (survive dev hot reloads). */
const g = globalThis as unknown as { __ppLimiters?: Record<string, RateLimiter> };
export function sharedLimiter(name: string, windowMs = 60_000): RateLimiter {
  g.__ppLimiters ??= {};
  return (g.__ppLimiters[name] ??= new RateLimiter(10, windowMs));
}

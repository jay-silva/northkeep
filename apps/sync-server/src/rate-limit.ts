

export interface RateLimiter {

  check(key: string): number | null;
}

export interface RateLimitOptions {

  limit: number;
  windowMs: number;

  maxKeys?: number;

  now?: () => number;
}

export function createRateLimiter(options: RateLimitOptions): RateLimiter {
  const { limit, windowMs, maxKeys = 10_000, now = Date.now } = options;
  const hits = new Map<string, number[]>();

  return {
    check(key: string): number | null {
      const t = now();
      const cutoff = t - windowMs;
      let stamps = hits.get(key);
      if (stamps) {

        let firstLive = 0;
        while (firstLive < stamps.length && (stamps[firstLive] as number) <= cutoff) firstLive++;
        if (firstLive > 0) stamps.splice(0, firstLive);
      } else {
        if (hits.size >= maxKeys) evictStalest(hits);
        stamps = [];
        hits.set(key, stamps);
      }
      if (stamps.length >= limit) {
        const oldest = stamps[0] as number;
        return Math.max(1, Math.ceil((oldest + windowMs - t) / 1000));
      }
      stamps.push(t);

      hits.delete(key);
      hits.set(key, stamps);
      return null;
    },
  };
}

function evictStalest(hits: Map<string, number[]>): void {
  const first = hits.keys().next();
  if (!first.done) hits.delete(first.value);
}

export function rateLimitFromEnv(raw: string | undefined, defaultLimit: number): number | null {
  if (raw === undefined || raw.trim() === '') return defaultLimit;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return defaultLimit;
  return n === 0 ? null : n;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function getRateLimitConfig(): { limit: number; windowMs: number } {
  const limit = Number.parseInt(process.env.RATE_LIMIT_MAX ?? "10", 10);
  const windowSeconds = Number.parseInt(
    process.env.RATE_LIMIT_WINDOW_SECONDS ?? "600",
    10,
  );

  return {
    limit: Number.isFinite(limit) && limit > 0 ? limit : 10,
    windowMs:
      (Number.isFinite(windowSeconds) && windowSeconds > 0
        ? windowSeconds
        : 600) * 1000,
  };
}

/**
 * Простое фиксированное окно в памяти процесса. Подходит для локального
 * запуска и служит базовой защитой от случайного перерасхода. На нескольких
 * serverless-инстансах счётчики не разделяются — это отражено в README.
 */
export function checkRateLimit(
  key: string,
  options: { limit: number; windowMs: number; now?: number },
): RateLimitResult {
  const now = options.now ?? Date.now();
  const existing = buckets.get(key);

  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + options.windowMs });
    return { allowed: true, remaining: options.limit - 1, retryAfterSeconds: 0 };
  }

  if (existing.count >= options.limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: options.limit - existing.count,
    retryAfterSeconds: 0,
  };
}

export function resetRateLimitStore(): void {
  buckets.clear();
}

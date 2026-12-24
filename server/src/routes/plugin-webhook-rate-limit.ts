export interface PluginWebhookRateLimitOptions {
  maxRequests?: number;
  windowMs?: number;
  maxTrackedKeys?: number;
  now?: () => number;
}

export const DEFAULT_PLUGIN_WEBHOOK_RATE_LIMIT_MAX_REQUESTS = 60;
export const DEFAULT_PLUGIN_WEBHOOK_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_PLUGIN_WEBHOOK_RATE_LIMIT_MAX_TRACKED_KEYS = 10_000;

export type PluginWebhookRateLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

interface Bucket {
  windowStart: number;
  count: number;
}

/**
 * Bounded per-key fixed-window rate limiter for public plugin webhook ingress.
 * Evicts expired entries before capping tracked keys so spoofed client IPs
 * cannot grow memory unboundedly.
 */
export function createPluginWebhookRateLimiter(
  options: PluginWebhookRateLimitOptions = {},
) {
  const maxRequests = Math.max(
    1,
    Math.floor(options.maxRequests ?? DEFAULT_PLUGIN_WEBHOOK_RATE_LIMIT_MAX_REQUESTS),
  );
  const windowMs = Math.max(
    1,
    Math.floor(options.windowMs ?? DEFAULT_PLUGIN_WEBHOOK_RATE_LIMIT_WINDOW_MS),
  );
  const maxTrackedKeys = Math.max(
    1,
    Math.floor(options.maxTrackedKeys ?? DEFAULT_PLUGIN_WEBHOOK_RATE_LIMIT_MAX_TRACKED_KEYS),
  );
  const now = options.now ?? (() => Date.now());
  const buckets = new Map<string, Bucket>();

  return {
    consume(key: string): PluginWebhookRateLimitDecision {
      const current = now();
      const existing = buckets.get(key);
      if (!existing || current - existing.windowStart >= windowMs) {
        if (existing) buckets.delete(key);
        if (buckets.size >= maxTrackedKeys) {
          for (const [entryKey, entry] of buckets) {
            if (current - entry.windowStart >= windowMs) {
              buckets.delete(entryKey);
            }
          }
          while (buckets.size >= maxTrackedKeys) {
            const oldestKey = buckets.keys().next().value;
            if (oldestKey === undefined) break;
            buckets.delete(oldestKey);
          }
        }
        buckets.set(key, { windowStart: current, count: 1 });
        return { allowed: true };
      }

      if (existing.count >= maxRequests) {
        const remainingMs = Math.max(1, windowMs - (current - existing.windowStart));
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        };
      }

      existing.count += 1;
      return { allowed: true };
    },
  };
}

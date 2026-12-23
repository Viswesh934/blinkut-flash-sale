import type { Redis } from '@upstash/redis';

export interface SpikeCheckResult {
  allowed: boolean;
  reason?: 'rate_limited' | 'waiting_room' | 'sold_out';
  retryAfterSec?: number;
}

const USER_RPS_LIMIT = 10;
const PRODUCT_RPS_LIMIT = 200;

/**
 * Single-roundtrip Upstash Redis guard for POST /api/cart/reserve:
 *   1. Sold-out short-circuit (409)
 *   2. Per-user rate limit (429 Retry-After: 1)
 *   3. Per-product waiting-room admission gate (429 Retry-After: 2)
 *
 * Fails open on Redis errors because DynamoDB ConditionExpression
 * remains the strongly consistent zero-oversell boundary.
 */
export async function checkSpikeGuard(
  redis: Redis | null,
  userId: string,
  storeId: string,
  productId: string
): Promise<SpikeCheckResult> {
  if (!redis) {
    return { allowed: true };
  }

  const bucketSec = Math.floor(Date.now() / 1000);
  const soldOutKey = `soldout:${storeId}:${productId}`;
  const userKey = `rl:user:${userId}:${bucketSec}`;
  const productKey = `wr:prod:${storeId}:${productId}:${bucketSec}`;

  try {
    const pipeline = redis.pipeline();
    pipeline.get(soldOutKey);
    pipeline.incr(userKey);
    pipeline.expire(userKey, 2);
    pipeline.incr(productKey);
    pipeline.expire(productKey, 2);

    const results = await pipeline.exec();
    const isSoldOut = results[0];
    const userCount = Number(results[1] ?? 0);
    const productCount = Number(results[3] ?? 0);

    if (isSoldOut === '1' || isSoldOut === 1) {
      return { allowed: false, reason: 'sold_out' };
    }

    if (userCount > USER_RPS_LIMIT) {
      return { allowed: false, reason: 'rate_limited', retryAfterSec: 1 };
    }

    if (productCount > PRODUCT_RPS_LIMIT) {
      return { allowed: false, reason: 'waiting_room', retryAfterSec: 2 };
    }

    return { allowed: true };
  } catch {
    // Fail open: DynamoDB still enforces zero oversell
    return { allowed: true };
  }
}

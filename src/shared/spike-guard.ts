import type { Redis } from '@upstash/redis';

export interface SpikeCheckResult {
  allowed: boolean;
  reason?: 'rate_limited' | 'waiting_room' | 'sold_out';
  retryAfterSec?: number;
}

const USER_CAPACITY = 10;
const USER_REFILL_PER_MS = 10 / 1000; // 10 req/sec sustained, burst up to 10
const PROD_CAPACITY = 200;
const PROD_REFILL_PER_MS = 200 / 1000; // 200 req/sec sustained per hot store+product

/**
 * Atomic single-roundtrip Upstash Redis Lua script:
 *   1. Sold-out short-circuit -> returns 1 (409)
 *   2. Per-user Token Bucket   -> returns 2 (429 Retry-After: 1)
 *   3. Per-product Token Bucket (waiting room) -> returns 3 (429 Retry-After: 2)
 *   4. Otherwise consumes 1 token from both buckets -> returns 0 (allowed)
 */
const TOKEN_BUCKET_LUA = `
local soldOut = redis.call('GET', KEYS[1])
if soldOut == '1' then
  return 1
end

local nowMs = tonumber(ARGV[1])

local function refill(key, cap, rate)
  local data = redis.call('HMGET', key, 'tokens', 'ts')
  local tokens = tonumber(data[1])
  local ts = tonumber(data[2])
  if tokens == nil or ts == nil then
    return cap
  end
  local elapsed = math.max(0, nowMs - ts)
  return math.min(cap, tokens + elapsed * rate)
end

local userCap = tonumber(ARGV[2])
local userRate = tonumber(ARGV[3])
local prodCap = tonumber(ARGV[4])
local prodRate = tonumber(ARGV[5])

local userTokens = refill(KEYS[2], userCap, userRate)
local prodTokens = refill(KEYS[3], prodCap, prodRate)

if userTokens < 1 then
  return 2
end
if prodTokens < 1 then
  return 3
end

redis.call('HMSET', KEYS[2], 'tokens', userTokens - 1, 'ts', nowMs)
redis.call('PEXPIRE', KEYS[2], 10000)

redis.call('HMSET', KEYS[3], 'tokens', prodTokens - 1, 'ts', nowMs)
redis.call('PEXPIRE', KEYS[3], 10000)

return 0
`;

/**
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

  try {
    const code = Number(
      await redis.eval(
        TOKEN_BUCKET_LUA,
        [
          `soldout:${storeId}:${productId}`,
          `tb:user:${userId}`,
          `tb:prod:${storeId}:${productId}`,
        ],
        [
          String(Date.now()),
          String(USER_CAPACITY),
          String(USER_REFILL_PER_MS),
          String(PROD_CAPACITY),
          String(PROD_REFILL_PER_MS),
        ]
      )
    );

    if (code === 1) return { allowed: false, reason: 'sold_out' };
    if (code === 2) return { allowed: false, reason: 'rate_limited', retryAfterSec: 1 };
    if (code === 3) return { allowed: false, reason: 'waiting_room', retryAfterSec: 2 };
    return { allowed: true };
  } catch {
    // Fail open: DynamoDB still enforces zero oversell
    return { allowed: true };
  }
}

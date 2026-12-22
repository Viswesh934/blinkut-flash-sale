import { Redis } from '@upstash/redis';

let redisInstance: Redis | null = null;

/**
 * Returns a singleton Upstash Redis REST client.
 * Using REST avoids TCP connection-pool exhaustion and VPC/NAT costs in Lambda.
 */
export function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.replace(/^['"]|['"]$/g, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.replace(/^['"]|['"]$/g, '');

  if (!url || !token) {
    return null;
  }

  if (!redisInstance) {
    redisInstance = new Redis({ url, token });
  }
  return redisInstance;
}

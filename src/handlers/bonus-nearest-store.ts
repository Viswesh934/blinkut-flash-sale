import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { getCorrelationId, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';
import { getRedis } from '../shared/redis.js';
import type { CatalogProduct } from './catalog-consumer.js';

const GEO_KEY = 'stores:geo';

// Seeded dark-store coordinates (Bengaluru cluster) for nearest-store fulfillment demo
const DARK_STORES: Array<{ id: string; lng: number; lat: number }> = [
  { id: 'store_indiranagar', lng: 77.6412, lat: 12.9719 },
  { id: 'store_koramangala', lng: 77.6245, lat: 12.9352 },
  { id: 'store_hsr', lng: 77.6476, lat: 12.9121 },
  { id: 'store_jayanagar', lng: 77.5838, lat: 12.9299 },
  { id: 'store_whitefield', lng: 77.7499, lat: 12.9698 },
];

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
  const start = Date.now();
  const correlationId = getCorrelationId(event);
  let statusCode = 200;

  try {
    const storeId = event.pathParameters?.storeId;
    const productId = event.queryStringParameters?.product_id;
    if (!storeId || !productId) {
      statusCode = 400;
      return jsonResponse(400, { error: 'storeId and product_id query param are required' }, correlationId);
    }

    const redis = getRedis();
    if (!redis) {
      statusCode = 503;
      return jsonResponse(503, { error: 'Geo index unavailable' }, correlationId);
    }

    // Idempotently ensure dark-store coordinates are seeded in Upstash Geo
    const origin = DARK_STORES.find((s) => s.id === storeId) ?? DARK_STORES[0];
    const geoMembers = DARK_STORES.map((s) => ({
      longitude: s.lng,
      latitude: s.lat,
      member: s.id,
    }));
    await redis.geoadd(GEO_KEY, geoMembers[0], ...geoMembers.slice(1));

    const nearby = (await redis.geosearch(
      GEO_KEY,
      { type: 'FROMLONLAT', coordinate: { lon: origin.lng, lat: origin.lat } },
      { type: 'BYRADIUS', radius: 30, radiusType: 'KM' },
      'ASC',
      { withDist: true, count: { limit: 10 } }
    )) as Array<{ member: string; dist: number }>;

    const candidates: Array<{ store_id: string; distance_km: number; available: number }> = [];
    for (const entry of nearby) {
      const candidateStoreId = String(entry.member);
      if (candidateStoreId === storeId) continue;

      const raw = await redis.hget<unknown>(`catalog:store:${candidateStoreId}`, productId);
      if (!raw) continue;

      const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CatalogProduct;
      if (parsed.available > 0) {
        candidates.push({
          store_id: candidateStoreId,
          distance_km: Number(entry.dist),
          available: parsed.available,
        });
      }
    }

    logInfo(
      { service: 'bonus-nearest-store', correlation_id: correlationId },
      'Computed nearest available dark store',
      { requested_store: storeId, product_id: productId, matches: candidates.length }
    );

    return jsonResponse(
      200,
      {
        requested_store: storeId,
        product_id: productId,
        nearest_store: candidates[0] ?? null,
        alternatives: candidates,
      },
      correlationId
    );
  } catch (err) {
    statusCode = 500;
    logError(
      { service: 'bonus-nearest-store', correlation_id: correlationId },
      'Nearest store lookup failed',
      { error: err instanceof Error ? err.message : String(err) }
    );
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric(
      'bonus-nearest-store',
      'GET /api/stores/:storeId/nearest-available',
      statusCode,
      Date.now() - start,
      correlationId
    );
  }
};

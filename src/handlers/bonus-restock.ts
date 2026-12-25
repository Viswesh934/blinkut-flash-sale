import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { getCorrelationId, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';
import { getRedis } from '../shared/redis.js';
import type { CatalogProduct } from './catalog-consumer.js';

interface RestockSuggestion {
  store_id: string;
  product_id: string;
  available: number;
  sold_last_5m: number;
  burn_rate_per_min: number;
  minutes_to_stockout: number | null;
  suggested_restock_qty: number;
  urgency: 'CRITICAL' | 'HIGH' | 'OK';
}

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
  const start = Date.now();
  const correlationId = getCorrelationId(event);
  let statusCode = 200;

  try {
    const redis = getRedis();
    if (!redis) {
      statusCode = 503;
      return jsonResponse(503, { error: 'Velocity store unavailable' }, correlationId);
    }

    const storeFilter = event.queryStringParameters?.store_id;
    const keys = await redis.keys(storeFilter ? `catalog:store:${storeFilter}` : 'catalog:store:*');
    const suggestions: RestockSuggestion[] = [];

    for (const key of keys) {
      const storeId = key.replace('catalog:store:', '');
      const productsHash = await redis.hgetall<Record<string, unknown>>(key);
      if (!productsHash) continue;

      for (const raw of Object.values(productsHash)) {
        const p = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CatalogProduct;
        const velKey = `velocity:${storeId}:${p.product_id}`;
        const sold5m = Number((await redis.get<number | string>(velKey)) ?? 0);
        const burnRate = Number((sold5m / 5).toFixed(2));
        const minutesToStockout = burnRate > 0 ? Number((p.available / burnRate).toFixed(1)) : null;
        const target30mBuffer = Math.ceil(burnRate * 30);
        const suggestedRestock = Math.max(0, target30mBuffer - p.available);

        let urgency: RestockSuggestion['urgency'] = 'OK';
        if (p.available <= 5 || (minutesToStockout !== null && minutesToStockout <= 5)) {
          urgency = 'CRITICAL';
        } else if (minutesToStockout !== null && minutesToStockout <= 15) {
          urgency = 'HIGH';
        }

        suggestions.push({
          store_id: storeId,
          product_id: p.product_id,
          available: p.available,
          sold_last_5m: sold5m,
          burn_rate_per_min: burnRate,
          minutes_to_stockout: minutesToStockout,
          suggested_restock_qty: suggestedRestock,
          urgency,
        });
      }
    }

    suggestions.sort((a, b) => {
      const rank = { CRITICAL: 0, HIGH: 1, OK: 2 };
      return rank[a.urgency] - rank[b.urgency] || b.burn_rate_per_min - a.burn_rate_per_min;
    });

    logInfo(
      { service: 'bonus-restock', correlation_id: correlationId },
      'Computed restock suggestions from sales velocity',
      { count: suggestions.length }
    );

    return jsonResponse(200, { suggestions }, correlationId);
  } catch (err) {
    statusCode = 500;
    logError({ service: 'bonus-restock', correlation_id: correlationId }, 'Restock query failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric(
      'bonus-restock',
      'GET /api/analytics/restock-suggestions',
      statusCode,
      Date.now() - start,
      correlationId
    );
  }
};

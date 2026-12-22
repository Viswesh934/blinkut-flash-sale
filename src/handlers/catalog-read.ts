import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ddb, TABLES } from '../shared/db.js';
import { getCorrelationId, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';
import { getRedis } from '../shared/redis.js';
import type { CatalogProduct } from './catalog-consumer.js';

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
  const start = Date.now();
  const correlationId = getCorrelationId(event);
  let statusCode = 200;

  try {
    const storeId = event.pathParameters?.storeId;
    if (!storeId) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Missing storeId path parameter' }, correlationId);
    }

    const redis = getRedis();
    if (redis) {
      try {
        const cached = await redis.hgetall<Record<string, unknown>>(`catalog:store:${storeId}`);
        if (cached && Object.keys(cached).length > 0) {
          const products = Object.values(cached).map((raw) =>
            typeof raw === 'string' ? (JSON.parse(raw) as CatalogProduct) : (raw as CatalogProduct)
          );
          logInfo(
            { service: 'catalog-read', correlation_id: correlationId },
            'Served catalog from CQRS Redis cache',
            { store_id: storeId, count: products.length }
          );
          return jsonResponse(200, { store_id: storeId, source: 'cache', products }, correlationId);
        }
      } catch (redisErr) {
        logError(
          { service: 'catalog-read', correlation_id: correlationId },
          'Redis read failed, falling back to DynamoDB',
          { error: redisErr instanceof Error ? redisErr.message : String(redisErr) }
        );
      }
    }

    // Fallback to DynamoDB gsi_store if Redis is cold or unavailable
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLES.INVENTORY,
        IndexName: 'gsi_store',
        KeyConditionExpression: 'store_id = :s',
        ExpressionAttributeValues: { ':s': storeId },
      })
    );

    const products: CatalogProduct[] = (res.Items ?? []).map((item) => ({
      product_id: String(item.product_id),
      name: String(item.name ?? item.product_id),
      price_cents: Number(item.price_cents ?? 0),
      available: Number(item.available ?? 0),
      updated_at: String(item.updated_at ?? new Date().toISOString()),
    }));

    if (redis && products.length > 0) {
      const hashEntries: Record<string, string> = {};
      for (const p of products) {
        hashEntries[p.product_id] = JSON.stringify(p);
      }
      await redis.hset(`catalog:store:${storeId}`, hashEntries).catch(() => {});
    }

    logInfo(
      { service: 'catalog-read', correlation_id: correlationId },
      'Served catalog from DynamoDB fallback',
      { store_id: storeId, count: products.length }
    );
    return jsonResponse(200, { store_id: storeId, source: 'fallback', products }, correlationId);
  } catch (err) {
    statusCode = 500;
    logError({ service: 'catalog-read', correlation_id: correlationId }, 'Catalog read failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric(
      'catalog-read',
      'GET /api/stores/:storeId/products',
      statusCode,
      Date.now() - start,
      correlationId
    );
  }
};

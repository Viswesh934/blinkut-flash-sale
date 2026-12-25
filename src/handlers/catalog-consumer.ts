import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { ddb, TABLES } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';
import { getRedis } from '../shared/redis.js';

export interface CatalogProduct {
  product_id: string;
  name: string;
  price_cents: number;
  available: number;
  updated_at: string;
}

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  const redis = getRedis();

  for (const record of event.Records) {
    const start = Date.now();
    let correlationId = 'unknown';

    try {
      const evt = JSON.parse(record.body) as BlinkutEvent;
      correlationId = evt.correlation_id ?? 'unknown';

      // Only inventory/stock events mutate the catalog read model
      if (
        evt.event_type !== 'StockSeeded' &&
        evt.event_type !== 'InventoryReserved' &&
        evt.event_type !== 'InventoryConfirmed' &&
        evt.event_type !== 'InventoryReleased'
      ) {
        continue;
      }

      // Idempotent consumer check: skip if this event_id was already processed by catalog
      try {
        await ddb.send(
          new PutCommand({
            TableName: TABLES.PROCESSED_EVENTS,
            Item: {
              consumer_event_key: `catalog#${evt.event_id}`,
              event_id: evt.event_id,
              processed_at: new Date().toISOString(),
              ttl_epoch: Math.floor(Date.now() / 1000) + 7 * 86400,
            },
            ConditionExpression: 'attribute_not_exists(consumer_event_key)',
          })
        );
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) {
          logInfo(
            { service: 'catalog-consumer', correlation_id: correlationId },
            'Duplicate event skipped idempotently',
            { event_id: evt.event_id }
          );
          continue;
        }
        throw err;
      }

      if (!redis) {
        throw new Error('Upstash Redis is not configured');
      }

      const { store_id, product_id } = evt.payload;
      let productView: CatalogProduct;

      if (evt.event_type === 'StockSeeded') {
        productView = {
          product_id,
          name: evt.payload.name,
          price_cents: evt.payload.price_cents,
          available: evt.payload.available,
          updated_at: evt.occurred_at,
        };
      } else {
        // Fetch authoritative row so CQRS cache always converges cleanly even on replay
        const res = await ddb.send(
          new GetCommand({
            TableName: TABLES.INVENTORY,
            Key: { pk: `STORE#${store_id}#PRODUCT#${product_id}` },
          })
        );
        if (!res.Item) continue;
        productView = {
          product_id,
          name: String(res.Item.name ?? product_id),
          price_cents: Number(res.Item.price_cents ?? 0),
          available: Number(res.Item.available ?? 0),
          updated_at: evt.occurred_at,
        };
      }

      await redis.hset(`catalog:store:${store_id}`, {
        [product_id]: JSON.stringify(productView),
      });

      const soldOutKey = `soldout:${store_id}:${product_id}`;
      if (productView.available <= 0) {
        await redis.set(soldOutKey, '1', { ex: 30 });
      } else {
        await redis.del(soldOutKey);
      }

      // Bonus: track 5-minute rolling demand velocity for restock suggestions
      if (evt.event_type === 'InventoryReserved' || evt.event_type === 'InventoryConfirmed') {
        const velKey = `velocity:${store_id}:${product_id}`;
        const pipe = redis.pipeline();
        pipe.incrby(velKey, evt.payload.qty);
        pipe.expire(velKey, 300);
        await pipe.exec();
      }

      logInfo(
        { service: 'catalog-consumer', correlation_id: correlationId },
        'Updated CQRS catalog read model',
        { store_id, product_id, available: productView.available, event_type: evt.event_type }
      );
      emitRedMetric('catalog-consumer', 'UpdateReadModel', 200, Date.now() - start, correlationId);
    } catch (err) {
      logError(
        { service: 'catalog-consumer', correlation_id: correlationId },
        'Failed to process catalog event',
        {
          message_id: record.messageId,
          error: err instanceof Error ? err.message : String(err),
        }
      );
      emitRedMetric('catalog-consumer', 'UpdateReadModel', 500, Date.now() - start, correlationId);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};

import { randomUUID } from 'node:crypto';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { verifyBearerToken } from '../shared/auth.js';
import { ddb, TABLES } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { getCorrelationId, getHeader, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';
import { getRedis } from '../shared/redis.js';
import { checkSpikeGuard } from '../shared/spike-guard.js';

interface ReserveBody {
  store_id: string;
  product_id: string;
  qty: number;
}

const RESERVATION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CONFLICT_RETRIES = 2;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
  const start = Date.now();
  const correlationId = getCorrelationId(event);
  let statusCode = 200;

  try {
    const user = await verifyBearerToken(getHeader(event, 'authorization'));
    if (!user) {
      statusCode = 401;
      return jsonResponse(401, { error: 'Unauthorized' }, correlationId);
    }

    const body = JSON.parse(event.body ?? '{}') as ReserveBody;
    if (!body.store_id || !body.product_id || !Number.isInteger(body.qty) || body.qty < 1) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Invalid reservation request' }, correlationId);
    }

    // Single-roundtrip Upstash guard: sold-out (409), per-user rate limit & waiting room (429)
    const redis = getRedis();
    const guard = await checkSpikeGuard(redis, user.sub, body.store_id, body.product_id);
    if (!guard.allowed) {
      if (guard.reason === 'sold_out') {
        statusCode = 409;
        return jsonResponse(409, { error: 'Sold out' }, correlationId);
      }
      statusCode = 429;
      return jsonResponse(
        429,
        {
          error:
            guard.reason === 'waiting_room'
              ? 'High demand — waiting room active, please retry'
              : 'Rate limit exceeded, please retry',
          retry_after: guard.retryAfterSec ?? 1,
        },
        correlationId,
        { 'Retry-After': String(guard.retryAfterSec ?? 1) }
      );
    }

    const pk = `STORE#${body.store_id}#PRODUCT#${body.product_id}`;
    const reservationId = `res_${randomUUID()}`;
    const expiresAtMs = Date.now() + RESERVATION_TTL_MS;
    const ttlEpoch = Math.floor(expiresAtMs / 1000) + 3600; // DDB cleanup 1h after expiry

    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
      const eventId = `evt_${randomUUID()}`;
      const nowIso = new Date().toISOString();

      const outboxEvent: BlinkutEvent = {
        event_id: eventId,
        event_type: 'InventoryReserved',
        schema_version: '1.0',
        occurred_at: nowIso,
        correlation_id: correlationId,
        group_id: `${body.store_id}#${body.product_id}`,
        payload: {
          store_id: body.store_id,
          product_id: body.product_id,
          reservation_id: reservationId,
          qty: body.qty,
          available: -1, // Catalog consumer uses delta or authoritative state
          reserved: -1,
          sold: -1,
        },
      };

      try {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: TABLES.INVENTORY,
                  Key: { pk },
                  UpdateExpression:
                    'SET available = available - :qty, reserved = reserved + :qty, updated_at = :now',
                  ConditionExpression: 'attribute_exists(pk) AND available >= :qty',
                  ExpressionAttributeValues: {
                    ':qty': body.qty,
                    ':now': nowIso,
                  },
                },
              },
              {
                Put: {
                  TableName: TABLES.RESERVATIONS,
                  Item: {
                    reservation_id: reservationId,
                    store_id: body.store_id,
                    product_id: body.product_id,
                    user_id: user.sub,
                    qty: body.qty,
                    status: 'PENDING',
                    expires_at: expiresAtMs,
                    ttl_epoch: ttlEpoch,
                    created_at: nowIso,
                  },
                  ConditionExpression: 'attribute_not_exists(reservation_id)',
                },
              },
              {
                Put: {
                  TableName: TABLES.OUTBOX,
                  Item: {
                    ...outboxEvent,
                    ttl_epoch: Math.floor(Date.now() / 1000) + 86400,
                  },
                },
              },
            ],
          })
        );

        logInfo(
          { service: 'inventory-reserve', correlation_id: correlationId },
          'Stock reserved atomically',
          {
            store_id: body.store_id,
            product_id: body.product_id,
            qty: body.qty,
            reservation_id: reservationId,
            user_id: user.sub,
          }
        );

        return jsonResponse(
          200,
          { reservation_id: reservationId, expires_at: new Date(expiresAtMs).toISOString() },
          correlationId
        );
      } catch (err) {
        if (err instanceof TransactionCanceledException) {
          const reasons = err.CancellationReasons ?? [];
          const inventoryReason = reasons[0]?.Code;

          if (inventoryReason === 'ConditionalCheckFailed') {
            if (redis) {
              await redis
                .set(`soldout:${body.store_id}:${body.product_id}`, '1', { ex: 10 })
                .catch(() => {});
            }
            statusCode = 409;
            return jsonResponse(409, { error: 'Sold out' }, correlationId);
          }

          if (inventoryReason === 'TransactionConflict' && attempt < MAX_CONFLICT_RETRIES) {
            // Bounded jittered backoff for concurrent transactions on the same hot item
            await sleep(15 + Math.floor(Math.random() * 35));
            continue;
          }
        }

        const errName = err instanceof Error ? err.name : '';
        if (
          errName === 'ProvisionedThroughputExceededException' ||
          errName === 'TransactionConflictException' ||
          err instanceof TransactionCanceledException
        ) {
          statusCode = 429;
          return jsonResponse(
            429,
            { error: 'Too many concurrent requests, please retry' },
            correlationId,
            { 'Retry-After': '1' }
          );
        }

        throw err;
      }
    }

    statusCode = 429;
    return jsonResponse(
      429,
      { error: 'High contention on product, please retry' },
      correlationId,
      { 'Retry-After': '1' }
    );
  } catch (err) {
    statusCode = 500;
    logError({ service: 'inventory-reserve', correlation_id: correlationId }, 'Reserve failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric(
      'inventory-reserve',
      'POST /api/cart/reserve',
      statusCode,
      Date.now() - start,
      correlationId
    );
  }
};

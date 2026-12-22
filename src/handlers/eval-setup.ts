import { randomUUID } from 'node:crypto';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { signJwt } from '../shared/auth.js';
import { ddb, TABLES } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { getCorrelationId, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';
import { getRedis } from '../shared/redis.js';

interface EvalSetupBody {
  store_id: string;
  product_id: string;
  stock: number;
  users: number | string[];
  name?: string;
  price_cents?: number;
}

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
  const start = Date.now();
  const correlationId = getCorrelationId(event);
  let statusCode = 200;

  try {
    if (process.env.ENABLE_EVAL_HOOKS !== 'true') {
      statusCode = 403;
      return jsonResponse(403, { error: 'Eval hooks are disabled' }, correlationId);
    }

    const body = JSON.parse(event.body ?? '{}') as EvalSetupBody;
    if (!body.store_id || !body.product_id || typeof body.stock !== 'number' || body.stock < 0) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Invalid setup payload' }, correlationId);
    }

    const userIds: string[] = Array.isArray(body.users)
      ? body.users.map(String)
      : Array.from({ length: Number(body.users) || 1 }, (_, i) => `eval_user_${i + 1}`);

    const pk = `STORE#${body.store_id}#PRODUCT#${body.product_id}`;
    const eventId = `evt_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const productName = body.name ?? `Flash Product ${body.product_id}`;
    const priceCents = body.price_cents ?? 99900;

    const outboxEvent: BlinkutEvent = {
      event_id: eventId,
      event_type: 'StockSeeded',
      schema_version: '1.0',
      occurred_at: nowIso,
      correlation_id: correlationId,
      group_id: `${body.store_id}#${body.product_id}`,
      payload: {
        store_id: body.store_id,
        product_id: body.product_id,
        name: productName,
        price_cents: priceCents,
        available: body.stock,
        reserved: 0,
        sold: 0,
      },
    };

    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLES.INVENTORY,
              Item: {
                pk,
                store_id: body.store_id,
                product_id: body.product_id,
                name: productName,
                price_cents: priceCents,
                available: body.stock,
                reserved: 0,
                sold: 0,
                updated_at: nowIso,
              },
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

    // Clear any stale sold-out flag in Redis immediately on re-seed
    const redis = getRedis();
    if (redis && body.stock > 0) {
      await redis.del(`soldout:${body.store_id}:${body.product_id}`).catch(() => {});
    }

    const users = await Promise.all(
      userIds.map(async (id) => ({
        id,
        token: await signJwt(id),
      }))
    );

    logInfo(
      { service: 'eval-setup', correlation_id: correlationId },
      'Seeded stock and generated eval tokens',
      { store_id: body.store_id, product_id: body.product_id, stock: body.stock, user_count: users.length }
    );

    return jsonResponse(200, { users }, correlationId);
  } catch (err) {
    statusCode = 500;
    logError({ service: 'eval-setup', correlation_id: correlationId }, 'Eval setup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric('eval-setup', 'POST /api/eval/setup', statusCode, Date.now() - start, correlationId);
  }
};

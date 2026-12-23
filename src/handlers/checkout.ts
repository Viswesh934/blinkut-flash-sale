import { createHash, randomUUID } from 'node:crypto';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { verifyBearerToken } from '../shared/auth.js';
import { ddb, TABLES } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { getCorrelationId, getHeader, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';

interface CheckoutBody {
  reservation_id: string;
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

    const idempotencyKey = getHeader(event, 'idempotency-key')?.trim();
    if (!idempotencyKey) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Missing required Idempotency-Key header' }, correlationId);
    }

    const body = JSON.parse(event.body ?? '{}') as CheckoutBody;
    if (!body.reservation_id) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Missing reservation_id' }, correlationId);
    }

    const requestHash = createHash('sha256')
      .update(`${user.sub}:${body.reservation_id}`)
      .digest('hex');

    // Fast path: check if this Idempotency-Key was already processed
    const existingIdem = await ddb.send(
      new GetCommand({
        TableName: TABLES.IDEMPOTENCY,
        Key: { idempotency_key: idempotencyKey },
      })
    );

    if (existingIdem.Item) {
      if (existingIdem.Item.request_hash !== requestHash) {
        statusCode = 422;
        return jsonResponse(
          422,
          { error: 'Idempotency-Key already used for a different request' },
          correlationId
        );
      }
      logInfo(
        { service: 'checkout', correlation_id: correlationId },
        'Replayed idempotent checkout response',
        { idempotency_key: idempotencyKey, order_id: existingIdem.Item.order_id }
      );
      return jsonResponse(200, existingIdem.Item.response_body, correlationId);
    }

    // Load reservation to verify ownership, status, and expiry
    const resItem = await ddb.send(
      new GetCommand({
        TableName: TABLES.RESERVATIONS,
        Key: { reservation_id: body.reservation_id },
      })
    );

    const reservation = resItem.Item;
    if (!reservation) {
      statusCode = 404;
      return jsonResponse(404, { error: 'Reservation not found' }, correlationId);
    }

    if (reservation.user_id !== user.sub) {
      statusCode = 403;
      return jsonResponse(403, { error: 'Reservation does not belong to user' }, correlationId);
    }

    const nowMs = Date.now();
    if (reservation.status !== 'PENDING' || Number(reservation.expires_at) <= nowMs) {
      statusCode = 409;
      return jsonResponse(409, { error: 'Reservation is expired or no longer pending' }, correlationId);
    }

    const orderId = `ord_${randomUUID()}`;
    const eventId = `evt_${randomUUID()}`;
    const nowIso = new Date(nowMs).toISOString();
    const storeId = String(reservation.store_id);
    const productId = String(reservation.product_id);
    const qty = Number(reservation.qty);

    const responseBody = {
      id: orderId,
      reservation_id: body.reservation_id,
      status: 'PAYMENT_PENDING' as const,
    };

    const outboxEvent: BlinkutEvent = {
      event_id: eventId,
      event_type: 'OrderPaymentPending',
      schema_version: '1.0',
      occurred_at: nowIso,
      correlation_id: correlationId,
      group_id: `${storeId}#${productId}`,
      payload: {
        order_id: orderId,
        reservation_id: body.reservation_id,
        store_id: storeId,
        product_id: productId,
        user_id: user.sub,
        qty,
        status: 'PAYMENT_PENDING',
      },
    };

    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: TABLES.IDEMPOTENCY,
                Item: {
                  idempotency_key: idempotencyKey,
                  order_id: orderId,
                  request_hash: requestHash,
                  response_body: responseBody,
                  created_at: nowIso,
                  ttl_epoch: Math.floor(nowMs / 1000) + 86400,
                },
                ConditionExpression: 'attribute_not_exists(idempotency_key)',
              },
            },
            {
              Put: {
                TableName: TABLES.ORDERS,
                Item: {
                  order_id: orderId,
                  reservation_id: body.reservation_id,
                  store_id: storeId,
                  product_id: productId,
                  user_id: user.sub,
                  qty,
                  status: 'PAYMENT_PENDING',
                  created_at: nowIso,
                  updated_at: nowIso,
                },
                ConditionExpression: 'attribute_not_exists(order_id)',
              },
            },
            {
              Update: {
                TableName: TABLES.RESERVATIONS,
                Key: { reservation_id: body.reservation_id },
                UpdateExpression: 'SET order_id = :oid',
                ConditionExpression:
                  '#s = :pending AND expires_at > :now AND attribute_not_exists(order_id)',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: {
                  ':oid': orderId,
                  ':pending': 'PENDING',
                  ':now': nowMs,
                },
              },
            },
            {
              Put: {
                TableName: TABLES.OUTBOX,
                Item: {
                  ...outboxEvent,
                  ttl_epoch: Math.floor(nowMs / 1000) + 86400,
                },
              },
            },
          ],
        })
      );
    } catch (err) {
      if (err instanceof TransactionCanceledException) {
        const reasons = err.CancellationReasons ?? [];
        // Race condition: concurrent request with the same Idempotency-Key just committed
        if (reasons[0]?.Code === 'ConditionalCheckFailed') {
          const retryIdem = await ddb.send(
            new GetCommand({
              TableName: TABLES.IDEMPOTENCY,
              Key: { idempotency_key: idempotencyKey },
            })
          );
          if (retryIdem.Item) {
            if (retryIdem.Item.request_hash !== requestHash) {
              statusCode = 422;
              return jsonResponse(
                422,
                { error: 'Idempotency-Key already used for a different request' },
                correlationId
              );
            }
            return jsonResponse(200, retryIdem.Item.response_body, correlationId);
          }
        }
        if (reasons[2]?.Code === 'ConditionalCheckFailed') {
          statusCode = 409;
          return jsonResponse(
            409,
            { error: 'Reservation already checked out or expired' },
            correlationId
          );
        }
      }
      throw err;
    }

    logInfo(
      { service: 'checkout', correlation_id: correlationId },
      'Created PAYMENT_PENDING order',
      { order_id: orderId, reservation_id: body.reservation_id, store_id: storeId, product_id: productId }
    );

    return jsonResponse(200, responseBody, correlationId);
  } catch (err) {
    statusCode = 500;
    logError({ service: 'checkout', correlation_id: correlationId }, 'Checkout failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric('checkout', 'POST /api/checkout', statusCode, Date.now() - start, correlationId);
  }
};

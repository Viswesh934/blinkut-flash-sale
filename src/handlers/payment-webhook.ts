import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ddb, requireEnv, TABLES } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { getCorrelationId, getHeader, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';

interface WebhookBody {
  event_id?: string;
  order_id: string;
  status: string;
  reason?: string;
}

interface OrderRecord {
  order_id: string;
  store_id: string;
  product_id: string;
  reservation_id: string;
  user_id: string;
  qty: number;
  status: 'PAYMENT_PENDING' | 'CONFIRMED' | 'FAILED';
}

const MAX_SIGNATURE_AGE_SECONDS = 300; // 5 minutes replay window

function verifySignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader) return false;

  const parts = Object.fromEntries(
    signatureHeader.split(',').map((pair) => {
      const idx = pair.indexOf('=');
      return idx > 0 ? [pair.slice(0, idx).trim(), pair.slice(idx + 1).trim()] : ['', ''];
    })
  );

  const timestamp = parts['t'];
  const providedSig = parts['v1'];
  if (!timestamp || !providedSig) return false;

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > MAX_SIGNATURE_AGE_SECONDS) {
    return false;
  }

  const expectedSig = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');

  if (providedBuf.length !== expectedBuf.length || providedBuf.length === 0) {
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
  const start = Date.now();
  const correlationId = getCorrelationId(event);
  let statusCode = 200;

  try {
    const secret = requireEnv('PAYMENT_WEBHOOK_SECRET');

    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
      : (event.body ?? '');

    const signature = getHeader(event, 'x-signature');
    if (!verifySignature(rawBody, signature, secret)) {
      statusCode = 401;
      logError({ service: 'payment-webhook', correlation_id: correlationId }, 'Invalid webhook signature');
      return jsonResponse(401, { error: 'Invalid or expired signature' }, correlationId);
    }

    const body = JSON.parse(rawBody) as WebhookBody;
    const normalizedStatus = body.status?.toUpperCase();
    if (!body.order_id || (normalizedStatus !== 'SUCCEEDED' && normalizedStatus !== 'FAILED')) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Invalid webhook payload' }, correlationId);
    }

    const orderRes = await ddb.send(
      new GetCommand({
        TableName: TABLES.ORDERS,
        Key: { order_id: body.order_id },
      })
    );

    const order = orderRes.Item as OrderRecord | undefined;
    if (!order) {
      statusCode = 404;
      return jsonResponse(404, { error: 'Order not found' }, correlationId);
    }

    // Fast-path idempotency: already finalized
    if (order.status !== 'PAYMENT_PENDING') {
      logInfo(
        { service: 'payment-webhook', correlation_id: correlationId },
        'Duplicate webhook ignored idempotently',
        { order_id: body.order_id, current_status: order.status }
      );
      return jsonResponse(200, { ok: true, idempotent: true, status: order.status }, correlationId);
    }

    const isSuccess = normalizedStatus === 'SUCCEEDED';
    const nextOrderStatus = isSuccess ? 'CONFIRMED' : 'FAILED';
    const nextResStatus = isSuccess ? 'CONFIRMED' : 'RELEASED';
    const {
      store_id: storeId,
      product_id: productId,
      reservation_id: reservationId,
      user_id: userId,
      qty,
    } = order;
    const pk = `STORE#${storeId}#PRODUCT#${productId}`;
    const groupId = `${storeId}#${productId}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlEpoch = Math.floor(nowMs / 1000) + 86400;

    const orderEvent: BlinkutEvent = isSuccess
      ? {
          event_id: `evt_${randomUUID()}`,
          event_type: 'OrderConfirmed',
          schema_version: '1.0',
          occurred_at: nowIso,
          correlation_id: correlationId,
          group_id: groupId,
          payload: {
            order_id: body.order_id,
            reservation_id: reservationId,
            store_id: storeId,
            product_id: productId,
            user_id: userId,
            qty,
            status: 'CONFIRMED',
          },
        }
      : {
          event_id: `evt_${randomUUID()}`,
          event_type: 'OrderFailed',
          schema_version: '1.0',
          occurred_at: nowIso,
          correlation_id: correlationId,
          group_id: groupId,
          payload: {
            order_id: body.order_id,
            reservation_id: reservationId,
            store_id: storeId,
            product_id: productId,
            user_id: userId,
            qty,
            status: 'FAILED',
            reason: body.reason ?? 'payment_failed',
          },
        };

    const inventoryEvent: BlinkutEvent = {
      event_id: `evt_${randomUUID()}`,
      event_type: isSuccess ? 'InventoryConfirmed' : 'InventoryReleased',
      schema_version: '1.0',
      occurred_at: nowIso,
      correlation_id: correlationId,
      group_id: groupId,
      payload: {
        store_id: storeId,
        product_id: productId,
        reservation_id: reservationId,
        qty,
        available: -1,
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
                TableName: TABLES.ORDERS,
                Key: { order_id: body.order_id },
                UpdateExpression: 'SET #s = :nextStatus, updated_at = :now',
                ConditionExpression: '#s = :pending',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: {
                  ':nextStatus': nextOrderStatus,
                  ':pending': 'PAYMENT_PENDING',
                  ':now': nowIso,
                },
              },
            },
            {
              Update: {
                TableName: TABLES.RESERVATIONS,
                Key: { reservation_id: reservationId },
                UpdateExpression: 'SET #s = :nextResStatus',
                ConditionExpression: '#s = :resPending',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: {
                  ':nextResStatus': nextResStatus,
                  ':resPending': 'PENDING',
                },
              },
            },
            {
              Update: {
                TableName: TABLES.INVENTORY,
                Key: { pk },
                UpdateExpression: isSuccess
                  ? 'SET reserved = reserved - :qty, sold = sold + :qty, updated_at = :now'
                  : 'SET reserved = reserved - :qty, available = available + :qty, updated_at = :now',
                ConditionExpression: 'reserved >= :qty',
                ExpressionAttributeValues: {
                  ':qty': qty,
                  ':now': nowIso,
                },
              },
            },
            {
              Put: {
                TableName: TABLES.OUTBOX,
                Item: { ...orderEvent, ttl_epoch: ttlEpoch },
              },
            },
            {
              Put: {
                TableName: TABLES.OUTBOX,
                Item: { ...inventoryEvent, ttl_epoch: ttlEpoch },
              },
            },
          ],
        })
      );
    } catch (err) {
      if (err instanceof TransactionCanceledException) {
        // Concurrent duplicate webhook just transitioned the order out of PAYMENT_PENDING
        if (err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
          return jsonResponse(200, { ok: true, idempotent: true }, correlationId);
        }
      }
      throw err;
    }

    logInfo(
      { service: 'payment-webhook', correlation_id: correlationId },
      isSuccess ? 'Order confirmed and inventory finalized' : 'Order failed and inventory released',
      { order_id: body.order_id, reservation_id: reservationId, store_id: storeId, product_id: productId }
    );

    return jsonResponse(200, { ok: true, status: nextOrderStatus }, correlationId);
  } catch (err) {
    statusCode = 500;
    logError({ service: 'payment-webhook', correlation_id: correlationId }, 'Webhook processing failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric(
      'payment-webhook',
      'POST /api/payments/webhook',
      statusCode,
      Date.now() - start,
      correlationId
    );
  }
};

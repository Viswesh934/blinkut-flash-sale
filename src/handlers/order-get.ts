import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { verifyBearerToken } from '../shared/auth.js';
import { ddb, TABLES } from '../shared/db.js';
import { getCorrelationId, getHeader, jsonResponse } from '../shared/http.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';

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

    const orderId = event.pathParameters?.id;
    if (!orderId) {
      statusCode = 400;
      return jsonResponse(400, { error: 'Missing order id' }, correlationId);
    }

    const res = await ddb.send(
      new GetCommand({
        TableName: TABLES.ORDERS,
        Key: { order_id: orderId },
      })
    );

    if (!res.Item) {
      statusCode = 404;
      return jsonResponse(404, { error: 'Order not found' }, correlationId);
    }

    if (res.Item.user_id !== user.sub) {
      statusCode = 403;
      return jsonResponse(403, { error: 'Order does not belong to user' }, correlationId);
    }

    logInfo({ service: 'order-get', correlation_id: correlationId }, 'Fetched order', {
      order_id: orderId,
      status: res.Item.status,
    });

    return jsonResponse(
      200,
      {
        id: String(res.Item.order_id),
        reservation_id: String(res.Item.reservation_id),
        store_id: String(res.Item.store_id),
        product_id: String(res.Item.product_id),
        qty: Number(res.Item.qty),
        status: String(res.Item.status),
        updated_at: String(res.Item.updated_at),
      },
      correlationId
    );
  } catch (err) {
    statusCode = 500;
    logError({ service: 'order-get', correlation_id: correlationId }, 'Order get failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' }, correlationId);
  } finally {
    emitRedMetric('order-get', 'GET /api/orders/:id', statusCode, Date.now() - start, correlationId);
  }
};

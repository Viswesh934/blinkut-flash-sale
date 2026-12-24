import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { ddb, TABLES } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];

  for (const record of event.Records) {
    const start = Date.now();
    let correlationId = 'unknown';

    try {
      const evt = JSON.parse(record.body) as BlinkutEvent;
      correlationId = evt.correlation_id ?? 'unknown';

      // Only notify on terminal order lifecycle events
      if (evt.event_type !== 'OrderConfirmed' && evt.event_type !== 'OrderFailed') {
        continue;
      }

      // Idempotent consumer check: never notify twice for the same event_id
      try {
        await ddb.send(
          new PutCommand({
            TableName: TABLES.PROCESSED_EVENTS,
            Item: {
              consumer_event_key: `notification#${evt.event_id}`,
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
            { service: 'notification-worker', correlation_id: correlationId },
            'Duplicate notification skipped idempotently',
            { event_id: evt.event_id }
          );
          continue;
        }
        throw err;
      }

      const { order_id, user_id, store_id, product_id, qty, reason } = evt.payload;
      const notificationType = evt.event_type === 'OrderConfirmed' ? 'ORDER_CONFIRMED' : 'ORDER_FAILED';

      // Structured notification dispatch (in production: SES/SNS/FCM push)
      logInfo(
        { service: 'notification-worker', correlation_id: correlationId },
        'Notification dispatched',
        {
          notification_type: notificationType,
          user_id,
          order_id,
          store_id,
          product_id,
          qty,
          ...(reason ? { reason } : {}),
        }
      );

      emitRedMetric('notification-worker', notificationType, 200, Date.now() - start, correlationId);
    } catch (err) {
      logError(
        { service: 'notification-worker', correlation_id: correlationId },
        'Failed to dispatch notification',
        {
          message_id: record.messageId,
          error: err instanceof Error ? err.message : String(err),
        }
      );
      emitRedMetric('notification-worker', 'DispatchNotification', 500, Date.now() - start, correlationId);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};

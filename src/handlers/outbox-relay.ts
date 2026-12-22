import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';
import { requireEnv } from '../shared/db.js';
import type { BlinkutEvent } from '../shared/events.js';
import { emitRedMetric, logError, logInfo } from '../shared/logger.js';

const sns = new SNSClient({});

export const handler = async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
  const topicArn = requireEnv('EVENTS_TOPIC_ARN');
  const batchItemFailures: DynamoDBBatchResponse['batchItemFailures'] = [];

  for (const record of event.Records) {
    if (record.eventName !== 'INSERT' || !record.dynamodb?.NewImage) {
      continue;
    }

    const start = Date.now();
    let correlationId = 'unknown';

    try {
      const item = unmarshall(
        record.dynamodb.NewImage as Record<string, AttributeValue>
      ) as BlinkutEvent;
      correlationId = item.correlation_id ?? 'unknown';

      await sns.send(
        new PublishCommand({
          TopicArn: topicArn,
          Message: JSON.stringify(item),
          MessageGroupId: item.group_id,
          MessageDeduplicationId: item.event_id,
        })
      );

      logInfo(
        { service: 'outbox-relay', correlation_id: correlationId },
        'Published outbox event to SNS FIFO',
        { event_id: item.event_id, event_type: item.event_type, group_id: item.group_id }
      );
      emitRedMetric('outbox-relay', 'PublishEvent', 200, Date.now() - start, correlationId);
    } catch (err) {
      logError(
        { service: 'outbox-relay', correlation_id: correlationId },
        'Failed to relay outbox record',
        {
          sequence_number: record.dynamodb?.SequenceNumber,
          error: err instanceof Error ? err.message : String(err),
        }
      );
      emitRedMetric('outbox-relay', 'PublishEvent', 500, Date.now() - start, correlationId);

      if (record.dynamodb?.SequenceNumber) {
        batchItemFailures.push({ itemIdentifier: record.dynamodb.SequenceNumber });
      }
    }
  }

  return { batchItemFailures };
};

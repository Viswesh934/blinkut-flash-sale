import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const target = getArg('--queue', 'notification'); // 'catalog' | 'notification'
const stage = getArg('--stage', 'dev');
const maxMessages = Number(getArg('--max', '10'));
const dryRun = args.includes('--dry-run');

if (target !== 'catalog' && target !== 'notification') {
  console.error('Usage: node scripts/replay-dlq.mjs --queue <catalog|notification> [--stage dev] [--max 10] [--dry-run]');
  process.exit(1);
}

if (!process.env.AWS_REGION) {
  console.error('Missing required environment variable: AWS_REGION');
  process.exit(1);
}
const sqs = new SQSClient({ region: process.env.AWS_REGION });
const dlqName = `blinkut-${stage}-${target}-dlq.fifo`;
const mainName = `blinkut-${stage}-${target}.fifo`;

const { QueueUrl: dlqUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: dlqName }));
const { QueueUrl: mainUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: mainName }));

const attrs = await sqs.send(
  new GetQueueAttributesCommand({
    QueueUrl: dlqUrl,
    AttributeNames: ['ApproximateNumberOfMessages'],
  })
);

const approxCount = Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 0);
console.log(`DLQ: ${dlqName} (approx ${approxCount} message(s)) -> Main: ${mainName}`);
if (dryRun) console.log('Mode: DRY RUN (no messages will be moved)');

let moved = 0;
while (moved < maxMessages) {
  const batchSize = Math.min(10, maxMessages - moved);
  const res = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: dlqUrl,
      MaxNumberOfMessages: batchSize,
      WaitTimeSeconds: 1,
      AttributeNames: ['All'],
    })
  );

  const messages = res.Messages ?? [];
  if (messages.length === 0) {
    console.log('No more messages in DLQ.');
    break;
  }

  for (const msg of messages) {
    let parsed = {};
    try {
      parsed = JSON.parse(msg.Body ?? '{}');
    } catch {
      // Keep raw string fallback for malformed poison messages
    }

    const groupId = msg.Attributes?.MessageGroupId ?? parsed.group_id ?? 'replay-default';
    const baseDedup = parsed.event_id ?? msg.MessageId;
    const replayDedupId = `${baseDedup}:replay:${Date.now()}`;

    console.log(
      `  - ${msg.MessageId} | group=${groupId} | type=${parsed.event_type ?? 'unknown'} | corr=${parsed.correlation_id ?? 'unknown'}`
    );

    if (!dryRun) {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: mainUrl,
          MessageBody: msg.Body,
          MessageGroupId: groupId,
          MessageDeduplicationId: replayDedupId,
        })
      );
      await sqs.send(
        new DeleteMessageCommand({
          QueueUrl: dlqUrl,
          ReceiptHandle: msg.ReceiptHandle,
        })
      );
    }

    moved++;
  }

  if (dryRun) break;
}

console.log(dryRun ? `Inspected ${moved} message(s).` : `Replayed ${moved} message(s) back to ${mainName}.`);

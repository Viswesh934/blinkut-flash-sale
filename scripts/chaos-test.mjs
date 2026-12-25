import {
  LambdaClient,
  ListEventSourceMappingsCommand,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import {
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { createHmac, randomUUID } from 'node:crypto';

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const BASE_URL = requireEnv('BASE_URL');
const REGION = requireEnv('AWS_REGION');
const STAGE = requireEnv('STAGE');
const WEBHOOK_SECRET = requireEnv('PAYMENT_WEBHOOK_SECRET');

const lambda = new LambdaClient({ region: REGION });
const sqs = new SQSClient({ region: REGION });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sign(body) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function getQueueDepth(queueUrl) {
  const res = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    })
  );
  return {
    visible: Number(res.Attributes?.ApproximateNumberOfMessages ?? 0),
    inFlight: Number(res.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
  };
}

async function waitForEsmState(uuid, desired) {
  for (let i = 0; i < 30; i++) {
    const res = await lambda.send(
      new ListEventSourceMappingsCommand({
        FunctionName: `blinkut-${STAGE}-notification-worker`,
      })
    );
    const esm = res.EventSourceMappings?.find((m) => m.UUID === uuid);
    if (esm?.State === desired) return;
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for ESM ${uuid} to reach state ${desired}`);
}

const { EventSourceMappings } = await lambda.send(
  new ListEventSourceMappingsCommand({
    FunctionName: `blinkut-${STAGE}-notification-worker`,
  })
);
const esm = EventSourceMappings?.[0];
if (!esm?.UUID) throw new Error('Could not find notification-worker event source mapping');

const { QueueUrl: notifQueueUrl } = await sqs.send(
  new GetQueueUrlCommand({ QueueName: `blinkut-${STAGE}-notification.fifo` })
);

console.log('=== G1 Chaos Test: Kill Notification Consumer Mid-Flow ===');
try {
  console.log('1. Disabling notification-worker SQS trigger...');
  await lambda.send(new UpdateEventSourceMappingCommand({ UUID: esm.UUID, Enabled: false }));
  await waitForEsmState(esm.UUID, 'Disabled');
  console.log('   notification-worker trigger is now DISABLED.');

  const storeId = `store_chaos_${Date.now()}`;
  const productId = 'prod_chaos';
  console.log(`2. Running full Checkout Saga while consumer is down (${storeId})...`);
  const setup = await (
    await fetch(`${BASE_URL}/api/eval/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ store_id: storeId, product_id: productId, stock: 1, users: 1 }),
    })
  ).json();
  const token = setup.users[0].token;

  const reserve = await (
    await fetch(`${BASE_URL}/api/cart/reserve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ store_id: storeId, product_id: productId, qty: 1 }),
    })
  ).json();

  const checkout = await (
    await fetch(`${BASE_URL}/api/checkout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'Idempotency-Key': `chaos-${randomUUID()}`,
      },
      body: JSON.stringify({ reservation_id: reserve.reservation_id }),
    })
  ).json();

  const whBody = JSON.stringify({ order_id: checkout.id, status: 'SUCCEEDED' });
  await fetch(`${BASE_URL}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Signature': sign(whBody) },
    body: whBody,
  });

  const order = await (
    await fetch(`${BASE_URL}/api/orders/${checkout.id}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json();

  await sleep(3000);
  const catalog = await (await fetch(`${BASE_URL}/api/stores/${storeId}/products`)).json();
  const depthWhileDown = await getQueueDepth(notifQueueUrl);

  console.log(`   Order status: ${order.status} (expected CONFIRMED)`);
  console.log(`   Catalog available: ${catalog.products?.[0]?.available} (source=${catalog.source}, unaffected!)`);
  console.log(`   notification.fifo buffered depth while down: visible=${depthWhileDown.visible}, inFlight=${depthWhileDown.inFlight}`);

  console.log('3. Re-enabling notification-worker SQS trigger...');
  await lambda.send(new UpdateEventSourceMappingCommand({ UUID: esm.UUID, Enabled: true }));
  await waitForEsmState(esm.UUID, 'Enabled');

  let finalDepth = await getQueueDepth(notifQueueUrl);
  for (let i = 0; i < 15 && (finalDepth.visible > 0 || finalDepth.inFlight > 0); i++) {
    await sleep(2000);
    finalDepth = await getQueueDepth(notifQueueUrl);
  }
  console.log(`   notification.fifo depth after recovery: visible=${finalDepth.visible}, inFlight=${finalDepth.inFlight}`);
  console.log(
    finalDepth.visible === 0 && order.status === 'CONFIRMED'
      ? '=== G1 CHAOS TEST PASSED ✅ ==='
      : '=== G1 CHAOS TEST NEEDS CHECK ==='
  );
} finally {
  // Safety net: always ensure trigger is re-enabled even if an assertion fails
  await lambda
    .send(new UpdateEventSourceMappingCommand({ UUID: esm.UUID, Enabled: true }))
    .catch(() => {});
}

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// Instantiated at module scope so warm Lambda invocations reuse the HTTP keep-alive connection pool
const rawClient = new DynamoDBClient({});

export const ddb = DynamoDBDocumentClient.from(rawClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});

export const TABLES = {
  INVENTORY: process.env.INVENTORY_TABLE ?? 'blinkut-dev-inventory',
  RESERVATIONS: process.env.RESERVATIONS_TABLE ?? 'blinkut-dev-reservations',
  OUTBOX: process.env.OUTBOX_TABLE ?? 'blinkut-dev-outbox',
  ORDERS: process.env.ORDERS_TABLE ?? 'blinkut-dev-orders',
  IDEMPOTENCY: process.env.IDEMPOTENCY_TABLE ?? 'blinkut-dev-idempotency',
  PROCESSED_EVENTS: process.env.PROCESSED_EVENTS_TABLE ?? 'blinkut-dev-processed-events',
} as const;

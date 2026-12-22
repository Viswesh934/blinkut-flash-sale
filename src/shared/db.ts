import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// Instantiated at module scope so warm Lambda invocations reuse the HTTP keep-alive connection pool
const rawClient = new DynamoDBClient({});

export const ddb = DynamoDBDocumentClient.from(rawClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const TABLES = {
  get INVENTORY() {
    return requireEnv('INVENTORY_TABLE');
  },
  get RESERVATIONS() {
    return requireEnv('RESERVATIONS_TABLE');
  },
  get OUTBOX() {
    return requireEnv('OUTBOX_TABLE');
  },
  get ORDERS() {
    return requireEnv('ORDERS_TABLE');
  },
  get IDEMPOTENCY() {
    return requireEnv('IDEMPOTENCY_TABLE');
  },
  get PROCESSED_EVENTS() {
    return requireEnv('PROCESSED_EVENTS_TABLE');
  },
};

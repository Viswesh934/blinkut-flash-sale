import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

export function getCorrelationId(event: APIGatewayProxyEventV2): string {
  const headers = event.headers ?? {};
  return (
    headers['x-correlation-id'] ??
    headers['X-Correlation-Id'] ??
    event.requestContext?.requestId ??
    `corr_${randomUUID()}`
  );
}

export function jsonResponse(
  statusCode: number,
  body: unknown,
  correlationId?: string,
  extraHeaders?: Record<string, string>
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json',
      ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

export function getHeader(event: APIGatewayProxyEventV2, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(event.headers ?? {})) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

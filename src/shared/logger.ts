export interface LogContext {
  service: string;
  correlation_id: string;
  [key: string]: unknown;
}

export function logInfo(ctx: LogContext, message: string, extra?: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      level: 'INFO',
      timestamp: new Date().toISOString(),
      message,
      ...ctx,
      ...extra,
    })
  );
}

export function logError(ctx: LogContext, message: string, extra?: Record<string, unknown>): void {
  console.error(
    JSON.stringify({
      level: 'ERROR',
      timestamp: new Date().toISOString(),
      message,
      ...ctx,
      ...extra,
    })
  );
}

/**
 * Emits a CloudWatch Embedded Metric Format (EMF) log line for RED metrics
 * (Rate, Errors, Duration) with zero extra PutMetricData API calls.
 */
export function emitRedMetric(
  service: string,
  operation: string,
  statusCode: number,
  durationMs: number,
  correlationId: string
): void {
  const isError = statusCode >= 500 ? 1 : 0;
  const isThrottle = statusCode === 429 ? 1 : 0;

  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'Blinkut/FlashSale',
            Dimensions: [['Service', 'Operation']],
            Metrics: [
              { Name: 'Requests', Unit: 'Count' },
              { Name: 'Errors', Unit: 'Count' },
              { Name: 'Throttles', Unit: 'Count' },
              { Name: 'LatencyMs', Unit: 'Milliseconds' },
            ],
          },
        ],
      },
      Service: service,
      Operation: operation,
      Requests: 1,
      Errors: isError,
      Throttles: isThrottle,
      LatencyMs: durationMs,
      status_code: statusCode,
      correlation_id: correlationId,
    })
  );
}

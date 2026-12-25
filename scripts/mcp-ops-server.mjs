import {
  CloudWatchClient,
  GetMetricStatisticsCommand,
} from '@aws-sdk/client-cloudwatch';
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const REGION = process.env.AWS_REGION;
const STAGE = process.env.STAGE;
if (!REGION || !STAGE) {
  throw new Error('Missing required environment variables: AWS_REGION, STAGE');
}

const SERVICES = [
  'eval-setup',
  'inventory-reserve',
  'catalog-read',
  'catalog-consumer',
  'outbox-relay',
  'checkout',
  'order-get',
  'payment-webhook',
  'notification-worker',
];

const SERVICE_OPERATIONS = {
  'eval-setup': 'POST /api/eval/setup',
  'inventory-reserve': 'POST /api/cart/reserve',
  'catalog-read': 'GET /api/stores/:storeId/products',
  'checkout': 'POST /api/checkout',
  'order-get': 'GET /api/orders/:id',
  'payment-webhook': 'POST /api/payments/webhook',
  'outbox-relay': 'PublishEvent',
  'catalog-consumer': 'UpdateReadModel',
  'notification-worker': 'ORDER_CONFIRMED',
};

const logsClient = new CloudWatchLogsClient({ region: REGION });
const cwClient = new CloudWatchClient({ region: REGION });

async function runLogsInsights(logGroups, queryString, startTimeSec, endTimeSec) {
  const { queryId } = await logsClient.send(
    new StartQueryCommand({
      logGroupNames: logGroups,
      queryString,
      startTime: startTimeSec,
      endTime: endTimeSec,
      limit: 50,
    })
  );

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const res = await logsClient.send(new GetQueryResultsCommand({ queryId }));
    if (res.status === 'Complete' || res.status === 'Failed' || res.status === 'Cancelled') {
      return (res.results ?? []).map((row) =>
        Object.fromEntries(row.map((f) => [f.field, f.value]))
      );
    }
  }
  return [];
}

async function fetchRedMetrics(service, startTime, endTime) {
  const operation = SERVICE_OPERATIONS[service];
  const dims = [{ Name: 'Service', Value: service }];
  if (operation) dims.push({ Name: 'Operation', Value: operation });

  const metricDefs = [
    { name: 'Requests', stat: 'Sum' },
    { name: 'Errors', stat: 'Sum' },
    { name: 'Throttles', stat: 'Sum' },
    { name: 'LatencyMs', extendedStat: 'p95' },
  ];

  const out = {};
  for (const m of metricDefs) {
    const res = await cwClient.send(
      new GetMetricStatisticsCommand({
        Namespace: 'Blinkut/FlashSale',
        MetricName: m.name,
        Dimensions: dims,
        StartTime: startTime,
        EndTime: endTime,
        Period: 60,
        ...(m.stat ? { Statistics: [m.stat] } : { ExtendedStatistics: [m.extendedStat] }),
      })
    );
    out[m.name] = (res.Datapoints ?? [])
      .sort((a, b) => new Date(a.Timestamp) - new Date(b.Timestamp))
      .map((dp) => ({
        timestamp: dp.Timestamp,
        value: m.stat ? dp[m.stat] : dp.ExtendedStatistics?.[m.extendedStat],
      }));
  }
  return out;
}

const server = new McpServer({
  name: 'blinkut-ai-ops',
  version: '1.0.0',
});

server.tool(
  'query_logs',
  'Run a CloudWatch Logs Insights query across Blinkut Lambda log groups (filter by error level or correlation_id).',
  {
    service: z.string().optional().describe('Optional service name (e.g. checkout, inventory-reserve, payment-webhook)'),
    level: z.enum(['INFO', 'ERROR']).optional().describe('Optional log level filter'),
    correlation_id: z.string().optional().describe('Optional correlation_id to trace across all services'),
    minutes_back: z.number().min(1).max(1440).default(60).describe('Lookback window in minutes'),
  },
  async ({ service, level, correlation_id, minutes_back }) => {
    const targetServices = service ? [service] : SERVICES;
    const logGroups = targetServices.map((s) => `/aws/lambda/blinkut-${STAGE}-${s}`);
    const filters = ['filter ispresent(message)'];
    if (level) filters.push(`| filter level = "${level}"`);
    if (correlation_id) filters.push(`| filter correlation_id = "${correlation_id}"`);

    const query = `fields @timestamp, service, level, message, correlation_id, error, status_code\n| ${filters.join('\n')}\n| sort @timestamp desc\n| limit 50`;
    const endSec = Math.floor(Date.now() / 1000);
    const startSec = endSec - minutes_back * 60;
    const rows = await runLogsInsights(logGroups, query, startSec, endSec);

    return {
      content: [{ type: 'text', text: JSON.stringify({ query, count: rows.length, rows }, null, 2) }],
    };
  }
);

server.tool(
  'get_red_metrics',
  'Fetch CloudWatch RED metrics (Requests, Errors, Throttles, p95 LatencyMs) for a Blinkut service.',
  {
    service: z.enum(SERVICES).describe('Service name'),
    minutes_back: z.number().min(1).max(1440).default(60).describe('Lookback window in minutes'),
  },
  async ({ service, minutes_back }) => {
    const end = new Date();
    const start = new Date(end.getTime() - minutes_back * 60 * 1000);
    const metrics = await fetchRedMetrics(service, start, end);

    return {
      content: [{ type: 'text', text: JSON.stringify({ service, window_minutes: minutes_back, metrics }, null, 2) }],
    };
  }
);

server.tool(
  'diagnose_spike',
  'Investigate why errors or throttles spiked for a service by combining RED metrics and ERROR logs with correlation IDs.',
  {
    service: z.enum(SERVICES).default('checkout').describe('Service to diagnose'),
    minutes_back: z.number().min(1).max(1440).default(60).describe('Lookback window in minutes'),
  },
  async ({ service, minutes_back }) => {
    const end = new Date();
    const start = new Date(end.getTime() - minutes_back * 60 * 1000);
    const endSec = Math.floor(end.getTime() / 1000);
    const startSec = Math.floor(start.getTime() / 1000);

    const [metrics, errorLogs] = await Promise.all([
      fetchRedMetrics(service, start, end),
      runLogsInsights(
        [`/aws/lambda/blinkut-${STAGE}-${service}`],
        'fields @timestamp, message, error, correlation_id, order_id | filter level = "ERROR" | sort @timestamp desc | limit 25',
        startSec,
        endSec
      ),
    ]);

    const totalRequests = metrics.Requests.reduce((s, d) => s + (d.value ?? 0), 0);
    const totalErrors = metrics.Errors.reduce((s, d) => s + (d.value ?? 0), 0);
    const totalThrottles = metrics.Throttles.reduce((s, d) => s + (d.value ?? 0), 0);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              service,
              window_minutes: minutes_back,
              summary: { totalRequests, totalErrors, totalThrottles },
              recent_errors: errorLogs,
              metrics,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);

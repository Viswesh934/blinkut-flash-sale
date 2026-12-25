import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL;
if (!BASE_URL) {
  throw new Error('Missing required env var: BASE_URL (pass -e BASE_URL=https://...)');
}
const STORE_ID = __ENV.STORE_ID || 'store_loadtest';
const PRODUCT_ID = __ENV.PRODUCT_ID || 'prod_loadtest';
const STOCK = Number(__ENV.STOCK || '50');
const USERS = Number(__ENV.USERS || '100');

const reserve200 = new Counter('reserve_200');
const reserve409 = new Counter('reserve_409');
const reserve429 = new Counter('reserve_429');
const reserve5xx = new Counter('reserve_5xx');

export const options = {
  scenarios: {
    flash_spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '5s', target: 50 },
        { duration: '10s', target: 100 },
        { duration: '5s', target: 0 },
      ],
      gracefulRampDown: '2s',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<2000'],
  },
};

export function setup() {
  const res = http.post(
    `${BASE_URL}/api/eval/setup`,
    JSON.stringify({
      store_id: STORE_ID,
      product_id: PRODUCT_ID,
      stock: STOCK,
      users: USERS,
    }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  check(res, { 'eval setup 200': (r) => r.status === 200 });
  const body = res.json();
  return { users: body.users };
}

export default function (data) {
  const user = data.users[(__VU + __ITER) % data.users.length];
  const res = http.post(
    `${BASE_URL}/api/cart/reserve`,
    JSON.stringify({
      store_id: STORE_ID,
      product_id: PRODUCT_ID,
      qty: 1,
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
      },
      // Expected flash-sale outcomes: 200 (reserved), 409 (sold out), 429 (load shed)
      responseCallback: http.expectedStatuses(200, 409, 429),
    }
  );

  if (res.status === 200) reserve200.add(1);
  else if (res.status === 409) reserve409.add(1);
  else if (res.status === 429) reserve429.add(1);
  else if (res.status >= 500) reserve5xx.add(1);
}

export function handleSummary(data) {
  const totalReqs = data.metrics.http_reqs?.values?.count ?? 0;
  const rps = data.metrics.http_reqs?.values?.rate ?? 0;
  const p95 = data.metrics.http_req_duration?.values?.['p(95)'] ?? 0;
  const ok200 = data.metrics.reserve_200?.values?.count ?? 0;
  const soldOut409 = data.metrics.reserve_409?.values?.count ?? 0;
  const throttled429 = data.metrics.reserve_429?.values?.count ?? 0;
  const err5xx = data.metrics.reserve_5xx?.values?.count ?? 0;
  const oversell = Math.max(0, ok200 - STOCK);
  const errorRate = totalReqs > 0 ? ((err5xx / totalReqs) * 100).toFixed(2) : '0.00';

  const report = [
    '',
    '=== Blinkut Flash Sale Load Test Summary (M6) ===',
    `Target:          ${BASE_URL}`,
    `Hot Product:     ${STORE_ID} / ${PRODUCT_ID}`,
    `Seeded Stock:    ${STOCK}`,
    `Total Requests:  ${totalReqs}`,
    `RPS:             ${rps.toFixed(1)} req/s`,
    `Latency p95:     ${p95.toFixed(1)} ms`,
    `5xx Error Rate:  ${errorRate}% (${err5xx})`,
    `200 Reserved:    ${ok200}`,
    `409 Sold Out:    ${soldOut409}`,
    `429 Load Shed:   ${throttled429}`,
    `OVERSELL COUNT:  ${oversell}  ${oversell === 0 ? '✅ PASS' : '❌ FAIL'}`,
    '=================================================',
    '',
  ].join('\n');

  return { stdout: report };
}

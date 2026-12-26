# Blinkut Flash Sale — Zero-Oversell Inventory & Checkout

Serverless, event-driven flash-sale backend built on **AWS Lambda (Node.js 24 / TypeScript)**, **Terraform**, **Amazon DynamoDB**, **SNS/SQS FIFO + DLQ**, and **Upstash Redis**.

- **Architecture, Data Model & Honest Trade-Offs (SVG diagram):** [ARCHITECTURE.md](ARCHITECTURE.md)
- **OpenAPI 3.1 Spec:** [docs/openapi.yaml](docs/openapi.yaml)
- **Event Schemas:** [docs/events.md](docs/events.md)

---

## Feature Status

| Requirement | Status | Implementation |
|---|---|---|
| **M1** Services, OpenAPI & Event Schemas | ✅ Live | `docs/openapi.yaml`, `docs/events.md`, live `/docs` & `/openapi.yaml`, `jose` HS256 JWT |
| **M2** Zero-Oversell Inventory + TTL | ✅ Live | `TransactWriteItems` (`available >= qty`), `reservations` TTL, `OVERSELL COUNT: 0` |
| **M3** Checkout Saga & Idempotency | ✅ Live | `Idempotency-Key`, HMAC-SHA256 `X-Signature` webhook, atomic confirm / release compensation |
| **M4** Outbox & Event-Driven CQRS | ✅ Live | `outbox` DynamoDB Streams → SNS FIFO → `catalog.fifo` / `notification.fifo`, idempotent consumers |
| **M5** Spike Protection & Caching | ✅ Live | Single-roundtrip Upstash Lua Token Bucket (`409` / `429 Retry-After`), DynamoDB catalog fallback |
| **M6** Load Test (`k6`) | ✅ Verified | `loadtest/flash-sale.js` — `586.0 req/s`, `p95: 161.4 ms`, `0.00%` 5xx, **0 oversell** |
| **M7** Observability & AI Ops MCP | ✅ Live | Structured JSON logs (`correlation_id`), EMF RED dashboard, `scripts/mcp-ops-server.mjs` |
| **G1** Chaos Test | ✅ Verified | `scripts/chaos-test.mjs` — disabled `notification-worker` mid-flow & verified full recovery |
| **G2** DLQ + Replay Tool | ✅ Verified | `scripts/replay-dlq.mjs` — `--dry-run` inspect & `Send → Delete` redrive |
| **Bonus (+30)** Nearest Store & Restock | ✅ Live | Upstash Geo (`GEOSEARCH`) & rolling 5-min sales velocity suggestions |

---

## Setup & Deployment

1. **Prerequisites:** Node.js `v22+`, Terraform `v1.10+`, AWS CLI (SSO or IAM profile), and an Upstash Redis database.
2. **Environment config:** Copy [.env.example](.env.example) → `.env` and fill in:
   ```env
   AWS_PROFILE=blinkut
   AWS_REGION=<your-region>
   STAGE=dev
   UPSTASH_REDIS_REST_URL=<upstash-rest-url>
   UPSTASH_REDIS_REST_TOKEN=<upstash-rest-token>
   ENABLE_EVAL_HOOKS=true
   PAYMENT_WEBHOOK_SECRET=<webhook-secret>
   JWT_SECRET=<jwt-secret>
   ```
   *(All handlers and scripts fail fast if required environment variables are missing—no hardcoded secret fallbacks.)*
3. **Install, build & deploy:**
   ```powershell
   npm install
   npm run typecheck
   npm run build
   .\scripts\tf.ps1 init
   .\scripts\tf.ps1 apply
   ```
4. **Live Swagger UI:** Open `<api_base_url>/docs` (spec served at `<api_base_url>/openapi.yaml`).

---

## Test Logins (Bearer JWT Tokens)

There are no hardcoded passwords. Generate test user JWTs dynamically via the evaluator setup hook:
```http
POST /api/eval/setup
Content-Type: application/json

{
  "store_id": "store_indiranagar",
  "product_id": "prod_bonus",
  "stock": 10,
  "users": 2
}
```
Response returns `{"users": [{"id": "eval_user_1", "token": "<JWT>"}, ...]}`.
In Swagger UI (`/docs`), click **Authorize** and paste `<JWT>` (without the `Bearer ` prefix).

---

## Verification Evidence

### M6 Load Test (`k6` against live AWS)
```text
Hot Product:     store_loadtest / prod_loadtest
Seeded Stock:    50
Total Requests:  12967
RPS:             586.0 req/s
Latency p95:     161.4 ms
5xx Error Rate:  0.00% (0)
200 Reserved:    50
409 Sold Out:    12915
429 Load Shed:   1
OVERSELL COUNT:  0  ✅ PASS
```
```powershell
k6 run -e BASE_URL=<api_base_url> loadtest/flash-sale.js
```

### G1 Chaos Test & G2 DLQ Replay
```powershell
# Chaos test (disables/re-enables notification-worker mid-flow)
node scripts/chaos-test.mjs

# DLQ inspect & replay
node scripts/replay-dlq.mjs --queue notification --stage dev --dry-run
node scripts/replay-dlq.mjs --queue notification --stage dev --max 10
```

### M7 AI Ops MCP Server
Runs over `stdio` ([scripts/mcp-ops-server.mjs](scripts/mcp-ops-server.mjs)) exposing:
- `query_logs` — CloudWatch Logs Insights filtered by `service`, `level`, or `correlation_id`
- `get_red_metrics` — `Requests`, `Errors`, `Throttles`, `p95 LatencyMs`
- `diagnose_spike` — correlates metric spikes with `ERROR` logs and `correlation_id`s

---

## AI Usage Log

This repository was built iteratively at a learning-first pace with AI assistance (Antigravity) governed by [AGENTS.md](AGENTS.md):
- **Day 0 (Planning & Setup):** Designed Serverless + Terraform + DynamoDB + SNS/SQS FIFO + Upstash architecture, configured isolated AWS SSO profile, verified Upstash connectivity, and initialized repo hygiene.
- **Day 1 (Core & CQRS):** Wrote Terraform modules (`dynamodb`, `sqs`, `compute`), `eval-setup`, `inventory-reserve`, `outbox-relay`, `catalog-consumer`, and `catalog-read`; verified zero oversell and <3s CQRS cache sync live.
- **Day 2 (Saga & Spike Guard):** Upgraded Lambdas to `nodejs24.x` (`hashicorp/aws v6.75.0`), implemented `checkout`, `order-get`, HMAC-verified `payment-webhook`, and refactored rate limiting into an atomic Upstash Lua Token Bucket. Raised AWS Lambda concurrency quota from `10` → `1000`.
- **Day 3 (Worker, DLQ & AI Ops):** Deployed `notification-worker` (verified draining buffered Day 2 events), `scripts/replay-dlq.mjs`, CloudWatch RED dashboard, and the CloudWatch AI Ops MCP server.
- **Day 4 (Load Test, Chaos, Bonus & Hardening):** Ran `k6` (`0` oversell, `586 req/s`), ran G1 chaos test, shipped live Redis Geo nearest-store & velocity restock bonus endpoints, removed hardcoded script fallbacks, and deployed live Swagger UI at `/docs`.
- **Human Review & Direction:** Chose Terraform over Serverless Framework, caught secret/env fallback anti-patterns, switched JWT signing to `jose`, extracted shared HMAC utilities, pushed for atomic Token Bucket over fixed window, and requested the explicit trade-offs review.

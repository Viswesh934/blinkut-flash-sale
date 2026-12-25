# Blinkut Flash Sale — Zero-Oversell Inventory & Checkout

Serverless, event-driven flash-sale backend built on **AWS Lambda (Node.js 24 / TypeScript)**, **Terraform**, **Amazon DynamoDB**, **SNS/SQS FIFO + DLQ**, and **Upstash Redis**.

---

## Architecture

```text
API Gateway (HTTP API)
 ├── POST /api/eval/setup                      ──► eval-setup Lambda        ──► DynamoDB (inventory + outbox)
 ├── GET  /api/stores/{storeId}/products       ──► catalog-read Lambda      ──► Upstash Redis (CQRS) / DDB fallback
 ├── POST /api/cart/reserve                    ──► inventory-reserve Lambda ──► Upstash Lua Token Bucket ──► DDB TransactWriteItems
 ├── POST /api/checkout                        ──► checkout Lambda          ──► DDB (idempotency + orders + reservations + outbox)
 ├── POST /api/payments/webhook                ──► payment-webhook Lambda   ──► HMAC-SHA256 ──► DDB Confirm / Compensate Release
 ├── GET  /api/orders/{id}                     ──► order-get Lambda         ──► DynamoDB (orders)
 ├── GET  /api/stores/{storeId}/nearest-available ► bonus-nearest-store     ──► Upstash Geo (GEOADD / GEOSEARCH)
 └── GET  /api/analytics/restock-suggestions   ──► bonus-restock            ──► Upstash rolling 5-min velocity

Event Backbone (Zero Dual Writes + Failure Isolation)
 DynamoDB outbox (Streams: NEW_IMAGE)
   └──► outbox-relay Lambda ──► SNS FIFO (MessageGroupId = store_id#product_id)
                                   ├──► catalog.fifo      (+ DLQ) ──► catalog-consumer Lambda     ──► Upstash Redis CQRS + velocity
                                   └──► notification.fifo (+ DLQ) ──► notification-worker Lambda  ──► Structured alerts (idempotent)
```

- **OpenAPI 3.1 Spec:** [docs/openapi.yaml](docs/openapi.yaml)
- **Event Schemas:** [docs/events.md](docs/events.md)
- **Full Plan:** [docs/ARCHITECTURE_AND_PLAN.md](docs/ARCHITECTURE_AND_PLAN.md)

---

## Verification Evidence

### M6 Load Test (`k6` against live AWS deployment)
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
Reproduce with:
```powershell
k6 run -e BASE_URL=<api_base_url> loadtest/flash-sale.js
```

### G1 Chaos Test (Consumer Kill & Recovery)
```powershell
$env:AWS_PROFILE = "blinkut"
$env:AWS_REGION = "<region>"
$env:STAGE = "dev"
$env:BASE_URL = "<api_base_url>"
$env:PAYMENT_WEBHOOK_SECRET = "<secret>"
node scripts/chaos-test.mjs
```
Verified: disabling `notification-worker`'s SQS trigger mid-flow left `catalog-read` and `checkout` (`CONFIRMED`) completely unaffected; re-enabling it delivered the buffered `ORDER_CONFIRMED` event cleanly with zero loss.

### G2 DLQ Replay Tool
```powershell
node scripts/replay-dlq.mjs --queue notification --stage dev --dry-run
node scripts/replay-dlq.mjs --queue notification --stage dev --max 10
```
Uses `Send` → `Delete` ordering (never loses a message mid-replay), preserves `MessageGroupId`, and appends `:replay:<timestamp>` to `MessageDeduplicationId` to bypass SQS FIFO's 5-minute dedup window.

### M7 Observability & AI Ops MCP Server
- Structured JSON logs with `correlation_id` across all Lambdas.
- CloudWatch EMF RED metrics (`Requests`, `Errors`, `Throttles`, `p95 LatencyMs`) under `Blinkut/FlashSale`.
- Terraform-managed CloudWatch Dashboard: `blinkut-dev-flash-sale`.
- Stdio MCP server ([scripts/mcp-ops-server.mjs](scripts/mcp-ops-server.mjs)) exposing `query_logs`, `get_red_metrics`, and `diagnose_spike`.

---

## Deploying with Terraform

1. Copy `.env.example` → `.env` and fill in `AWS_PROFILE`, `AWS_REGION`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, and `ENABLE_EVAL_HOOKS`.
2. Build & deploy:
```powershell
npm install
npm run typecheck
npm run build
.\scripts\tf.ps1 init
.\scripts\tf.ps1 apply
```

---

## Evaluation Walkthrough Notes

1. **Consistency Model:**
   - **Strong consistency** on `Inventory` and `Checkout` (DynamoDB conditional `TransactWriteItems`).
   - **Eventual consistency** (~1–3s) on `Catalog CQRS` (Upstash Redis updated via Streams → SNS FIFO → SQS FIFO). Even if the UI lags slightly, `POST /api/cart/reserve` rejects sold-out items with `409`.
2. **Hardest Concurrency Race & Fix:**
   - Multiple buyers hammering the last unit of one `(store_id, product_id)` simultaneously.
   - Solved by combining an atomic single-roundtrip **Upstash Lua Token Bucket** (sold-out short-circuit + per-user rate limit + waiting room) with DynamoDB **`TransactWriteItems`** (`ConditionExpression: attribute_exists(pk) AND available >= :qty`) and bounded jittered retries on `TransactionConflict`.
3. **Why DynamoDB Streams + SNS FIFO + SQS FIFO + DLQ:**
   - **No dual writes:** state + `outbox` commit atomically.
   - **Failure isolation:** SNS FIFO fans out to separate per-service SQS FIFO queues (`catalog.fifo`, `notification.fifo`).
   - **Per-product ordering:** `MessageGroupId = store_id#product_id` with High-Throughput FIFO (`perMessageGroupId`).
   - **Poison message isolation:** `ReportBatchItemFailures` + per-queue DLQ + replay tool.
4. **What Breaks First at 10x Scale & Evolution:**
   - Single hot DynamoDB partition key (`STORE#s#PRODUCT#p` caps around ~1,000 WCU/sec) → shard hot inventory across N buckets (e.g. `PRODUCT#p#SHARD#0..9`) or move hot reservation decrements into Redis Lua with async DB reconciliation.
   - `bonus-restock` uses `redis.keys('catalog:store:*')` → replace with a Redis `SET` registry (`catalog:stores`) or pre-aggregated stream counter.
   - Add CloudWatch Alarms (`DLQ depth > 0`, `Errors > 1%`) and server-side SQS `StartMessageMoveTask` for bulk DLQ redrive.

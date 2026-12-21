# Blinkut Flash Sale — Zero-Oversell Inventory & Checkout Architecture

## 1. Overview & Goals
Blinkut operates 500 dark stores and drops 50,000 units of 20 hot products at 8 PM on a festival night. This system is engineered to eliminate overselling (0% oversell under high concurrency), survive 3,000+ RPS spikes via edge rate limiting and a waiting room, and keep the catalog read model updated within seconds.

### Core Stack
- **IaC:** Terraform (`v1.17+`)
- **Compute:** AWS Lambda (Node.js 22 / TypeScript, bundled with `esbuild`) + API Gateway HTTP API
- **Source of Truth & Outbox:** Amazon DynamoDB (`TransactWriteItems` + DynamoDB Streams + TTL)
- **Event Backbone & DLQ:** Amazon SQS FIFO (`MessageGroupId = store_id#product_id`) + SQS Dead-Letter Queue
- **Cache, Rate Limiting, Waiting Room & Geo:** Upstash Redis (REST API)
- **Observability & AI Ops:** CloudWatch Structured JSON Logs (`correlation_id`), CloudWatch EMF RED Metrics & Dashboard, and an AI Ops MCP Server

---

## 2. System Architecture

```text
                         ┌─────────────────────────────────────────┐
                         │       API Gateway (HTTP API) + Edge     │
                         │  Auth • Rate Limit • Waiting Room (429) │
                         └──────┬──────────────┬─────────────┬─────┘
                                │              │             │
              ┌─────────────────▼──┐     ┌─────▼──────┐    ┌─▼────────────────┐
              │  Catalog & Read    │     │ Inventory  │    │ Checkout (Saga)  │
              │  Lambda (CQRS)     │     │ Lambda     │    │ Lambda           │
              │  Upstash + DDB     │     │ DynamoDB   │    │ DynamoDB + Outbox│
              └─────────▲──────────┘     │ + Outbox   │    └─┬───────▲────────┘
                        │                └─────┬──────┘      │       │
                        │                      │             │       │ Webhook
                        │    ┌─────────────────▼─────────────▼──┐    │ (HMAC)
                        └────┤  DynamoDB Streams → Outbox Relay │  ┌─▼──────────────┐
                             │  → SQS FIFO (by product_id) + DLQ│  │ Mock Payment   │
                             └─────────────────┬────────────────┘  │ Lambda         │
                                               │                   └────────────────┘
                             ┌─────────────────▼────────────────┐
                             │    Notification Worker Lambda    │
                             │  (Idempotent Consumer + Replay)  │
                             └──────────────────────────────────┘
```

### Service Boundaries
1. **API Gateway & Auth Middleware**
   - Validates Bearer JWTs (issued by `/api/eval/setup`) and propagates `X-Correlation-Id`.
   - Protects downstream DynamoDB capacity using Upstash Redis sliding-window rate limiting and a flash-sale waiting room (`429 Too Many Requests` + `Retry-After`).
2. **Inventory Service (Source of Truth)**
   - Owns `inventory` (`PK = STORE#<store_id>#PRODUCT#<product_id>`) and `reservations` (`PK = RES#<reservation_id>`, with DynamoDB `expires_at` TTL).
   - **Zero-oversell:** Atomic `TransactWriteItems` with `ConditionExpression: available >= :qty` decrements `available`, increments `reserved`, creates the reservation, and writes an `outbox` item in the **same transaction**.
   - TTL / sweeper releases expired `PENDING` reservations and emits `InventoryReleased`.
3. **Checkout Service (Saga Orchestrator)**
   - `POST /api/checkout` requires `Idempotency-Key` (enforced via `idempotency_keys` table with `attribute_not_exists(idempotency_key)`).
   - Saga states: `INITIATED` → `PAYMENT_PENDING` → `CONFIRMED` (or `FAILED` / `EXPIRED` → triggers Inventory `release` compensation).
   - `POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw_body>")>` (`whsec_aiopen_r2_test`).
   - Includes a **Mock Payment Provider** Lambda simulating delayed, signed, and occasionally failing webhooks.
4. **Catalog & Read Service (CQRS)**
   - Denormalized read model in Upstash Redis + DynamoDB read table, updated within seconds from SQS FIFO events.
   - Stale-while-revalidate / circuit-breaker fallback keeps `GET /api/stores/:storeId/products` available even if Inventory is slow.
5. **Notification Worker & DLQ**
   - SQS-triggered Lambda using `processed_events` (`attribute_not_exists(event_id)`) for idempotency.
   - Failed messages route to SQS DLQ with a replay CLI/endpoint.
6. **Observability & AI Ops Copilot (M7)**
   - Structured JSON logs with `correlation_id` across all Lambdas → CloudWatch Logs.
   - CloudWatch EMF RED metrics (Rate, Errors, Duration) + Dashboard.
   - **AI Ops MCP Server** querying CloudWatch Logs Insights & Metrics to answer *"why did checkout errors spike at 20:03?"*.

---

## 3. Required API & Test-Hook Contract
- `POST /api/eval/setup` *(gated by `ENABLE_EVAL_HOOKS=true`)*: seeds `{"store_id", "product_id", "stock", "users"}` → returns `{"users": [{"id", "token"}]}`.
- `GET /api/stores/:storeId/products`: returns cached CQRS catalog + stock.
- `POST /api/cart/reserve`: `{"store_id", "product_id", "qty"}` → `{"reservation_id"}` (`409` when sold out, `429` + `Retry-After` when shedding load).
- `POST /api/checkout` *(with `Idempotency-Key`)*: `{"reservation_id"}` → returns order with `id` and `status`.
- `POST /api/payments/webhook`: signed with `X-Signature: t=<unix>,v1=<HMAC-SHA256>` (`whsec_aiopen_r2_test`).
- `GET /api/orders/:id`: returns order with `status` (`CONFIRMED` once paid).

---

## 4. Bonus Features (+30 Points)
1. **Nearest-Store Fulfillment:** Seed 500 dark stores with `(lat, lng)` in Upstash Redis Geo (`GEOADD`/`GEOSEARCH`) to locate the nearest dark store with available stock when a store is sold out.
2. **Restock Suggestions from Sales Velocity:** Track rolling sales velocity per `(store_id, product_id)` in Upstash Redis from stream events and expose `GET /api/analytics/restock-suggestions` (burn rate, time-to-stockout, recommended restock).

---

## 5. Implementation Roadmap (Target: Friday)

- **Day 0 (Done): Setup & Connections**
  - Isolated AWS SSO profile (`blinkut`), Upstash Redis verified (`PONG`), Terraform `v1.17.3` installed, `.gitignore` & `.env.example` configured, public GitHub repo created.
- **Day 1: Terraform Core + Inventory + Outbox + Catalog CQRS (`M1`, `M2`, `M4`)**
  - Terraform modules for DynamoDB tables + Streams, SQS FIFO + DLQ, API Gateway HTTP API, IAM roles.
  - OpenAPI 3.1 & event schema docs.
  - Inventory Lambda (`reserve`, `confirm`, `release`, TTL sweeper), Outbox Relay Lambda, Catalog CQRS consumer & `GET /api/stores/:storeId/products`, `POST /api/eval/setup`, `POST /api/cart/reserve`.
- **Day 2: Checkout Saga + Mock Payment + Spike Protection (`M3`, `M5`)**
  - Checkout Lambda (`Idempotency-Key`, saga state machine, compensation on failure/timeout).
  - Webhook handler (`X-Signature` HMAC verification) + Mock Payment Lambda.
  - Upstash sliding-window rate limiter, flash-sale waiting room (`429` + `Retry-After`), and Catalog circuit breaker.
- **Day 3: Notification Worker, DLQ, Chaos & AI Ops (`M7`, `G1`, `G2`)**
  - Notification Worker Lambda + `processed_events` idempotency.
  - SQS DLQ + replay tool (`G2`).
  - CloudWatch structured JSON logs (`correlation_id`), EMF RED metrics + CloudWatch Dashboard, and AI Ops MCP Server (`M7`).
- **Day 4 (Friday): Load Testing, Chaos, Bonus +30 & Walkthrough (`M6`, `G1`, `Bonus`)**
  - `k6` load test against live deployment (RPS, p95, error rate, **0 oversell**).
  - Chaos test (`G1`: simulate consumer failure & verify recovery).
  - Live Bonus endpoints (Nearest-store fulfillment + Restock velocity suggestions).
  - Finalize README, architecture notes, and walkthrough prep (consistency model, hardest race, broker choice, 10x bottleneck).

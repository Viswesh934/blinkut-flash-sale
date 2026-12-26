# Architecture & Engineering Trade-Offs

![Blinkut Flash Sale Architecture](docs/architecture.svg)

---

## 1. Consistency Model
| Path | Consistency | Mechanism |
|---|---|---|
| **Inventory Reserve** (`POST /api/cart/reserve`) | **Strong** | DynamoDB `TransactWriteItems` with `ConditionExpression: attribute_exists(pk) AND available >= :qty` |
| **Checkout & Payment Webhook** | **Strong** | Conditional `TransactWriteItems` guarded by `idempotency_key` and `status = PAYMENT_PENDING` |
| **Catalog Read** (`GET /api/stores/:id/products`) | **Eventual (~1–3s)** | Updated asynchronously via DynamoDB Streams → SNS FIFO → `catalog.fifo` → Upstash Redis |
| **Notifications** (`notification-worker`) | **At-least-once + Idempotent** | Deduplicated via `processed_events` (`notification#<event_id>`) |

If the Catalog read model briefly lags a sell-out, clicking Reserve hits the strongly consistent Inventory boundary and cleanly returns `409 Sold out`.

---

## 2. Data Model

### Amazon DynamoDB (all `PAY_PER_REQUEST`)
| Table | Primary Key | Key Attributes & Features |
|---|---|---|
| `inventory` | `pk` (`STORE#<s>#PRODUCT#<p>`) | `available`, `reserved`, `sold`, `name`, `price_cents`; GSI `gsi_store` (`store_id`, `product_id`) |
| `reservations` | `reservation_id` | `store_id`, `product_id`, `user_id`, `qty`, `status`, `expires_at`, `order_id`; **TTL** on `ttl_epoch` |
| `orders` | `order_id` | `reservation_id`, `store_id`, `product_id`, `user_id`, `qty`, `status` (`PAYMENT_PENDING` → `CONFIRMED` / `FAILED`) |
| `idempotency` | `idempotency_key` | `order_id`, `request_hash`, `response_body`; **TTL** on `ttl_epoch` |
| `outbox` | `event_id` | `event_type`, `group_id` (`<s>#<p>`), `correlation_id`, `payload`; **Streams `NEW_IMAGE`** + **TTL** |
| `processed_events` | `consumer_event_key` (`<svc>#<evt>`) | `event_id`, `processed_at`; **TTL** on `ttl_epoch` |

### Upstash Redis (REST API)
| Key | Type | Purpose |
|---|---|---|
| `catalog:store:<store_id>` | `HASH` | CQRS read model (`product_id` → JSON) |
| `soldout:<store_id>:<product_id>` | `STRING` (EX 30s) | Fast-path `409` short-circuit before hitting DynamoDB |
| `tb:user:<user_id>` | `HASH` (`tokens`, `ts`) | Per-user Lua Token Bucket (`10/s`, burst `10`) |
| `tb:prod:<store_id>:<product_id>` | `HASH` (`tokens`, `ts`) | Per-product waiting-room Lua Token Bucket (`200/s`) |
| `stores:geo` | `ZSET` (52-bit geohash) | Dark-store coordinates for `GEOADD` / `GEOSEARCH` |
| `velocity:<store_id>:<product_id>` | `STRING` (EX 300s) | Rolling 5-minute demand counter for restock suggestions |

---

## 3. Honest Trade-Offs & Real Limitations

This architecture is intentionally pragmatic—it eliminates overselling and keeps operational overhead low, **but it is not immune to contention or timeouts**:

1. **Hot-Key Contention on DynamoDB (`TransactionConflict` & latency spikes):**
   - A single DynamoDB item (`STORE#<s>#PRODUCT#<p>`) shares one partition key (~1,000 WCU/sec ceiling).
   - **What breaks first under 5,000+ RPS of *available* stock:** `TransactWriteItems` requires **2x write capacity** and throws `TransactionConflict` when many buyers modify the same item simultaneously.
   - **Current mitigation:** Upstash Lua Token Bucket caps admission at `200 req/s` per hot product + `soldout` short-circuit skips DynamoDB after stock hits `0` + 2 jittered retries (15–50ms), returning `429 Retry-After: 1` when still contended.
   - **10x evolution:** Shard hot inventory across `N` buckets (`PRODUCT#<p>#SHARD#0..9`) or perform atomic stock decrements in Redis Lua with asynchronous DynamoDB ledger reconciliation.

2. **Timeout & External Dependency Risk:**
   - **Upstash Redis REST round-trip:** Every `reserve` call adds one HTTPS call to Upstash before DynamoDB. If Upstash stalls, Lambda latency climbs until the HTTP client times out (we **fail open** on Redis errors so DynamoDB remains the safety net, trading temporary spike protection for availability).
   - **API Gateway / Lambda cold starts:** First-hit Node.js 24 cold starts take ~200–350ms (warm p95 was `161.4 ms` across public internet in `k6`).
   - **No active expiry sweeper cron:** Reservations expire logically via `expires_at > nowMs` in Checkout, and DynamoDB TTL eventually deletes stale rows—but an unpaid, never-failed reservation is **not** automatically released back to `available` until an explicit EventBridge Scheduler / SQS delay sweeper is added.

3. **Bonus Restock Query Uses `redis.keys('catalog:store:*')`:**
   - Works cleanly for dev/demo scale, **but `KEYS` is `O(N)`** across the entire keyspace. At 500+ stores, replace with a maintained Redis `SET` (`catalog:stores`) or pre-aggregated stream index.

4. **Single Stage / Single Region:**
   - All resources live in one `dev` stage in `ap-south-1`. Production should isolate `staging` vs `prod` via separate AWS accounts / Terraform workspaces and add CloudWatch Alarms (`DLQ depth > 0`, `Errors > 1%`).

5. **Why `SNS FIFO` → `2 SQS FIFO` Instead of Kafka / 1 Queue:**
   - Zero cluster management vs. Kafka/Redpanda.
   - Separate queues give **failure isolation** (killing `notification-worker` doesn't block `catalog-consumer`) and independent DLQ replay (`G1`, `G2`).
   - Trade-off: Event replay from arbitrary historical offsets (beyond 14-day queue retention) is less convenient than Kafka's durable log.

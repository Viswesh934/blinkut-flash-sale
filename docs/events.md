# Blinkut Event Schemas (`v1.0`)

All domain events are written atomically to the DynamoDB `outbox` table inside the same `TransactWriteItems` call as the state mutation (**zero dual writes**). DynamoDB Streams triggers the Outbox Relay Lambda, which publishes each event to the **SNS FIFO** topic (`blinkut-<stage>-events.fifo`) with:
- `MessageGroupId = <store_id>#<product_id>` (guarantees strict per-product ordering)
- `MessageDeduplicationId = <event_id>`

---

## Common Envelope
```json
{
  "event_id": "evt_01J...",
  "event_type": "InventoryReserved",
  "schema_version": "1.0",
  "occurred_at": "2026-12-22T06:30:00.000Z",
  "correlation_id": "corr_abc123",
  "group_id": "store_1#prod_1",
  "payload": {}
}
```

---

## Event Types

### 1. `StockSeeded`
Emitted by `/api/eval/setup` when initial stock is seeded.
- **Payload:** `{ store_id, product_id, name, price_cents, available, reserved, sold }`
- **Consumers:**
  - `Catalog CQRS`: upserts product in Upstash Redis (`catalog:store:<store_id>`) and clears sold-out flag.

### 2. `InventoryReserved`
Emitted when `POST /api/cart/reserve` atomically decrements `available` and increments `reserved`.
- **Payload:** `{ store_id, product_id, reservation_id, qty, available, reserved, sold }`
- **Consumers:**
  - `Catalog CQRS`: updates cached `available` count; sets sold-out short-circuit key if `available === 0`.

### 3. `InventoryConfirmed`
Emitted when payment succeeds and reservation transitions `PENDING -> CONFIRMED` (`reserved -> sold`).
- **Payload:** `{ store_id, product_id, reservation_id, qty, available, reserved, sold }`
- **Consumers:**
  - `Catalog CQRS`: syncs `available`/`sold` and increments sales velocity metrics (Bonus).

### 4. `InventoryReleased`
Emitted when a reservation expires (TTL) or payment fails (Saga compensation), returning `reserved -> available`.
- **Payload:** `{ store_id, product_id, reservation_id, qty, available, reserved, sold }`
- **Consumers:**
  - `Catalog CQRS`: restores `available` count in Upstash Redis and clears sold-out flag.

### 5. `OrderPaymentPending`
Emitted when `POST /api/checkout` creates an order in `PAYMENT_PENDING`.
- **Payload:** `{ order_id, reservation_id, store_id, product_id, user_id, qty, status: "PAYMENT_PENDING" }`

### 6. `OrderConfirmed`
Emitted when signed payment webhook confirms payment.
- **Payload:** `{ order_id, reservation_id, store_id, product_id, user_id, qty, status: "CONFIRMED" }`
- **Consumers:**
  - `Notification Worker`: sends order confirmation notification (idempotent via `processed_events`).

### 7. `OrderFailed`
Emitted when payment fails or times out.
- **Payload:** `{ order_id, reservation_id, store_id, product_id, user_id, qty, status: "FAILED", reason }`
- **Consumers:**
  - `Notification Worker`: sends failure/release notification (idempotent via `processed_events`).

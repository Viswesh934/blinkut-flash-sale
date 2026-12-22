export type EventType =
  | 'StockSeeded'
  | 'InventoryReserved'
  | 'InventoryConfirmed'
  | 'InventoryReleased'
  | 'OrderPaymentPending'
  | 'OrderConfirmed'
  | 'OrderFailed';

export interface BaseEvent<TType extends EventType, TPayload> {
  event_id: string;
  event_type: TType;
  schema_version: '1.0';
  occurred_at: string;
  correlation_id: string;
  /** Used as SQS FIFO MessageGroupId for strict per-product ordering */
  group_id: string;
  payload: TPayload;
}

export interface StockSeededPayload {
  store_id: string;
  product_id: string;
  name: string;
  price_cents: number;
  available: number;
  reserved: number;
  sold: number;
}

export interface InventoryChangedPayload {
  store_id: string;
  product_id: string;
  reservation_id: string;
  qty: number;
  available: number;
  reserved: number;
  sold: number;
}

export interface OrderEventPayload {
  order_id: string;
  reservation_id: string;
  store_id: string;
  product_id: string;
  user_id: string;
  qty: number;
  status: 'PAYMENT_PENDING' | 'CONFIRMED' | 'FAILED';
  reason?: string;
}

export type BlinkutEvent =
  | BaseEvent<'StockSeeded', StockSeededPayload>
  | BaseEvent<'InventoryReserved', InventoryChangedPayload>
  | BaseEvent<'InventoryConfirmed', InventoryChangedPayload>
  | BaseEvent<'InventoryReleased', InventoryChangedPayload>
  | BaseEvent<'OrderPaymentPending', OrderEventPayload>
  | BaseEvent<'OrderConfirmed', OrderEventPayload>
  | BaseEvent<'OrderFailed', OrderEventPayload>;


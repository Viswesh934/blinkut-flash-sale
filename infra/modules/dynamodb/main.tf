# 1. Inventory Source of Truth (per store + product)
resource "aws_dynamodb_table" "inventory" {
  name         = "blinkut-${var.stage}-inventory"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk" # Format: STORE#<store_id>#PRODUCT#<product_id>

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "store_id"
    type = "S"
  }

  attribute {
    name = "product_id"
    type = "S"
  }

  # Allows querying all products in a store for catalog fallback / seeding
  global_secondary_index {
    name            = "gsi_store"
    hash_key        = "store_id"
    range_key       = "product_id"
    projection_type = "ALL"
  }
}

# 2. Reservations with TTL
resource "aws_dynamodb_table" "reservations" {
  name         = "blinkut-${var.stage}-reservations"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "reservation_id"

  attribute {
    name = "reservation_id"
    type = "S"
  }

  ttl {
    attribute_name = "ttl_epoch"
    enabled        = true
  }
}

# 3. Transactional Outbox (DynamoDB Streams -> Outbox Relay Lambda -> SQS FIFO)
resource "aws_dynamodb_table" "outbox" {
  name             = "blinkut-${var.stage}-outbox"
  billing_mode     = "PAY_PER_REQUEST"
  hash_key         = "event_id"
  stream_enabled   = true
  stream_view_type = "NEW_IMAGE"

  attribute {
    name = "event_id"
    type = "S"
  }

  ttl {
    attribute_name = "ttl_epoch"
    enabled        = true
  }
}

# 4. Orders (Checkout Saga State)
resource "aws_dynamodb_table" "orders" {
  name         = "blinkut-${var.stage}-orders"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "order_id"

  attribute {
    name = "order_id"
    type = "S"
  }
}

# 5. Checkout Idempotency Keys
resource "aws_dynamodb_table" "idempotency" {
  name         = "blinkut-${var.stage}-idempotency"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "idempotency_key"

  attribute {
    name = "idempotency_key"
    type = "S"
  }

  ttl {
    attribute_name = "ttl_epoch"
    enabled        = true
  }
}

# 6. Idempotent Consumer Deduplication
resource "aws_dynamodb_table" "processed_events" {
  name         = "blinkut-${var.stage}-processed-events"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "consumer_event_key" # Format: <consumer_name>#<event_id>

  attribute {
    name = "consumer_event_key"
    type = "S"
  }

  ttl {
    attribute_name = "ttl_epoch"
    enabled        = true
  }
}

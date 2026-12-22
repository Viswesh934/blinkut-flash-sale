output "inventory_table_name" {
  value = aws_dynamodb_table.inventory.name
}

output "inventory_table_arn" {
  value = aws_dynamodb_table.inventory.arn
}

output "reservations_table_name" {
  value = aws_dynamodb_table.reservations.name
}

output "reservations_table_arn" {
  value = aws_dynamodb_table.reservations.arn
}

output "outbox_table_name" {
  value = aws_dynamodb_table.outbox.name
}

output "outbox_table_arn" {
  value = aws_dynamodb_table.outbox.arn
}

output "outbox_stream_arn" {
  value = aws_dynamodb_table.outbox.stream_arn
}

output "orders_table_name" {
  value = aws_dynamodb_table.orders.name
}

output "orders_table_arn" {
  value = aws_dynamodb_table.orders.arn
}

output "idempotency_table_name" {
  value = aws_dynamodb_table.idempotency.name
}

output "idempotency_table_arn" {
  value = aws_dynamodb_table.idempotency.arn
}

output "processed_events_table_name" {
  value = aws_dynamodb_table.processed_events.name
}

output "processed_events_table_arn" {
  value = aws_dynamodb_table.processed_events.arn
}

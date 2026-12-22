output "events_topic_arn" {
  value = aws_sns_topic.events.arn
}

output "catalog_queue_arn" {
  value = aws_sqs_queue.catalog.arn
}

output "catalog_queue_url" {
  value = aws_sqs_queue.catalog.url
}

output "catalog_dlq_url" {
  value = aws_sqs_queue.catalog_dlq.url
}

output "notification_queue_arn" {
  value = aws_sqs_queue.notification.arn
}

output "notification_queue_url" {
  value = aws_sqs_queue.notification.url
}

output "notification_dlq_url" {
  value = aws_sqs_queue.notification_dlq.url
}

# 1. SNS FIFO Topic — fan-out backbone (Outbox Relay publishes once here)
resource "aws_sns_topic" "events" {
  name                        = "blinkut-${var.stage}-events.fifo"
  fifo_topic                  = true
  content_based_deduplication = false # We pass explicit MessageDeduplicationId = event_id
}

# 2. Catalog CQRS Queue + DLQ (updates Upstash Redis read model)
resource "aws_sqs_queue" "catalog_dlq" {
  name                        = "blinkut-${var.stage}-catalog-dlq.fifo"
  fifo_queue                  = true
  message_retention_seconds   = 1209600 # 14 days for replay (G2)
}

resource "aws_sqs_queue" "catalog" {
  name                       = "blinkut-${var.stage}-catalog.fifo"
  fifo_queue                 = true
  visibility_timeout_seconds = 30
  deduplication_scope        = "messageGroup"
  fifo_throughput_limit      = "perMessageGroupId" # High-throughput FIFO for 10x scale

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.catalog_dlq.arn
    maxReceiveCount     = 3
  })
}

# 3. Notification Worker Queue + DLQ (independent consumer; chaos-isolated)
resource "aws_sqs_queue" "notification_dlq" {
  name                        = "blinkut-${var.stage}-notification-dlq.fifo"
  fifo_queue                  = true
  message_retention_seconds   = 1209600 # 14 days for replay (G2)
}

resource "aws_sqs_queue" "notification" {
  name                       = "blinkut-${var.stage}-notification.fifo"
  fifo_queue                 = true
  visibility_timeout_seconds = 30
  deduplication_scope        = "messageGroup"
  fifo_throughput_limit      = "perMessageGroupId"

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.notification_dlq.arn
    maxReceiveCount     = 3
  })
}

# 4. Allow SNS FIFO Topic to send messages to both SQS FIFO queues
data "aws_iam_policy_document" "sns_to_sqs" {
  statement {
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.catalog.arn, aws_sqs_queue.notification.arn]

    principals {
      type        = "Service"
      identifiers = ["sns.amazonaws.com"]
    }

    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_sns_topic.events.arn]
    }
  }
}

resource "aws_sqs_queue_policy" "catalog" {
  queue_url = aws_sqs_queue.catalog.id
  policy    = data.aws_iam_policy_document.sns_to_sqs.json
}

resource "aws_sqs_queue_policy" "notification" {
  queue_url = aws_sqs_queue.notification.id
  policy    = data.aws_iam_policy_document.sns_to_sqs.json
}

# 5. Subscribe both SQS FIFO queues to the SNS FIFO topic (raw_message_delivery = true)
resource "aws_sns_topic_subscription" "catalog" {
  topic_arn            = aws_sns_topic.events.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.catalog.arn
  raw_message_delivery = true
}

resource "aws_sns_topic_subscription" "notification" {
  topic_arn            = aws_sns_topic.events.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.notification.arn
  raw_message_delivery = true
}

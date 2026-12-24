resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = "blinkut-${var.stage}-flash-sale"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        x      = 0
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Request Rate (RED — Rate)"
          region = var.aws_region
          stat   = "Sum"
          period = 60
          metrics = [
            ["Blinkut/FlashSale", "Requests", "Service", "inventory-reserve", "Operation", "POST /api/cart/reserve"],
            ["Blinkut/FlashSale", "Requests", "Service", "checkout", "Operation", "POST /api/checkout"],
            ["Blinkut/FlashSale", "Requests", "Service", "payment-webhook", "Operation", "POST /api/payments/webhook"],
            ["Blinkut/FlashSale", "Requests", "Service", "catalog-read", "Operation", "GET /api/stores/:storeId/products"],
            ["Blinkut/FlashSale", "Requests", "Service", "order-get", "Operation", "GET /api/orders/:id"]
          ]
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "5xx Errors & 429 Throttles (RED — Errors)"
          region = var.aws_region
          stat   = "Sum"
          period = 60
          metrics = [
            ["Blinkut/FlashSale", "Errors", "Service", "inventory-reserve", "Operation", "POST /api/cart/reserve"],
            ["Blinkut/FlashSale", "Throttles", "Service", "inventory-reserve", "Operation", "POST /api/cart/reserve"],
            ["Blinkut/FlashSale", "Errors", "Service", "checkout", "Operation", "POST /api/checkout"],
            ["Blinkut/FlashSale", "Errors", "Service", "payment-webhook", "Operation", "POST /api/payments/webhook"],
            ["Blinkut/FlashSale", "Errors", "Service", "catalog-read", "Operation", "GET /api/stores/:storeId/products"]
          ]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "Latency p95 ms (RED — Duration)"
          region = var.aws_region
          stat   = "p95"
          period = 60
          metrics = [
            ["Blinkut/FlashSale", "LatencyMs", "Service", "inventory-reserve", "Operation", "POST /api/cart/reserve"],
            ["Blinkut/FlashSale", "LatencyMs", "Service", "checkout", "Operation", "POST /api/checkout"],
            ["Blinkut/FlashSale", "LatencyMs", "Service", "payment-webhook", "Operation", "POST /api/payments/webhook"],
            ["Blinkut/FlashSale", "LatencyMs", "Service", "catalog-read", "Operation", "GET /api/stores/:storeId/products"],
            ["Blinkut/FlashSale", "LatencyMs", "Service", "order-get", "Operation", "GET /api/orders/:id"]
          ]
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "SQS FIFO Queue & DLQ Depth"
          region = var.aws_region
          stat   = "Maximum"
          period = 60
          metrics = [
            ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", "blinkut-${var.stage}-catalog.fifo"],
            ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", "blinkut-${var.stage}-notification.fifo"],
            ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", "blinkut-${var.stage}-catalog-dlq.fifo"],
            ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", "blinkut-${var.stage}-notification-dlq.fifo"]
          ]
        }
      }
    ]
  })
}

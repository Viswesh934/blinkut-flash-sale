locals {
  http_functions = {
    eval-setup = {
      route_key = "POST /api/eval/setup"
      env = {
        INVENTORY_TABLE          = var.inventory_table_name
        OUTBOX_TABLE             = var.outbox_table_name
        ENABLE_EVAL_HOOKS        = var.enable_eval_hooks
        JWT_SECRET               = var.jwt_secret
        UPSTASH_REDIS_REST_URL   = var.upstash_redis_rest_url
        UPSTASH_REDIS_REST_TOKEN = var.upstash_redis_rest_token
      }
    }
    inventory-reserve = {
      route_key = "POST /api/cart/reserve"
      env = {
        INVENTORY_TABLE          = var.inventory_table_name
        RESERVATIONS_TABLE       = var.reservations_table_name
        OUTBOX_TABLE             = var.outbox_table_name
        JWT_SECRET               = var.jwt_secret
        UPSTASH_REDIS_REST_URL   = var.upstash_redis_rest_url
        UPSTASH_REDIS_REST_TOKEN = var.upstash_redis_rest_token
      }
    }
    catalog-read = {
      route_key = "GET /api/stores/{storeId}/products"
      env = {
        INVENTORY_TABLE          = var.inventory_table_name
        UPSTASH_REDIS_REST_URL   = var.upstash_redis_rest_url
        UPSTASH_REDIS_REST_TOKEN = var.upstash_redis_rest_token
      }
    }
    checkout = {
      route_key = "POST /api/checkout"
      env = {
        RESERVATIONS_TABLE = var.reservations_table_name
        ORDERS_TABLE       = var.orders_table_name
        IDEMPOTENCY_TABLE  = var.idempotency_table_name
        OUTBOX_TABLE       = var.outbox_table_name
        JWT_SECRET         = var.jwt_secret
      }
    }
    order-get = {
      route_key = "GET /api/orders/{id}"
      env = {
        ORDERS_TABLE = var.orders_table_name
        JWT_SECRET   = var.jwt_secret
      }
    }
    payment-webhook = {
      route_key = "POST /api/payments/webhook"
      env = {
        INVENTORY_TABLE        = var.inventory_table_name
        RESERVATIONS_TABLE     = var.reservations_table_name
        ORDERS_TABLE           = var.orders_table_name
        OUTBOX_TABLE           = var.outbox_table_name
        PAYMENT_WEBHOOK_SECRET = var.payment_webhook_secret
      }
    }
    bonus-nearest-store = {
      route_key = "GET /api/stores/{storeId}/nearest-available"
      env = {
        UPSTASH_REDIS_REST_URL   = var.upstash_redis_rest_url
        UPSTASH_REDIS_REST_TOKEN = var.upstash_redis_rest_token
      }
    }
    bonus-restock = {
      route_key = "GET /api/analytics/restock-suggestions"
      env = {
        UPSTASH_REDIS_REST_URL   = var.upstash_redis_rest_url
        UPSTASH_REDIS_REST_TOKEN = var.upstash_redis_rest_token
      }
    }
    api-docs = {
      route_key = "GET /docs"
      env       = {}
    }
  }

  async_functions = {
    outbox-relay = {
      env = {
        EVENTS_TOPIC_ARN = var.events_topic_arn
      }
    }
    catalog-consumer = {
      env = {
        INVENTORY_TABLE          = var.inventory_table_name
        PROCESSED_EVENTS_TABLE   = var.processed_events_table_name
        UPSTASH_REDIS_REST_URL   = var.upstash_redis_rest_url
        UPSTASH_REDIS_REST_TOKEN = var.upstash_redis_rest_token
      }
    }
    notification-worker = {
      env = {
        PROCESSED_EVENTS_TABLE = var.processed_events_table_name
      }
    }
  }

  all_functions = merge(local.http_functions, local.async_functions)
}

# 1. IAM Role & Least-Privilege Policy for Lambdas
data "aws_iam_policy_document" "lambda_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda_exec" {
  name               = "blinkut-${var.stage}-lambda-exec"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "basic_logs" {
  role       = aws_iam_role.lambda_exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

data "aws_iam_policy_document" "lambda_app" {
  statement {
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:Query",
      "dynamodb:ConditionCheckItem"
    ]
    resources = [
      var.inventory_table_arn,
      "${var.inventory_table_arn}/index/*",
      var.reservations_table_arn,
      var.outbox_table_arn,
      var.orders_table_arn,
      var.idempotency_table_arn,
      var.processed_events_table_arn
    ]
  }

  statement {
    effect = "Allow"
    actions = [
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:DescribeStream",
      "dynamodb:ListStreams"
    ]
    resources = [var.outbox_stream_arn]
  }

  statement {
    effect    = "Allow"
    actions   = ["sns:Publish"]
    resources = [var.events_topic_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes"
    ]
    resources = [
      var.catalog_queue_arn,
      var.notification_queue_arn
    ]
  }
}

resource "aws_iam_role_policy" "lambda_app" {
  name   = "blinkut-${var.stage}-lambda-app-policy"
  role   = aws_iam_role.lambda_exec.id
  policy = data.aws_iam_policy_document.lambda_app.json
}

# 2. Package each esbuild bundle into a zip
data "archive_file" "lambda_zip" {
  for_each    = local.all_functions
  type        = "zip"
  source_file = "${var.dist_dir}/${each.key}/index.mjs"
  output_path = "${var.dist_dir}/${each.key}.zip"
}

# 3. CloudWatch Log Groups (7-day retention to keep costs near $0)
resource "aws_cloudwatch_log_group" "lambda_logs" {
  for_each          = local.all_functions
  name              = "/aws/lambda/blinkut-${var.stage}-${each.key}"
  retention_in_days = 7
}

# 4. Lambda Functions
resource "aws_lambda_function" "fn" {
  for_each         = local.all_functions
  function_name    = "blinkut-${var.stage}-${each.key}"
  role             = aws_iam_role.lambda_exec.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  filename         = data.archive_file.lambda_zip[each.key].output_path
  source_code_hash = data.archive_file.lambda_zip[each.key].output_base64sha256
  memory_size      = 256
  timeout          = 15

  environment {
    variables = each.value.env
  }

  depends_on = [aws_cloudwatch_log_group.lambda_logs]
}

# 5. Event Source Mappings (DynamoDB Stream + SQS FIFO)
resource "aws_lambda_event_source_mapping" "outbox_stream" {
  event_source_arn       = var.outbox_stream_arn
  function_name          = aws_lambda_function.fn["outbox-relay"].arn
  starting_position      = "LATEST"
  batch_size             = 10
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_lambda_event_source_mapping" "catalog_sqs" {
  event_source_arn        = var.catalog_queue_arn
  function_name           = aws_lambda_function.fn["catalog-consumer"].arn
  batch_size              = 10
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_lambda_event_source_mapping" "notification_sqs" {
  event_source_arn        = var.notification_queue_arn
  function_name           = aws_lambda_function.fn["notification-worker"].arn
  batch_size              = 10
  function_response_types = ["ReportBatchItemFailures"]
}

# 6. API Gateway HTTP API
resource "aws_apigatewayv2_api" "http" {
  name          = "blinkut-${var.stage}-api"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true
}

resource "aws_apigatewayv2_integration" "http_lambda" {
  for_each               = local.http_functions
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn[each.key].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "http_route" {
  for_each  = local.http_functions
  api_id    = aws_apigatewayv2_api.http.id
  route_key = each.value.route_key
  target    = "integrations/${aws_apigatewayv2_integration.http_lambda[each.key].id}"
}

resource "aws_apigatewayv2_route" "openapi_yaml" {
  api_id    = aws_apigatewayv2_api.http.id
  route_key = "GET /openapi.yaml"
  target    = "integrations/${aws_apigatewayv2_integration.http_lambda["api-docs"].id}"
}

resource "aws_lambda_permission" "apigw_invoke" {
  for_each      = local.http_functions
  statement_id  = "AllowAPIGatewayInvoke-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn[each.key].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*"
}

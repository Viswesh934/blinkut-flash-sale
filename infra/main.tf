module "dynamodb" {
  source = "./modules/dynamodb"
  stage  = var.stage
}

module "sqs" {
  source = "./modules/sqs"
  stage  = var.stage
}

module "compute" {
  source = "./modules/compute"

  stage                    = var.stage
  dist_dir                 = "${path.module}/../dist"
  upstash_redis_rest_url   = var.upstash_redis_rest_url
  upstash_redis_rest_token = var.upstash_redis_rest_token
  jwt_secret               = var.jwt_secret
  payment_webhook_secret   = var.payment_webhook_secret
  enable_eval_hooks        = var.enable_eval_hooks

  inventory_table_name        = module.dynamodb.inventory_table_name
  inventory_table_arn         = module.dynamodb.inventory_table_arn
  reservations_table_name     = module.dynamodb.reservations_table_name
  reservations_table_arn      = module.dynamodb.reservations_table_arn
  outbox_table_name           = module.dynamodb.outbox_table_name
  outbox_table_arn            = module.dynamodb.outbox_table_arn
  outbox_stream_arn           = module.dynamodb.outbox_stream_arn
  orders_table_name           = module.dynamodb.orders_table_name
  orders_table_arn            = module.dynamodb.orders_table_arn
  idempotency_table_name      = module.dynamodb.idempotency_table_name
  idempotency_table_arn       = module.dynamodb.idempotency_table_arn
  processed_events_table_name = module.dynamodb.processed_events_table_name
  processed_events_table_arn  = module.dynamodb.processed_events_table_arn

  events_topic_arn       = module.sqs.events_topic_arn
  catalog_queue_arn      = module.sqs.catalog_queue_arn
  notification_queue_arn = module.sqs.notification_queue_arn
}

module "observability" {
  source     = "./modules/observability"
  stage      = var.stage
  aws_region = var.aws_region
}

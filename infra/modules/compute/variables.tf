variable "stage" {
  type = string
}

variable "dist_dir" {
  type = string
}

variable "upstash_redis_rest_url" {
  type      = string
  sensitive = true
}

variable "upstash_redis_rest_token" {
  type      = string
  sensitive = true
}

variable "jwt_secret" {
  type      = string
  sensitive = true
}

variable "payment_webhook_secret" {
  type      = string
  sensitive = true
}

variable "enable_eval_hooks" {
  type    = string
  default = "true"
}

variable "inventory_table_name" { type = string }
variable "inventory_table_arn" { type = string }
variable "reservations_table_name" { type = string }
variable "reservations_table_arn" { type = string }
variable "outbox_table_name" { type = string }
variable "outbox_table_arn" { type = string }
variable "outbox_stream_arn" { type = string }
variable "orders_table_name" { type = string }
variable "orders_table_arn" { type = string }
variable "idempotency_table_name" { type = string }
variable "idempotency_table_arn" { type = string }
variable "processed_events_table_name" { type = string }
variable "processed_events_table_arn" { type = string }

variable "events_topic_arn" { type = string }
variable "catalog_queue_arn" { type = string }
variable "notification_queue_arn" { type = string }

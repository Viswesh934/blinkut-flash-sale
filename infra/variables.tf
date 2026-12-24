variable "aws_region" {
  description = "AWS region for all Blinkut resources (matches Upstash Redis region)"
  type        = string
  default     = "ap-south-1"
}

variable "aws_profile" {
  description = "Dedicated AWS CLI/SSO profile for Blinkut"
  type        = string
  default     = "blinkut"
}

variable "stage" {
  description = "Deployment stage (dev, prod)"
  type        = string
  default     = "dev"
}

variable "upstash_redis_rest_url" {
  description = "Upstash Redis REST URL"
  type        = string
  sensitive   = true
}

variable "upstash_redis_rest_token" {
  description = "Upstash Redis REST Token"
  type        = string
  sensitive   = true
}

variable "jwt_secret" {
  description = "HS256 secret for signing/verifying user JWTs"
  type        = string
  sensitive   = true
}

variable "payment_webhook_secret" {
  description = "HMAC-SHA256 secret for verifying payment webhooks"
  type        = string
  sensitive   = true
}

variable "enable_eval_hooks" {
  description = "Enable POST /api/eval/setup endpoint"
  type        = string
  default     = "true"
}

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

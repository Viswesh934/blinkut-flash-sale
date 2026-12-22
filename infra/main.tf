module "dynamodb" {
  source = "./modules/dynamodb"
  stage  = var.stage
}

module "sqs" {
  source = "./modules/sqs"
  stage  = var.stage
}

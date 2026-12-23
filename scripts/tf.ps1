param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$TerraformArgs
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root '.env'

if (-not (Test-Path $envFile)) {
  throw "Missing .env file at $envFile"
}

$envMap = @{}
Get-Content $envFile | ForEach-Object {
  $line = $_.Trim()
  if ($line -and -not $line.StartsWith('#')) {
    $idx = $line.IndexOf('=')
    if ($idx -gt 0) {
      $k = $line.Substring(0, $idx).Trim()
      $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
      $envMap[$k] = $v
    }
  }
}

$env:AWS_PROFILE = $envMap['AWS_PROFILE']
$env:TF_VAR_upstash_redis_rest_url = $envMap['UPSTASH_REDIS_REST_URL']
$env:TF_VAR_upstash_redis_rest_token = $envMap['UPSTASH_REDIS_REST_TOKEN']
$env:TF_VAR_jwt_secret = $envMap['JWT_SECRET']
$env:TF_VAR_payment_webhook_secret = $envMap['PAYMENT_WEBHOOK_SECRET']
$env:TF_VAR_enable_eval_hooks = $envMap['ENABLE_EVAL_HOOKS']

Push-Location (Join-Path $root 'infra')
try {
  & terraform @TerraformArgs
  exit $LASTEXITCODE
} finally {
  Pop-Location
}

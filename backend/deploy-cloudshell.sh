#!/usr/bin/env bash
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
STACK_NAME="${STACK_NAME:-taskops-bedrock}"
ALLOWED_ORIGIN="${ALLOWED_ORIGIN:-*}"
DAILY_QUOTA="${DAILY_QUOTA:-100}"
API_DAILY_QUOTA="${API_DAILY_QUOTA:-10000}"
ALARM_EMAIL="${ALARM_EMAIL:-}"
PARAMETER_OVERRIDES=("AllowedOrigin=$ALLOWED_ORIGIN" "DailyQuota=$DAILY_QUOTA" "ApiDailyQuota=$API_DAILY_QUOTA" "AlarmEmail=$ALARM_EMAIL")
if [[ -n "${SUPABASE_URL:-}" || -n "${SUPABASE_PUBLISHABLE_KEY:-}" ]]; then
  if [[ -z "${SUPABASE_URL:-}" || -z "${SUPABASE_PUBLISHABLE_KEY:-}" ]]; then
    printf 'Set both SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY.\n' >&2
    exit 1
  fi
  PARAMETER_OVERRIDES+=("SupabaseUrl=$SUPABASE_URL" "SupabasePublishableKey=$SUPABASE_PUBLISHABLE_KEY")
fi
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
BUCKET="taskops-deploy-${ACCOUNT_ID}-${REGION}"

if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  if [[ "$REGION" == "us-east-1" ]]; then
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" >/dev/null
  else
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
      --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
  fi
  aws s3api put-public-access-block --bucket "$BUCKET" \
    --public-access-block-configuration \
    'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'
fi

(cd src && npm ci --omit=dev)
aws cloudformation package \
  --template-file template.yaml \
  --s3-bucket "$BUCKET" \
  --output-template-file packaged.yaml \
  --region "$REGION" >/dev/null
aws cloudformation deploy \
  --template-file packaged.yaml \
  --stack-name "$STACK_NAME" \
  --region "$REGION" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "${PARAMETER_OVERRIDES[@]}" \
  --tags Project=TaskOps

ENDPOINT="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" --query "Stacks[0].Outputs[?OutputKey=='ApiEndpoint'].OutputValue" --output text)"
API_KEY_ID="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" --query "Stacks[0].Outputs[?OutputKey=='ApiKeyId'].OutputValue" --output text)"
API_KEY="$(aws apigateway get-api-key --api-key "$API_KEY_ID" --include-value --region "$REGION" --query value --output text)"
USER_POOL_ID="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)"
USER_POOL_CLIENT_ID="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" --query "Stacks[0].Outputs[?OutputKey=='UserPoolClientId'].OutputValue" --output text)"

umask 077
printf '{"endpoint":"%s","apiKey":"%s","cognitoRegion":"%s","userPoolId":"%s","userPoolClientId":"%s","stack":"%s","bucket":"%s"}\n' \
  "$ENDPOINT" "$API_KEY" "$REGION" "$USER_POOL_ID" "$USER_POOL_CLIENT_ID" "$STACK_NAME" "$BUCKET" >deployment-output.json
printf 'Endpoint: %s\nStack: %s\nDeployment bucket: %s\nSensitive local client config: deployment-output.json\n' \
  "$ENDPOINT" "$STACK_NAME" "$BUCKET"

#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/paypal-sandbox-provider-status.sh"

order='{"id":"MOCKORDER123","status":"COMPLETED","purchase_units":[{"custom_id":"sample-ref","amount":{"value":"250.00","currency_code":"USD","breakdown":{"item_total":{"currency_code":"USD","value":"250.00"}}},"payments":{"captures":[{"id":"MOCKCAP123","status":"COMPLETED","amount":{"value":"250.00","currency_code":"USD"}}]}}]}'
paypal_require_existing_sandbox_capture MOCKORDER123 <<<"$order"

expect_denied() {
  local fixture="$1" predicate="$2" msg status=0
  msg=$(paypal_require_existing_sandbox_capture MOCKORDER123 <<<"$fixture" 2>&1) || status=$?
  test "$status" = 34
  [[ "$msg" == *"$predicate"* ]]
  [[ "$msg" != *"sample-ref"* && "$msg" != *"MOCKCAP123"* ]]
}

expect_denied "$(jq -c '.status="APPROVED"' <<<"$order")" order_completed
expect_denied "$(jq -c '.id="WRONGORDER"' <<<"$order")" order_identity
expect_denied "$(jq -c 'del(.purchase_units[0].custom_id)' <<<"$order")" internal_reference
expect_denied "$(jq -c '.purchase_units[0].payments.captures=[]' <<<"$order")" capture_count
expect_denied "$(jq -c '.purchase_units[0].payments.captures|=.+.' <<<"$order")" capture_count
expect_denied "$(jq -c '.purchase_units[0].payments.captures[0].status="PENDING"' <<<"$order")" capture_completed
expect_denied "$(jq -c '.purchase_units[0].payments.captures[0].amount.value="249.99"' <<<"$order")" capture_amount
expect_denied "$(jq -c '.purchase_units[0].amount.currency_code="EUR"' <<<"$order")" order_amount
expect_denied "not valid JSON" invalid_provider_response
echo 'PAYPAL_SANDBOX_CAPTURE_PREFLIGHT_CONTRACT=PASS'

#!/usr/bin/env bash

paypal_require_prepare_provider_status() {
  local observed="${1:-}"
  printf 'PAYPAL_SANDBOX_PROVIDER_STATUS_OBSERVED=%s\n' "$observed"

  case "$observed" in
    CREATED|PAYER_ACTION_REQUIRED)
      return 0
      ;;
    *)
      printf 'PAYPAL_SANDBOX_PROVIDER_STATUS_INVALID=%s\n' "$observed" >&2
      return 42
      ;;
  esac
}

# PayPal amount objects can include an optional breakdown. Match the required
# fields and report only failed predicate names, never the provider payload.
paypal_require_existing_sandbox_capture() {
  local expected_id="$1" failed
  failed=$(jq -er --arg id "$expected_id" '
    .purchase_units[0] as $unit |
    $unit.payments.captures[0] as $capture |
    {
      order_identity: (.id == $id),
      order_completed: (.status == "COMPLETED"),
      unit_count: ((.purchase_units | length) == 1),
      internal_reference: ($unit.custom_id | type == "string" and length > 0),
      order_amount: ($unit.amount.value == "250.00" and $unit.amount.currency_code == "USD"),
      capture_count: (($unit.payments.captures | length) == 1),
      capture_identity: ($capture.id | type == "string" and length > 0),
      capture_completed: ($capture.status == "COMPLETED"),
      capture_amount: ($capture.amount.value == "250.00" and $capture.amount.currency_code == "USD")
    } | to_entries | map(select(.value != true).key) | join(",")
  ' 2>/dev/null) || { echo 'PAYPAL_SANDBOX_CAPTURE_PREFLIGHT_FAIL=invalid_provider_response' >&2; return 34; }
  if [ -n "$failed" ]; then
    echo "PAYPAL_SANDBOX_CAPTURE_PREFLIGHT_FAIL=$failed" >&2
    return 34
  fi
}

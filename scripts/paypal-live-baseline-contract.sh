#!/usr/bin/env bash
# Pure response checks; this file cannot contact Cloudflare or change a deployment.
paypal_live_active_version_matches() {
  local expected="$1"
  [[ "$expected" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
  jq -e --arg expected "$expected" '
    .success == true and
    (.result.deployments | length) == 1 and
    (.result.deployments[0].versions | length) == 1 and
    .result.deployments[0].versions[0].version_id == $expected and
    .result.deployments[0].versions[0].percentage == 100
  ' >/dev/null
}

paypal_live_version_is_fail_closed() {
  local expected="$1"
  jq -e --arg expected "$expected" '
    .success == true and .result.id == $expected and
    (.result.resources.bindings as $bindings |
      ({
        PAYPAL_ENVIRONMENT:"live",
        PAYPAL_ORDER_CREATION_ENABLED:"false",
        PAYPAL_LIVE_ORDER_CREATION_ENABLED:"false",
        PAYPAL_AUTOMATIC_CAPTURE_ENABLED:"false",
        PAYPAL_AUTOMATIC_RECONCILIATION_ENABLED:"false",
        PAYPAL_SUBSCRIPTIONS_ENABLED:"false",
        PRODUCTION_AUTHORIZED:"false",
        FINANCIAL_EXECUTION_AUTHORIZED:"false",
        PAYPAL_AUTOMATIC_CAPTURE_MAX_MINOR:"0",
        MAX_AUTONOMOUS_CAPITAL_USD:"0"
      } | to_entries) as $expected_flags |
      all($expected_flags[]; . as $flag |
        [$bindings[] | select(.name == $flag.key)] as $matches |
        ($matches | length) == 1 and
        $matches[0].type == "plain_text" and $matches[0].text == $flag.value))
  ' >/dev/null
}

#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/paypal-live-baseline-contract.sh"
version=07d70774-aaaa-4444-bbbb-000000000001
other=07d70774-aaaa-4444-bbbb-000000000002
single=$(jq -cn --arg v "$version" '{success:true,result:{deployments:[{versions:[{version_id:$v,percentage:100}]}]}}')
paypal_live_active_version_matches "$version" <<<"$single"
if paypal_live_active_version_matches "$other" <<<"$single"; then exit 1; fi
if paypal_live_active_version_matches "$version" <<<"$(jq -c --arg v "$other" '.result.deployments[0].versions=[{version_id:.result.deployments[0].versions[0].version_id,percentage:99},{version_id:$v,percentage:1}]' <<<"$single")"; then exit 1; fi
flags=$(jq -cn --arg v "$version" '{
 success:true,result:{id:$v,resources:{bindings:({
   PAYPAL_ENVIRONMENT:"live",PAYPAL_ORDER_CREATION_ENABLED:"false",PAYPAL_LIVE_ORDER_CREATION_ENABLED:"false",
   PAYPAL_AUTOMATIC_CAPTURE_ENABLED:"false",PAYPAL_AUTOMATIC_RECONCILIATION_ENABLED:"false",PAYPAL_SUBSCRIPTIONS_ENABLED:"false",
   PRODUCTION_AUTHORIZED:"false",FINANCIAL_EXECUTION_AUTHORIZED:"false",PAYPAL_AUTOMATIC_CAPTURE_MAX_MINOR:"0",MAX_AUTONOMOUS_CAPITAL_USD:"0"
 }|to_entries|map({name:.key,type:"plain_text",text:.value}))}}}')
paypal_live_version_is_fail_closed "$version" <<<"$flags"
mutant='
  (.result.resources.bindings[] | select(.name=="PAYPAL_AUTOMATIC_CAPTURE_ENABLED")).text="true"
  (.result.resources.bindings[] | select(.name=="PAYPAL_ENVIRONMENT")).text="sandbox"
  .result.resources.bindings |= .[1:]
  .result.resources.bindings += [.result.resources.bindings[0]]
  (.result.resources.bindings[0]).type="secret_text"
  .success=false
'
while IFS= read -r expression; do
  [ -n "$expression" ] || continue
  if paypal_live_version_is_fail_closed "$version" <<<"$(jq -c "$expression" <<<"$flags")"; then exit 1; fi
done <<<"$mutant"
echo PAYPAL_LIVE_BASELINE_CONTRACT=PASS

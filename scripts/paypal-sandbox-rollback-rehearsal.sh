#!/usr/bin/env bash
set -euo pipefail
export CI=true
uuid='^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
[[ "${EXPECTED_SHA:-}" =~ ^[a-f0-9]{40}$ ]] && [ "$GITHUB_SHA" = "$EXPECTED_SHA" ] &&
  [ "$(git rev-parse HEAD)" = "$EXPECTED_SHA" ] || { echo DRILL_SHA=FAIL >&2; exit 2; }
[[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[a-f0-9]{32}$ && "${SANDBOX_D1_ID:-}" =~ $uuid &&
   "${SANDBOX_WORKERS_SUBDOMAIN:-}" =~ ^[a-z0-9][a-z0-9-]{0,48}$ ]] || { echo DRILL_SANDBOX_CONFIG=FAIL >&2; exit 3; }
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]{1,16}$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]{1,4}$ ]] || exit 4
test -n "${CLOUDFLARE_API_TOKEN:-}" && test -n "${SANDBOX_D1_READ_TOKEN:-}" || { echo DRILL_DEDICATED_TOKENS=FAIL >&2; exit 3; }

worker="jadel-paypal-rehearsal-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
db_name=jadel-commercial-paypal-sandbox
base="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
api="$base/workers/scripts/$worker"
url="https://$worker.$SANDBOX_WORKERS_SUBDOMAIN.workers.dev/health"
root=$(mktemp -d)
config="$root/wrangler.json"
worker_http_status() {
  curl -sS --max-time 15 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api/settings"
}
cleanup() {
  # Never delete an existing customer Worker, D1 database, or any other resource.
  if [ "${owned:-false}" = true ]; then
    curl --fail-with-body -sS --max-time 20 -X DELETE -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api" |
      jq -e '.success==true' >/dev/null || { echo "DRILL_CLEANUP=FAIL worker=$worker" >&2; return 1; }
    owned=false
    for _ in $(seq 1 6); do
      if [ "$(worker_http_status)" = 404 ]; then
        echo DRILL_CLEANUP=PASS
        return 0
      fi
      sleep 2
    done
    echo "DRILL_CLEANUP=FAIL_DELETE_NOT_OBSERVED worker=$worker" >&2
    return 1
  fi
}
trap 'rc=$?; cleanup || rc=5; rm -rf "$root"; exit "$rc"' EXIT

meta=$(curl --fail-with-body -sS --max-time 20 -H "Authorization: Bearer $SANDBOX_D1_READ_TOKEN" "$base/d1/database/$SANDBOX_D1_ID")
jq -e --arg name "$db_name" --arg uuid "$SANDBOX_D1_ID"   '.success==true and .result.name==$name and .result.uuid==$uuid' <<<"$meta" >/dev/null || { echo DRILL_D1_IDENTITY=FAIL >&2; exit 6; }
unset meta SANDBOX_D1_READ_TOKEN

cf_get() { curl --fail-with-body -sS --max-time 15 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api/$1"; }
status=$(curl -sS --max-time 15 -o "$root/existing.json" -w '%{http_code}'   -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api/settings")
# A transport error or unknown error is not permission to replace or delete a resource.
test "$status" = 404 || { echo "DRILL_TARGET_NOT_FRESH status=$status" >&2; exit 7; }

cp commercial-runtime/rollback-rehearsal/worker.mjs "$root/worker.mjs"
npm install --prefix "$root" --no-save --ignore-scripts "wrangler@$WRANGLER_VERSION"
wrangler="$root/node_modules/.bin/wrangler"
test "$("$wrangler" --version | tr -d '\r\n[:space:]')" = "$WRANGLER_VERSION"
deploy_marker() {
  jq -n --arg w "$worker" --arg db "$SANDBOX_D1_ID" --arg n "$db_name" --arg m "$1" '{
    name:$w,main:"worker.mjs",compatibility_date:"2026-08-31",workers_dev:true,preview_urls:false,
    vars:{REHEARSAL_MARKER:$m},d1_databases:[{binding:"REHEARSAL_DB",database_name:$n,database_id:$db}]
  }' >"$config"
  "$wrangler" deploy --config "$config"
}

# Compiler/install are done and the authoritative account returned not-found for
# this unique run-owned name. Cleanup is armed before the first remote write.
owned=true
active() {
  cf_get 'deployments?per_page=1' | jq -er '
    select(.success==true and (.result.deployments|length)==1) |
    .result.deployments[0] | select((.versions|length)==1 and .versions[0].percentage==100) |
    [.id,.versions[0].version_id] | @tsv'
}
wait_active() {
  local previous="${1:-}" target="${2:-}" pair current_deploy current_version
  for _ in $(seq 1 12); do
    if pair=$(active); then
      IFS=$'\t' read -r current_deploy current_version <<<"$pair"
      if [[ "$current_deploy" =~ $uuid && "$current_version" =~ $uuid ]] &&
         [ "$current_deploy" != "$previous" ] && { [ -z "$target" ] || [ "$target" = "$current_version" ]; }; then
        printf '%s\n' "$pair"; return 0
      fi
    fi
    sleep 2
  done
  echo DRILL_AUTHORITATIVE_STATE_NOT_OBSERVED >&2; return 8
}
health() {
  local marker="$1" hits=0 body
  for i in $(seq 1 18); do
    if body=$(curl --fail-with-body -sS --max-time 5 "$url?probe=$i") &&
       jq -e --arg m "$marker" '.status=="ok" and .marker==$m and .d1=="read_ok" and .payments=="disabled"' <<<"$body" >/dev/null; then
      hits=$((hits+1)); [ "$hits" != 3 ] || return 0
    else hits=0
    fi
    sleep 2
  done
  echo "DRILL_HEALTH=FAIL marker=$marker" >&2; return 9
}

deploy_marker A
pair=$(wait_active); IFS=$'\t' read -r deploy_a version_a <<<"$pair"
health A
deploy_marker B
pair=$(wait_active "$deploy_a"); IFS=$'\t' read -r deploy_b version_b <<<"$pair"
test "$version_a" != "$version_b"
health B
start=$SECONDS
"$wrangler" rollback "$version_a" --yes --config "$config"
pair=$(wait_active "$deploy_b" "$version_a"); IFS=$'\t' read -r deploy_restore version_restore <<<"$pair"
test "$deploy_restore" != "$deploy_a"
health A
duration=$((SECONDS-start))
[ "$duration" -le 120 ] || { echo "DRILL_RESTORE_TARGET_EXCEEDED seconds=$duration target=120" >&2; exit 10; }
cleanup

mkdir -p evidence
jq -n --arg sha "$EXPECTED_SHA" --arg run "$GITHUB_RUN_ID"   --arg da "$deploy_a" --arg va "$version_a" --arg db "$deploy_b" --arg vb "$version_b"   --arg dr "$deploy_restore" --arg vr "$version_restore" --argjson rt "$duration" '{
    schema:"jadel.cloudflare.rollback-rehearsal.v1",status:"PASS",subject_sha:$sha,run_id:$run,scope:"isolated_sandbox_fixture",
    checkpoints:[{deployment:$da,version:$va,traffic:100},{deployment:$db,version:$vb,traffic:100},{deployment:$dr,version:$vr,traffic:100}],
    health_successes_per_checkpoint:3,restore_observed_seconds:$rt,d1_binding_read_probe:"PASS",
    paypal_calls:0,d1_writes:0,disposable_worker_cleanup:"PASS"
  }' >evidence/paypal-sandbox-rollback.json
sha256sum evidence/paypal-sandbox-rollback.json >evidence/paypal-sandbox-rollback.sha256
echo "PAYPAL_SANDBOX_ROLLBACK=PASS restore_seconds=$duration"

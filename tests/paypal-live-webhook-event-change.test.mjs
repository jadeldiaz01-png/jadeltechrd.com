import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync('.github/workflows/paypal-live-webhook-add-approved-event.yml', 'utf8');

test('LIVE webhook update is exact-SHA gated and requires the worker capture guard to pass', () => {
  assert.match(workflow, /confirmation:[\s\S]*ADD_CHECKOUT_ORDER_APPROVED_TO_PAYPAL_LIVE_WEBHOOK/);
  assert.match(workflow, /EXPECTED_SHA:[\s\S]*inputs\.expected_sha/);
  assert.match(workflow, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(workflow, /test "\$GITHUB_SHA" = "\$EXPECTED_SHA"/);
  assert.match(workflow, /name: d1-live-readonly-audit/);
  assert.match(workflow, /secrets\.CLOUDFLARE_D1_READONLY_API_TOKEN/);
  assert.match(workflow, /accounts\/\$account\/tokens\/verify/);
  assert.doesNotMatch(workflow, /user\/tokens\/verify/);
  assert.match(workflow, /name: jadeltechrd/);
  assert.match(workflow, /needs: worker-config/);
  assert.match(workflow, /needs\.worker-config\.result == 'success'/);
  assert.match(workflow, /WORKER_REQUIRED_SECRET_BINDING=FAIL/);
  assert.match(workflow, /EXPECTED_PRIOR_WORKER_VERSION:[^\n]+inputs\.expected_prior_worker_version/);
  assert.match(workflow, /WORKER_WEBHOOK_BASELINE=FAIL_ACTIVE_VERSION_MISMATCH/);
  assert.match(workflow, /WORKER_WEBHOOK_BASELINE=FAIL_UNSAFE_FLAGS/);
  assert.match(workflow, /WORKER_WEBHOOK_BASELINE=FAIL_CONCURRENT_DRIFT/);
  assert.match(workflow, /CLOUDFLARE_API_TOKEN_RAW: \$\{\{ secrets\.CLOUDFLARE_D1_READONLY_API_TOKEN \}\}/);
});

test('preparation and activation share a fail-closed baseline without forming a circular prerequisite', () => {
  const activation = fs.readFileSync('.github/workflows/paypal-live-activate.yml', 'utf8');
  const deploy = fs.readFileSync('.github/workflows/deploy-commercial-runtime.yml', 'utf8');
  const guard = fs.readFileSync('scripts/paypal-live-baseline-contract.sh', 'utf8');
  for (const step of [workflow, activation, deploy]) {
    assert.match(step, /group: jadel-commercial-runtime-production-deploy/);
    assert.match(step, /cancel-in-progress: false/);
  }
  for (const step of [workflow, activation]) {
    assert.match(step, /source [^\n]*scripts\/paypal-live-baseline-contract\.sh/);
    assert.match(step, /paypal_live_active_version_matches "\$EXPECTED_PRIOR_WORKER_VERSION"/);
    assert.match(step, /paypal_live_version_is_fail_closed "\$EXPECTED_PRIOR_WORKER_VERSION"/);
  }
  for (const flag of ['PAYPAL_ORDER_CREATION_ENABLED','PAYPAL_LIVE_ORDER_CREATION_ENABLED','PAYPAL_AUTOMATIC_CAPTURE_ENABLED','PAYPAL_AUTOMATIC_RECONCILIATION_ENABLED','PAYPAL_SUBSCRIPTIONS_ENABLED','PRODUCTION_AUTHORIZED','FINANCIAL_EXECUTION_AUTHORIZED']) {
    assert.ok(guard.includes(flag + ':"false"'),flag);
  }
  assert.match(guard, /PAYPAL_AUTOMATIC_CAPTURE_MAX_MINOR:"0"/);
  assert.match(guard, /MAX_AUTONOMOUS_CAPITAL_USD:"0"/);
  const guardStep = workflow.indexOf('paypal_live_version_is_fail_closed');
  const patchStep = workflow.indexOf('-X PATCH');
  const providerStep = activation.indexOf('required_events=("CHECKOUT.ORDER.APPROVED"');
  assert.ok(guardStep > 0 && patchStep > guardStep);
  assert.ok(providerStep > 0 && providerStep < activation.indexOf('npx wrangler deploy'));
  assert.doesNotMatch(workflow, /WORKER_FINANCIAL_EXECUTION_AUTHORIZED=EXPLICIT_TRUE|test "\$capture_max" = 25000/);
});

test('mutation only adds CHECKOUT.ORDER.APPROVED to the existing webhook event list', () => {
  assert.match(workflow, /PATCH/);
  assert.match(workflow, /path:"\/event_types"/);
  assert.match(workflow, /CHECKOUT\.ORDER\.APPROVED/);
  assert.match(workflow, /https:\/\/intake\.jadeltechrd\.com\/api\/v1\/paypal\/webhooks/);
  assert.match(workflow, /original_names/);
  assert.match(workflow, /PAYPAL_LIVE_WEBHOOK_EVENT_VERIFY=PASS/);
  assert.doesNotMatch(workflow, /v2\/checkout\/orders|\/capture|\/refund|payouts|wrangler\s+deploy/i);
  assert.doesNotMatch(workflow, /curl\s+-v|echo\s+(?:"\$client_secret"|"\$token"|"Authorization: Bearer \$token")/i);
});

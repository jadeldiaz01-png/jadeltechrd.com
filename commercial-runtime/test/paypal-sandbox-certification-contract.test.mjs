import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(fileURLToPath(new URL(path, root)), "utf8");
const workflow = read(".github/workflows/paypal-real-sandbox-e2e.yml");
const provider = read("scripts/paypal-sandbox-provider.sh");
const certifier = read("scripts/paypal-sandbox-certify.sh");

test("sandbox D1 preparation and read-only certification use separate credentials", () => {
  const preparation = workflow.match(/  prepare-sandbox-d1:[\s\S]*?(?=\n  paypal-sandbox-phase:)/)?.[0] ?? "";
  const certification = workflow.match(/  certify-sandbox-result:[\s\S]*$/)?.[0] ?? "";

  assert.match(preparation, /CLOUDFLARE_D1_API_TOKEN_RAW: \$\{\{ secrets\.CLOUDFLARE_D1_API_TOKEN \}\}/);
  assert.doesNotMatch(preparation, /CLOUDFLARE_D1_READONLY_API_TOKEN/);
  assert.match(certification, /CLOUDFLARE_D1_READONLY_API_TOKEN_RAW: \$\{\{ secrets\.CLOUDFLARE_D1_READONLY_API_TOKEN \}\}/);
  assert.doesNotMatch(certification, /secrets\.CLOUDFLARE_D1_API_TOKEN \}\}/);
  assert.match(certifier, /CLOUDFLARE_D1_READONLY_API_TOKEN_RAW/);
});

test("automatic provider phase does not query D1 with the Worker deployment token", () => {
  assert.doesNotMatch(provider, /api\.cloudflare\.com\/client\/v4\/accounts\/\$account_id\/d1\/database\/\$DATABASE_ID\/query/);
  assert.match(provider, /PAYPAL_SANDBOX_SETTLEMENT_READONLY_CERTIFICATION=DEFERRED/);
});

test("automatic certification discovers exactly one settlement from read-only D1 results", () => {
  assert.match(certifier, /CLOUDFLARE_D1_READONLY_API_TOKEN_RAW/);
  assert.match(certifier, /SELECT s\.settlement_id/);
  assert.match(certifier, /PAYPAL_SANDBOX_SETTLEMENT_JOIN_COUNT=\$row_count/);
  assert.match(certifier, /settlement_count/);
  assert.doesNotMatch(certifier, /sql:"\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP)\b/i);
});

test("Sandbox replay preflights a completed capture and deploys without payment authority", () => {
  assert.ok(provider.indexOf("observed_order=$(curl") < provider.indexOf("wrangler deploy"));
  const checker = read("scripts/paypal-sandbox-provider-status.sh");
  assert.match(provider,/paypal_require_existing_sandbox_capture/);
  assert.match(checker,/order_completed: \(\.status == "COMPLETED"\)/);
  assert.match(checker,/capture_count: \(\(\$unit\.payments\.captures \| length\) == 1\)/);
  const config = provider.split('if $phase=="replay_verify_only" then {')[1]?.split('} else {} end')[0] ?? "";
  for (const flag of ["PAYPAL_ORDER_CREATION_ENABLED","PAYPAL_AUTOMATIC_CAPTURE_ENABLED",
    "PAYPAL_AUTOMATIC_RECONCILIATION_ENABLED","PAYPAL_SUBSCRIPTIONS_ENABLED","FINANCIAL_EXECUTION_AUTHORIZED"]) {
    assert.ok(config.includes(flag + ':"false"'),flag);
  }
  assert.ok(config.includes('PAYPAL_SANDBOX_REPLAY_RECEIPTS:"true"'));
  assert.match(provider,/elif \[ "\$PHASE" = capture_certify \]; then[^]*?\/v2\/checkout\/orders\/\$paypal_order_id\/capture/);
  const replay = provider.split('elif [ "$PHASE" = replay_verify_only ]; then')[1]?.split('elif [ "$PHASE" = capture_certify ]')[0] ?? "";
  assert.ok(replay.includes('<<<"$observed_order"'));
  assert.doesNotMatch(replay,/curl|\/capture|\/reconcile/);
  assert.match(workflow,/if \[ "\$PHASE" = replay_verify_only \]; then/);
});

test("Sandbox rejects unrelated replays and records unavailable resend without a false pass", () => {
  assert.doesNotMatch(provider, /wrangler tail/);
  assert.match(provider, /webhook_replay_status=REQUEST_ACCEPTED/);
  assert.match(certifier, /FROM paypal_sandbox_replay_receipts WHERE replay_digest=\? AND received_at>=\?/);
  assert.match(workflow, /test "\$GITHUB_SHA" = "\$EXPECTED_SHA"/);
  assert.ok(provider.includes("PAYPAL_SANDBOX_RESEND_HTTP="));
  assert.ok(provider.includes("PAYPAL_SANDBOX_RESEND_EVENT_LOOKUP_HTTP="));
  assert.match(certifier, /PAYPAL_SANDBOX_REPLAY_RECEIPT=PASS/);
  assert.match(certifier, /PAYPAL_SANDBOX_EXACTLY_ONCE_COUNTS=PASS events=1 ledger=1 settlements=1/);
});

test("durable receipt schema is Sandbox-only and stores the most recent duplicate receipt", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    const schema = read("commercial-runtime/sandbox-schema/paypal-replay-receipts.sql");
    const worker = read("commercial-runtime/src/worker.mjs");
    const sql = worker.match(/"(INSERT INTO paypal_sandbox_replay_receipts [^"]+)"/u)?.[1];
    assert.ok(sql);
    db.exec(schema);
    db.exec(schema);
    const write = db.prepare(sql);
    const query = db.prepare("SELECT received_at FROM paypal_sandbox_replay_receipts WHERE replay_digest=? AND received_at>=?");
    const digest = "a".repeat(64);
    const old = "2026-12-05T13:11:00.000Z";
    const barrier = "2026-12-05T13:12:00.000Z";
    const receipt = "2026-12-05T13:13:00.000Z";
    write.run(digest, old);
    assert.equal(query.get(digest, barrier), undefined);
    write.run(digest, receipt);
    write.run(digest, old);
    assert.equal(query.get(digest, barrier)?.received_at, receipt);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM paypal_sandbox_replay_receipts").get().n, 1);
    assert.equal(query.get("b".repeat(64), barrier), undefined);
    assert.throws(() => write.run("raw-id",receipt));
    const provision = read("scripts/paypal-sandbox-d1.sh");
    assert.match(provision,/d1 execute "\$SANDBOX_D1_NAME"[^\n]*sandbox-schema\/paypal-replay-receipts\.sql/);
    assert.doesNotMatch(read(".github/workflows/deploy-commercial-runtime.yml"),/sandbox-schema\/paypal-replay-receipts/);
  } finally { db.close(); }
});

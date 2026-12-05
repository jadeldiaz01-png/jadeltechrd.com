# Private invoice Sandbox Worker composition (not provisioned or run remotely)

The candidate Worker exposes only POST `/internal/sandbox-invoice-draft/execute` when every staging topology condition matches. It is not connected to Pages, a public Worker, commercial D1, or PayPal LIVE. No setup route, credential readout, send, capture, refund, retry, or rail fallback is present. This directory does not deploy anything and contains no secrets or real fixture identifiers.

## Prerequisites for separately approved setup

- Isolated Worker with **no workers.dev or preview URLs**, exact approved private custom host `invoice-sandbox-<slug>.jadeltechrd.com`, externally verified Cloudflare Access service policy for the isolated caller, and no parallel editor. External trusted build verifies exact clean Git checkout and deployment source, sets the Worker version metadata tag to `git:<approved SHA>`, and verifies the active deployment, tag and D1 binding **before** invocation. The self-check is not immutable provenance by itself. Do not use the commercial Worker or a previously approved checkout/capture Sandbox workflow.
- Bind `DB` to a newly approved isolated invoice Sandbox D1 namespace only. The exact name and binding ID are independently verified by the caller, not inferred from the Worker variable. Stage variables: `STAGE_MODE=ISOLATED_PAYPAL_INVOICE_SANDBOX`, `STAGING_D1_NAMESPACE=jadel-catalog-invoice-sandbox-<suffix>`, `STAGE_EXPECTED_HOST`, `EXPECTED_SHA`, and real version metadata binding named `STAGE_VERSION_METADATA`. Missing or mismatched topology closes the route. A Cloudflare Access policy and D1 ID cannot be installed or verified by this fixture.
- Apply the exact [base fixture schema](../../../catalog-payment-reservation/schema.sql) and the additive local-compatible `schema.sql` only in that isolated D1 after separate approval. Provision one synthetic, accepted USD quote and its upfront-only line snapshots, one INVOICE hold, and the immutable singleton `sandbox_stage_case`; no seed mechanism is part of the Worker or trigger. Bind case ID, quote/version/digest, approval and expiry, exact amount, namespace, reviewed SHA, recipient/merchant/Client-ID hashes. Independently compare the deployed binding, committed quote and approval with the already-provisioned record; a rail HMAC does not establish these authorities. Existing checkout holds prevent a separate invoice hold.
- Store `STAGE_APPROVED_CASE_JSON` as a protected, minimal object with exactly `case_id,quote,reservation_id,approval_ref,expires_at,approved_sha`. Case and reservation/approval IDs are lower-case UUIDs. Use RFC3339 UTC milliseconds for `expires_at`. `quote` is the accepted quote projection, not buyer data. Store `PAYPAL_INVOICE_SANDBOX_CLIENT_ID`, `PAYPAL_INVOICE_SANDBOX_CLIENT_SECRET`, `PAYPAL_INVOICE_SANDBOX_RECIPIENT`, `PAYPAL_INVOICE_SANDBOX_MERCHANT` and `SANDBOX_INVOICE_RAIL_HMAC_KEY` through the approved secret store only. The account must be independently confirmed as a Sandbox Business invoicer with generated Personal Sandbox counterparty. Code enforces both official generated account formats and exact fingerprints held by D1. Profile credentials must not be given to the invocation workflow, and no actual customer address may be used.
- External approval must identify this exact SHA, isolated Worker/version/DB, recipient identity (private), fixture case, purpose and expiry. No deployment or request approval is implied by this code.

## Invoke protocol

Raw request bytes must be UTF-8 JSON with only `{"case_id":"<UUID>"}`. Send `X-JTD-Rail-TS` as current Unix seconds (90-second window), `X-JTD-Rail-Nonce` as a fresh UUID, and `X-JTD-Rail-Signature` as lower-case HMAC-SHA256 hex. Decode the configured 64 lower-case hex characters into 32 key bytes (do not sign with the string's UTF-8 characters). The seven newline-separated fields have **no final newline**:

```text
jadel-invoice-sandbox-v1
POST
/internal/sandbox-invoice-draft/execute
<approved SHA>
<timestamp>
<nonce>
<SHA256 of exact request bytes, lower-case hex>
```

The claim uses one first-primary D1 batch and commits before OAuth. The only subsequent calls are pinned Sandbox OAuth, one draft POST with the stable reservation UUID, then a pinned GET after durably binding the returned invoice ID. Failed or ambiguous operations retain the claim, with no resend, alternate path, or release. A readback verifies DRAFT, approved identity, amount, currency and every upfront line, and records only a redacted receipt. No paid state is possible. A separate approved **read-only** recovery path is still needed for ambiguous results after expiration.

Success fields: `result,reviewed_sha,invoice_sha256,quote_sha256,quote_digest,currency,upfront_minor,line_count,sandbox,sent,paid` with `result=SANDBOX_DRAFT_VERIFIED`, sandbox true, sent false and paid false. No raw provider ID, emails, credentials or provider response body. Rejection bodies contain only the result class and sanitized code.

## Local test

From repo root with pinned `wrangler@4.127.1` tooling installed outside the checkout and its `node_modules` in NODE_PATH:

```sh
node --test examples/catalog-payment-preflight/sandbox-runner/staging/worker.test.mjs
```

This starts a local Miniflare worker + isolated binding with synthetic version metadata, seeds SQLite locally, signs requests using a fake key, and redirects all outgoing requests to an in-process PayPal double. No real routes, account, deployment tag, D1 resources, PayPal API responses or provider idempotency are validated. Any future provision/deploy/run steps require separate approval; this test does not stand in for them.

The optional `workers.dev` transport is restricted to an exact dedicated host
and requires the explicit deployed `STAGE_WORKERS_DEV_ARMED=true` binding;
the orchestration runbook additionally requires Sandbox account/subdomain
metadata, previews off, and exact service-token-only Access. The Worker
still requires HMAC, approved SHA, isolated authority, and a one-shot
claim. Do not enable it merely to satisfy local fixture tests. The original
custom-domain path remains available with `workers.dev` disabled.

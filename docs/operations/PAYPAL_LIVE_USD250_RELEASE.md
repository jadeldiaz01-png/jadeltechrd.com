# PayPal LIVE one-time checkout: US$250 release gates

This changes source only. No merge, deploy, credential update, checkout activation, customer order, capture, refund, or reconciliation is authorized by this document.

## Baseline and policy

- GET-only audit run 47518911748 verified Cloudflare Worker version prefix 07d70774 at 100% traffic against `39a7d1ae2458d9c8a3ec6e6f02445c85c42ce2a4`. Order creation, automatic capture/reconciliation and subscriptions were off; capture limit was 0. Secret names were present only.
- Initial release covers one-time USD orders, maximum 25,000 minor units per customer-approved accepted quote. No subscriptions, autonomous spend, manual test payments, refunds, payouts, or order splitting to evade the limit.
- This review supersedes the conflicted source draft #249; its presence and the historical Sandbox result are not release approvals.

## Ordered release checklist

1. Require independent review and green required CI on the exact PR head. Authorize merge and Pages publication explicitly for that SHA. Verify the corrected payment messages in the Spanish and English production routes; checkout remains disabled.
2. Confirm one intended PayPal Business merchant, its LIVE REST app and matching webhook using a controlled, access-logged credential provenance record for both GitHub and the Worker. OAuth plus webhook URL/topic checks verify the GitHub secret set, not the identity of write-only Worker secrets. If provenance is absent, prepare a separately approved synchronization from the same verified PayPal app while every checkout flag stays off. Do not expose secrets, raw merchant identifiers, token values, or customer data.
3. Re-run signed Sandbox E2E against exact release code. Require correct capture and ledger match, and contract tests for replay, signature rejection, amount/currency mismatch, missing or duplicate evidence, USD ceiling, and subscription denial. Verify a known-good fail-closed Worker version and rehearse restoration in staging; record the exact rollback deployment.
4. Require separate approval for the current protected main SHA, active Worker version and initial US$250 policy. Use only the one-time activation workflow. Independently read back every effective active version; require the approved ceiling, subscriptions disabled, zero autonomous capital and no state drift. If any control differs or the checkout/ledger fails, stop intake of payment requests, restore the verified fail-closed configuration and re-audit. Keep pending settlements for review; no automated refunds or repeat captures.
5. Do not self-pay merely to test LIVE. For the first genuine accepted quote, the buyer personally approves payment. Verify the PayPal capture is COMPLETED and collected by the intended merchant, the signature is valid, and D1 has exactly one MATCHED settlement for the same order, quote, amount and currency. Check the capture, webhook and idempotency evidence in private records, record gross/fees/net, and only then greenlight fulfillment and update the public status. Until then, do not label live payment reconciliation certified.

## Sandbox replay verification (December 5)

- Run 47522630425 verified one completed Sandbox capture for US$250. The first certification attempt had a 404 during the resend sequence; the second reached the replay check but lacked the expected Worker log signal. The separate read-only D1 count job did not run. Neither attempt certified exactly-once delivery.
- The replay check now matches a Sandbox-only hash of the verified event and capture together, after the duplicate was reconciled. It captures safe HTTP status codes for the provider response and fails closed on unproven delivery. A resend or telemetry observation alone is not sufficient: the separate D1 job must still report one event, one matched ledger entry and one matched settlement.
- After approval of the new exact SHA, run only `replay_verify_only` against the existing Sandbox order. This phase observes the completed capture and resends only its notification. Do not run `prepare`, `prepare_auto` or `capture_certify` again for this verification.

## Durable receipt follow-up

The later run 47523595379 verified one completed capture and PayPal accepted a resend (HTTP 202), but the real-time stream did not establish delivery. A resend-accepted status must never become a replay PASS on its own.

The new automatic certification provisions an isolated Sandbox-only schema file (not a production migration), enables a Sandbox-only receipt write after verified, matched replay, and removes the live-log dependency. The receipt stores only a correlation hash and UTC timestamp, not provider IDs or payment details. The independent read-only job polls for that same hash observed during this run, then requires exactly one completion event, ledger row and settlement with a matching verified transaction. It uploads attested, hashed evidence only after those checks pass. If delivery is not observed, inspect the specific app and event in PayPal's Sandbox Webhooks Events dashboard before any further attempt. Do not create a second order or recapture the existing one.

Before LIVE: verify merchant/app and credential provenance without exposing secrets, stage and rehearse rollback, confirm the exact deployment version and the US$250 one-time cap, and obtain separately scoped merge and activation approvals. A completed Sandbox run is not evidence of a LIVE payment.

## Production activation rollback baseline

- Bind a separate activation approval to both protected `main` and the full UUID from a fresh, read-only preactivation audit. The baseline must have 100% traffic on one version and all financial controls off. Never reuse an old audit if the active deployment changed.
- The ordinary deployment and activation workflows use the same GitHub concurrency group. An independent Cloudflare dashboard or API write is not locked by GitHub: use a single operator window with no other writes. A second version check immediately before deploy detects drift but is not an atomic Cloudflare lock.
- Rehearse restoring a known-safe version in the isolated Sandbox (no checkout/capture authority on either version) before activating production. Verify Worker health, payment flags and D1 continuity. A code rollback is not a D1 restore; do not delete or rewind payment data. If a production canary fails after activation, the separately approved operator must restore the exact verified version or execute the reviewed fail-closed redeploy. Activation failure is not automatic rollback.

## Prepare the approved-order webhook event before activation

If the verified LIVE app is missing `CHECKOUT.ORDER.APPROVED`, the separately authorized one-event update must run **before activation**, while the active Worker still has the exact audited fail-closed version at 100% traffic. Supply the approved protected-main SHA and full Worker version UUID. The workflow checks the same guard as activation, uses only the dedicated Cloudflare read-only credential for the baseline, and serializes with both deployment workflows. It keeps the existing webhook URL and all other subscriptions, performs no order or capture, and does not deploy. If the event is already present, no PATCH is made. Keep the operator window clear of manual Cloudflare and PayPal changes; the GitHub lock does not cover external consoles.

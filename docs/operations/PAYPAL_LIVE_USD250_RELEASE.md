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

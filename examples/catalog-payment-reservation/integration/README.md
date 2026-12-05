# Integration rehearsal: shared reservation → Sandbox invoice DRAFT (local only)

This directory combines the unchanged SQLite reservation schema and tests from [#270](https://github.com/jadeldiaz01-png/jadeltechrd.com/pull/270) with the gated adapter from [#271](https://github.com/jadeldiaz01-png/jadeltechrd.com/pull/271). The PR contains no production or D1 remote writes. No app, Worker, workflow, secret, real payer, real endpoint, network implementation or provider resource is used. The only provider implementation accepted by this harness is a branded in-memory responder; the Sandbox URL is inspected as data. The token is a fixed non-credential test string. No send, financial transaction, external contact or paid match is possible through this harness.

## How the rehearsal works

1. A synthetic accepted quote comes through the existing pricing/quote contract. Persist its upfront-only lines, immutable version and SHA-256 digest of the authoritative full quote, from the existing adapter's canonical digest function. The subledger is still on the original #270 schema; no duplicate quote/pricing catalog is created.
2. Reserve one instrument against the shared SQLite authority. The database holds `CHECKOUT` or `INVOICE`, never both. The concise fixture for historical CHECKOUT reserves only a seeded invoice-range quote to exercise conflict; it does not create a checkout, let this amount through the LIVE cap, or authorize legacy execution. The same invoice reservation reuses its UUID; a change of approval, quote, amount, currency, or channel is not an implicit promotion.
3. Persist the invoice approval with the hold in the same write transaction. Translate authoritative `INVOICE` to adapter `PAYPAL_INVOICE` in a minimized Sandbox projection. The SQLite-backed claim is a transactional `INSERT ... SELECT` of the reservation ID, matching quote/version/digest, SHA, currency, nonexpired approval, and invoice channel; a unique attempt row must commit **before** a simulated POST. The adapter's stable `PayPal-Request-Id` is the same reservation UUID. Async calls using independent connections prove one attempt is admitted locally; #270's separate tests cover additional SQLite writer races and settlements.
4. Store only a minimal observed draft ID or the ambiguous outcome in an append-only table; never overwrite the hold, release it, or fall back to checkout. The simulation can create a draft then time out before replying; after reopen, the stored claim prevents another POST. If a crash occurs between committed claim and outcome, the claim remains and the same restrictions apply. No automated lookup is attempted without an authoritative ID. A future **separately authorized read-only** recovery route must work even after quote expiry without enabling POST or releasing the reservation. This harness intentionally holds indefinitely in such cases; the current adapter verifies only while eligible.
5. Read back the bound DRAFT through the pinned GET implemented in the adapter; validate fixture recipient, invoice total and each line. A wrong recipient or line amount is blocked even if invoice total matches. This confirms only the simulated draft contract. The inherited economic transaction, allocation and match tables remain empty on this path.

## Reproduce

From the repository root (Node.js 22.13+ for `node:sqlite`; Python 3.12 for the inherited SQLite suite):

```sh
node --test examples/catalog-payment-reservation/integration/harness.test.mjs examples/catalog-payment-preflight/contract.test.mjs examples/catalog-payment-preflight/sandbox/adapter.test.mjs commercial-runtime/test/paypal-all-services.test.mjs
python3 -m unittest discover -s examples/catalog-payment-reservation -p 'test_*.py' -v
```

## Independent D1 emulation evidence

A separate local experiment used the unchanged #270 schema at `b730fcc9aa087d9f627a3811686246bd64383666` in Miniflare 5.20260828.0-alpha / workerd 1.20260828.1 bundled by Wrangler 4.127.1. Worker-style `DB.batch()` demonstrated one winner across checkout/invoice, rejection of wrong terms and a shared transaction ID across quotes, exact allocation, and rollback of a late seal failure without releasing the hold. It did not run this harness, its quote-digest extension or a PayPal adapter inside D1. This is separate local emulation evidence, not an integrated D1 or remote Sandbox result.

## Not established

SQLite `BEGIN IMMEDIATE` in this rehearsal is **not** a D1 API operation and proves no deployment capability. A later, isolated D1 replica requires equivalent single-authority atomicity through prepared statements and `DB.batch()`, primary-consistent reads, proof of rollback on late failure, cross-connection contention tests, and no financial routes outside this authority, as described in #270. Validate the provider's authenticated Sandbox merchant identity, actual invoice formats, allowed recipient and idempotency semantics in a separate approved SHA run. Never launch even a Sandbox request from this fixture, and never count a draft as money received.

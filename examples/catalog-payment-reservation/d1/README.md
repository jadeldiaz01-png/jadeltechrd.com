# Local D1 bridge for the catalog invoice fixture

This example uses the actual D1 Workers binding API through **local Miniflare/Workerd**, not Node's SQLite API, a cloud D1 registry, the commercial Worker, or PayPal. It is stacked on #272 and reuses the quote/instrument schema in [`../schema.sql`](../schema.sql). This directory's extension is not a deployment migration. No setting in it authorizes money, a provider call, a real draft, or remote D1.

## Run locally

From the repository root (Node 24 and Python 3):

```sh
tools_dir=$(mktemp -d)
npm --prefix "$tools_dir" install --ignore-scripts --no-audit --no-fund --no-package-lock wrangler@4.127.1
env -u CLOUDFLARE_API_TOKEN -u CF_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID -u CF_ACCOUNT_ID \
  NODE_PATH="$tools_dir/node_modules" node --test examples/catalog-payment-reservation/d1/bridge.test.cjs
```

The test asserts Wrangler 4.127.1, Miniflare 5.20260828.0-alpha and Workerd 1.20260828.1. Python only splits the two UTF-8 SQL files into complete statements without changing bytes; Miniflare runs the SQL. The Worker dispatch URL is `fixture.invalid` and handled in-process. The exact same fixture binding sees each concurrent request, though the emulator does not prove independent remote D1 connections or regions. The test intentionally never reaches PayPal, real Sandbox, or financial tables.

## Boundary and sequence

Create `makeFixtureD1Bridge({DB,mode:"LOCAL_D1_FIXTURE",approvedSha,now})` with an explicitly isolated binding, a known revision and a deterministic clock. Tests provide synthetic quote IDs from the reserved fixture namespace, canonical UTC dates, and a fixed buyer hash for the reserved synthetic name. The full quote is validated against the existing catalog and recalculated digest (including current eligible upfront lines). Every mutation uses prepared statements in a fresh `DB.withSession("first-primary").batch(...)` group. Inserts are conditional on the authoritative state, not an application-side read plus a blind write. After a conflicting or uncertain acknowledgment, stop and read state; do not retry a write or change channels automatically.

1. `seedAcceptedFixture({quote,project_id})` is for synthetic setup only. `holdQuote({quote,instrument,approval})` creates the durable reservation. `CHECKOUT` is only a historical hold simulation and requires `approval:null`; it cannot create a checkout. `INVOICE` adds an immutable fixture approval in the same D1 batch as the hold. The approval object is `{approval_ref,approved_sha,recipient_sha256,expires_at}`. An operator controls these inputs; the prototype does not authenticate real human approvals.
2. `loadReservation({quote_id,quote_version})` reads the approved invoice projection from a fresh primary-first session; it may return null. `claimSandbox` requires the exact persisted quote identity/version, digest, approved SHA, recipient hash, approval reference and USD minor units. Its one-shot result is `{claimed:true}` only when that insert is acknowledged, otherwise false. A false/unknown result is not permission to send a request; an existing attempt permanently fences repeat or fallback operations.
3. A trusted fixture runner may call `bindKnownInvoice` once with persisted identity, exact synthetic invoice ID, and `proof:"SANDBOX_INVOICE_DRAFT_CREATED"`. This records the known draft ID before any readback. After matching its provider fixture response (identity, DRAFT, total and currency), it calls `finalizeKnownInvoice` with the same identity, the exact bound invoice ID, exact upfront USD minor units, and `proof:"SANDBOX_INVOICE_DRAFT_READBACK"`. Neither proof label authenticates an external caller: the bridge consumes records only from the trusted local runner. A draft never creates a payment or ledger match.
4. If a result is uncertain or no ID is known, leave the hold and claim. Separate human-authorized, read-only reconciliation can inspect the persisted state; no more draft POSTs, no alternative checkout, no delete/reset, and no payment. A rollback of software must not remove persistent authority or re-open the other channel.

Before a real integration: prove trusted approval and provider linkage, migrate/backfill existing checkout rows behind a closed single-authority cutover, verify transaction/constraint behavior across remote D1 replicas and actual isolated Sandbox, preserve payment guards, and require separate exact-SHA approval. [Cloudflare D1 binding API](https://developers.cloudflare.com/d1/worker-api/d1-database/).

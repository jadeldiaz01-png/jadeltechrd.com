# Private invoice rehearsal: offline only

This command opens only an ephemeral, local D1 fixture using Wrangler 4.127.1 `getPlatformProxy`. Both the generated binding and the proxy call explicitly disable remote mode. There is no Cloudflare token, PayPal credential loader, public Worker, Access plan, deploy, DNS or billing action. Default invocation and `--remote` return a HOLD. The only executable case is a fixed fictional quote using the existing isolated D1 bridge, canonical catalog, and Sandbox runner with an in-memory PayPal double. The fake review SHA authorizes no external operation. Neither send nor capture exists. Results are simulated and deliberately never report a real draft or payment.

From the repository root under Node 24 and Python 3, install the exact Wrangler version into a temporary dependency directory, then test:

```sh
deps="$(mktemp -d)"
npm install --ignore-scripts --no-audit --no-fund --prefix "$deps" wrangler@4.127.1
folder=examples/catalog-payment-preflight/private-sandbox-trial
NODE_PATH="$deps/node_modules" node "$folder/trial.mjs" --offline-fixture
NODE_PATH="$deps/node_modules" node --test "$folder/trial.test.mjs"
```

Dependency retrieval uses the public npm registry. For disconnected verification, prepare dependencies first and execute inside a network namespace with loopback enabled and no external interface. Local workerd needs only loopback. Never supply an external Wrangler config or tenant credentials. Neither the real DB nor any PayPal endpoint is used.

## Why remote mode remains unavailable

Cloudflare documents per-binding remote D1 and defaults `getPlatformProxy` remote bindings to enabled: [local development](https://developers.cloudflare.com/workers/local-development/) and [Wrangler API](https://developers.cloudflare.com/workers/wrangler/api/). The pinned Wrangler 4.127.1 implementation starts an authenticated edge-preview session for remote bindings. Its internal preview path calls account Workers edge-preview APIs; it may register a workers.dev subdomain and sends a Worker preview upload with `workers_dev:true,minimal_mode:true`. This is not a read-only metadata or guaranteed no-Worker connection. Nothing invokes that path here. Cloudflare also notes that remote resource operations incur normal service metering.

A separate option to assess is the [Cloudflare D1 HTTP API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/) from a trusted private machine. It targets the account and database UUID directly and needs no custom Worker. `rest-authority.mjs` demonstrates the proposed D1 HTTP contract with an injected mock only. Fixed parameterized SQL matches the case, approval, quote snapshot, exact lines and hashes; each claim, bind, and receipt is a single statement with `RETURNING`. The response must prove one result on the primary before progression. No generic SQL interface, real account identifier, bearer token, configured remote transport, or CLI fallback exists. Tests use actual SQLite and simulated provider endpoints; this does not establish Cloudflare REST semantics.
    
Run the REST contract tests offline with `node --test examples/catalog-payment-preflight/private-sandbox-trial/rest-authority.test.mjs`. Before any remote execution, independently verify exact reviewed SHA/clean checkout, protected approval, isolated account+DB UUID+name, credential scope, unchanged billing/free headroom, idempotent fixture seeding, and real API guarantees for authoritative reads/atomic one-shot persistence, including ambiguous transport failure. If REST lacks the necessary transaction/session guarantee, require a separately reviewed single-statement CAS or stay closed. A real draft additionally needs the verified Sandbox Business app and synthetic Sandbox Personal account, plus explicitly authorized one-shot execution with zero live or settlement mutations. No alternative route is selected automatically.

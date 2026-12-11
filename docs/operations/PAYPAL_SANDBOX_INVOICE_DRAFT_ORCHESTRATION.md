# Protected PayPal Sandbox invoice draft workflow — preparation only

The manual workflow is **not ready to dispatch**. It is a candidate for a future separately approved isolated test. No environment, reviewer, Cloudflare resource, access token, case, secret, invoice, send, capture, ledger entry or deployment is created here. No production resource or real customer address is in scope.

## Independent provisioning and approval (not performed by this workflow)

1. Review the exact candidate, integrated runner, and source diffs independently. After separately authorized promotion, require the exact currently protected `main` SHA. Confirm release provenance and record the unique active Worker version tied to that commit. Do not tag an arbitrary build with the approved SHA.
2. Pre-provision the **separate** GitHub Environment `paypal-invoice-sandbox-isolated`, with exactly the custom branch rule `main` (branch only), authorized required reviewer(s), prevent self-review, and administrator bypass disabled. The workflow checks the Environment is present, reviewers are configured and prohibit self-review, and only the exact `main` branch policy is exposed by the GitHub API. Administrators must separately attest that bypass is disabled, and verify actual enforcement. A dispatcher's own GitHub identity cannot review its own run. Use a previously authorized separate dispatch identity and owner reviewer, or a separately, explicitly approved reviewer; if this is not already authorized, stop. Never select a new person, widen the audience, or bypass the Environment merely to continue.
3. Provision the Worker and D1 **separately** in the approved Sandbox inventory. Use a dedicated Worker and D1 name `jadel-catalog-invoice-sandbox-<slug>`, and isolated custom hostname `invoice-sandbox-<slug>.jadeltechrd.com` with only the dedicated Access service token policy. Do not reuse any checkout Sandbox or production D1 database, domain, Worker, environment, account credentials or receipt rows. No preview or workers.dev URL. Use a dedicated Cloudflare account where practicable; otherwise record exact account and binding isolation, and serialize changes outside GitHub during the approval window. Read-only metadata does not make protection changes atomic. The Worker checks runtime metadata tag `git:<SHA>` and case gate itself.
4. With separate authorization, seed an approved **Sandbox-only** case in D1 through the reviewed staging authority, with immutable exact case/quote/version/SHA, reservation, expiry, matching USD amount and approved Sandbox merchant/buyer/client digests. Record independent proof of the first-primary batch invariants. A test inbox refers only to the reviewed PayPal Sandbox profile; never import a real buyer email, even into a draft. This workflow has no D1 mutation API or credentials. [D1 batch behavior](https://developers.cloudflare.com/d1/worker-api/d1-database/).
5. Only after all preceding evidence and separate exact-SHA/case approval, set within that Environment `INVOICE_SANDBOX_RAIL_ATTESTED=true` and `INVOICE_SANDBOX_INVENTORY_JSON`. The latter specifies these exact keys with verified resource identifiers (never log or commit the actual contents):

| Field | Source |
|---|---|
| `account_id` | Dedicated Cloudflare inventory |
| `d1_id`, `d1_name` | Isolated D1 must not be any existing checkout or production DB |
| `worker`, `worker_version` | Exact Worker and the expected version serving 100% |
| `domain_id`, `hostname` | Exact dedicated Worker custom domain and Access origin |
| `access_app_id`, `access_token_id` | Dedicated service-token-only Access policy, no user share or bypass |

GitHub Environment secrets, all distinct and no fallback. Independently verify these names are scoped only to the isolated Environment and do not resolve at repository/organization scope; GitHub does not expose provenance of an injected secret value to this job:

- `CLOUDFLARE_INVOICE_METADATA_READ_TOKEN`: token scoped to this account for read-only Worker, D1 metadata and Access application/policy/token reads. It is not a deployment, D1-write or PayPal credential.
- `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`: the one pre-approved service token for this origin. Access policy has no other principals.
- `SANDBOX_INVOICE_RAIL_HMAC_KEY`: 64 lowercase hex characters representing 32 bytes; the pinned staging Worker holds the same secret, independently. Never store literal key material in GitHub Variables, workflow input, logs or chat.
- PayPal Sandbox credentials and private configured case live **only** in the separately governed Worker. No PayPal credentials in Actions and no LIVE values in either layer.

## Operator-visible safety guarantees and limits

- Trigger is manual only with `expected_sha`, `case_id`, literal `RUN_ONE_PAYPAL_SANDBOX_DRAFT_NOT_SEND`. Before the job is allowed to reference the Environment, the gate verifies the environment exists, reviewers/no self-review/custom main rule, the current protected branch, clean exact checkout, initial run attempt and reviewed source. The protected job rechecks policy and isolation before sending. Required review and actual configuration proof are not replaced by a GitHub workflow input.
- Cloudflare metadata independently checks isolated database UUID/name and exactly one D1 binding matching it, exact Worker version at 100% with no previews, approved custom domain and one service-token rule with no broader audience. Exact metadata shape is required: unknown/omitted fields or an unverifiable policy are a stop, not a reason to relax the contract. API shape/permissions have been tested only with fixtures; inspect a separately approved read-only preflight of real staging before arming. [D1 metadata API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/get/) · [Worker versions](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/) · [Access application policies](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/subresources/policies/methods/list/) · [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).
- Sends exactly **one** TLS POST to the fixed internally authenticated draft-only path, body only `case_id`, HMAC covering approved SHA, timestamp, nonce, method, path and body hash. It never invokes PayPal directly, changes resources, logs secret material or asserts payment. GitHub reruns are rejected; multiple dispatches of the same case must be jointly prevented by durable one-shot D1 claim at the Worker. A timeout, malformed response, denial or uncertain state after the attempt requires read-only reconciliation of the original case. Do not reschedule, redispatch, change channels or create a different case to evade the hold. Rollback must preserve the existing claim and evidence.
- Receipt consists only of hashes, reviewed SHA, exact USD minor units and line count with `sandbox=true`, `sent=false`, `paid=false`. A successful receipt is not a paid invoice, payment rail readiness certification, nor LIVE authorization.

Offline contract checks (Python 3, PyYAML for test loader only):

```sh
python3 -m unittest discover -s tests -p test_paypal_sandbox_invoice_orchestration.py -v
```

The normal workflow runtime uses only Python's standard library and an immutable-pinned checkout action; it never runs Wrangler or provisions/injects a binding.

### Optional account-isolated workers.dev transport (unarmed by default)

Use only for the synthetic draft rail. The separate Sandbox account has no
active DNS zone; do not move or delegate the production zone, turn on a paid
plan, reuse checkout, or create a public PayPal endpoint. The existing custom
domain inventory remains unchanged. Choosing the alternative is an explicit
operator decision, not automatic fallback. This patch changes no Cloudflare,
GitHub Environment, DNS, D1, Worker, Access, or PayPal state.

- In the protected Environment's inventory, set `transport` exactly to
  `sandbox_workers_dev` and omit `domain_id`. Set `hostname` to exactly
  `<worker>.<sandbox-account-subdomain>.workers.dev`. The Worker name still
  must use the dedicated invoice Sandbox prefix; no wildcard, preview,
  alternate host, path, custom port, or production suffix is accepted.
- Independently record the verified **Sandbox** account using protected
  `INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_ID` and
  `INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_SUFFIX`. Use only read-token
  permissions for that account. GitHub additionally requires
  `INVOICE_SANDBOX_WORKERS_DEV_ARMED=true`; the exact deployed version must
  declare plain-text `STAGE_WORKERS_DEV_ARMED=true`. Neither flag grants
  authorization or replaces exact SHA review, D1 identity, one-shot claim,
  dedicated provider credentials, or existing attestation.
- Read-only preflight requires both the documented account subdomain API to
  return the pinned suffix and the documented script subdomain API to return
  `enabled=true` and `previews_enabled=false`. The possibly reachable
  alternate Worker routes cannot act: the Worker rejects every non-exact
  host before authentication or D1 access. Do not add alternate routes.
- Set up Zero Trust in the Sandbox account before enabling Worker Access.
  Require a hostname-scoped Access app with one exact public destination
  (public destination type does **not** mean unauthenticated access), one
  service-token-only policy, and no bypass, wildcard, path-only rule, second
  destination, or shared token. Verify account-level and overlapping Access
  policy do not permit unauthenticated access before arming, using approved
  metadata/harmless negative access evidence separately from any draft POST.
  An API that omits expected metadata or returns a different form blocks;
  review it independently rather than weakening the comparison.
- Local tests do not prove live API response shape, account ownership,
  deployed Access enforcement, or any PayPal receipt. This route remains
  unarmed until infrastructure evidence and separately authorized invocation
  for the exact reviewed SHA. Never send, pay, capture or promote to LIVE.

Sources: [Account subdomain](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/get/),
[Worker script subdomain](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/methods/get/),
[Access application metadata](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/get/),
and [Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).

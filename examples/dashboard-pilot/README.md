# ADR: first Dashboards & Decision Intelligence pilot

Decision: start with a reproducible offline dashboard and one read-only extract. Do not host real customer data on jadeltechrd.com. This is a synthetic prototype, not a customer deployment or revenue claim.

## Comparison

Scores are design estimates, not benchmark measurements. Scale 1–5; 5 is best. Weights: marginal cost 35%, isolation 25%, ease of operation 20%, live capabilities 20%. Total = weighted sum divided by 5.

| Option | Cost | Isolation | Operation | Live | Total / 100 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Deterministic offline snapshot, private file delivery | 5 | 5 | 5 | 1 | 84 |
| Client's Google Data Studio, viewer credentials | 4 | 3 | 3 | 4 | 71 |
| Private Cloudflare Worker + D1 with authenticated tenant isolation | 4 | 4 | 2 | 5 | 76 |

The prototype needs no new infrastructure, network calls or dependencies. Its incremental cloud cost is US$0, excluding time and the existing computer. A production deployment is not assumed free. Google requires authorization according to credential mode; some community connectors have a separate cost. D1 Free includes 5 million rows read and 100,000 rows written per day per account, but rejects queries over the quota. At one daily refresh of at most 10,000 scanned rows, the estimated read load is 0.2% of the daily account quota, before other workloads, retries or viewer queries. Validate actual rows read and headroom during staging. The operational target for this pilot is daily freshness, not a 24/7 real-time SLA. Data Studio or a private Worker should be reconsidered only if the client needs interactive access or an automatic refresh.

Official references:
- [Cloudflare D1 pricing and quotas](https://developers.cloudflare.com/d1/platform/pricing/)
- [Google Data Studio credential modes](https://docs.cloud.google.com/data-studio/data-credentials)
- [Google Data Studio data sources and connector considerations](https://docs.cloud.google.com/data-studio/about-data-sources)
- [GitHub Pages publishing visibility](https://docs.github.com/en/pages/getting-started-with-github-pages/about-github-pages)

## Reproduce

From the repository root, using Node 22 or newer:

    node --test tests/dashboard-pilot.test.mjs
    node examples/dashboard-pilot/dashboard.mjs > dashboard-demo.html

Open the generated HTML locally. The demo reads only the included synthetic fixture, enforces a closed input schema and one tenant per batch, collapses identical duplicates, denies conflicting duplicates, validates canonical UTC dates and reports stale or incomplete data. It emits no raw records. The static example carries a hash of the input to make the counts reproducible. For this snapshot, the expected totals are **4 contacts, 3 qualified, 2 accepted, 1 won and 25% conversion**; one identical duplicate is excluded. The display clock is deliberately fixed to the example window.

## Gates before first customer deployment

1. Approve the customer data contract, date/timezone mapping, KPI definitions, read-only permissions and retention. Never request secrets in the public form.
2. Stage with an authorized masked extract. Reconcile every KPI to independent totals. Verify that stale or incomplete data is visible and a failed refresh does not replace the last known-good result.
3. Test viewer roles and cross-customer denial in the actual deployment. The batch assertion in this prototype is **not** authentication or authorization for a network service.
4. Prove refresh timing, backup and recovery, alert routing, and the named operator. Measure costs and set an explicit quota budget before enabling production refresh.
5. Record customer acceptance and a separately approved billing route. The existing PayPal LIVE cap remains US$250, no subscriptions. Do not split a Dashboard quote to fit it. No change to the live payment pipeline is part of this prototype.

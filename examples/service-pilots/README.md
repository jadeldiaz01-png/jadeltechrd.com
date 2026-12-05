# Service portfolio: local acceptance evidence

This slice connects the catalog to deterministic smoke contracts, not to new customer runtimes. All examples are fabricated. Passing a local contract emits `PASS_OFFLINE` only, never production approval. Nothing in this directory sends messages, posts media, moves funds, trades, reads a customer source or deploys a worker.

Run from the repository root:

    node --test tests/catalog-service-pilots.test.mjs
    node examples/service-pilots/run.mjs
    bash examples/service-pilots/cineforge-media-smoke.sh

The first two use Node only and run in the existing capability-registry check. The last is optional, fully offline, and needs ffmpeg, ffprobe, jq and sha256sum. It encodes and probes a real synthetic 1080×1920 MP4 at 15 seconds, using H.264 video and AAC audio. It does not verify editorial quality, continuity, hosted providers or platform rights. The output is a short probe and a digest, not a publish action.

## Next acceptance test in each owner system

| Public service | Implemented here | What still needs evidence in the owner system |
| --- | --- | --- |
| Blueprint | One-flow effort assumptions and manual-review budget | Confirm the user's workflow and independently agree the delivery with the customer. |
| Soporte y Tickets | Tenant-safe priority and escalation queue selection | In Support Tickets G1 staging, verify login/JWKS, OPA and PostgreSQL RLS for 2 synthetic tenants plus an unauthenticated viewer. Reconcile dashboard summaries without PII before connecting the public frontend. |
| Sales & Lead Intelligence | Qualification score with CRM and contact policy gates; no automatic outreach | Use an authorized staging CRM with idempotent task creation, consent policy and supervised delivery. |
| Social Trend Intelligence | Velocity from a fresh, authorized sample; reject unknown rights | Compare an official or client-authorized sample to a labeled holdout; measure freshness, false positives and quota. No automatic posting. |
| CineForge | Synthetic MP4 encoding and stream verification, plus metadata/rights contract | Verify owned content, audio levels, visual continuity, real provider connector, account permissions and a separately approved platform delivery test. |
| Meta/Facebook | Match the Page identity and allow a narrow read scope only | Verify the actual app and Page in the owner's environment, allowed scopes, token provenance and data-deletion path before any publishing test. |
| Revenue Opportunity Intelligence | Check reference matching and calculate synthetic fees, net and contribution | Reconcile actual, authorized settlement evidence with separate provider and ledger records. Include all costs; no revenue claims from this demo. |
| Quant Research | Validate chronological research windows and deny live mode | Obtain point-in-time source evidence and independent offline reconciliation. No paper, testnet or live execution is enabled here. |
| AI Governance | Match evidence to revision and require distinct author/reviewer identifiers | Verify real signatures, CI provenance, access/identity, actual restoration and customer acceptance. These fixtures do not authenticate any reviewer. |
| Multi-Agent Orchestration | Static routing by allowlisted task, tenant, budget and handoff limits | Verify capability-scoped connectors, durable replay/restore and a measured SLO in the target runtime; no outbound actions. |

Dashboards is maintained independently in [PR #264](https://github.com/jadeldiaz01-png/jadeltechrd.com/pull/264). The canonical capability registry identifies the owner repositories. Keep pricing, public availability, subscriptions, and the existing live payment policy unchanged; a synthetic test cannot promote any service.

References for execution handoff:
- [Support G1 staging](https://github.com/jadeldiaz01-png/support-tickets/blob/main/docs/SUPPORT_DASHBOARDS_G1_PRODUCTION_READINESS_20261013.md)
- [Social Trend Intelligence design](https://github.com/jadeldiaz01-png/Agente-CineForge/blob/main/docs/social_trend_intelligence.md)
- [CineForge readiness manifest](https://github.com/jadeldiaz01-png/Agente-CineForge/blob/main/config/production-readiness.json)

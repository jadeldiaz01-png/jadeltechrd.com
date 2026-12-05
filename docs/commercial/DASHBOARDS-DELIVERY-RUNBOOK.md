# Dashboards & Decision Intelligence: first customer delivery

Status: proposal template and acceptance checklist. No customer deployment, certification or billing authorization is implied.

## Proposed fixed scope

- One customer-owned source, using read-only access or an approved export.
- One dashboard with up to five agreed KPIs. Each KPI has an owner, formula, source, time zone, exclusions, and refresh target.
- Agree a sample, expected row counts and totals, sensitivity, roles, retention, and permitted use before receiving customer data. Never request credentials through the public form.
- The exact price, date, deliverables, handoff and support are confirmed in a quote. The catalog setup starts at US$650. It is outside the current US$250 PayPal LIVE pilot. Do not create a checkout above the limit, split a quote to evade the cap, or promise automatic subscription billing.

## Implementation and acceptance

| Gate | Evidence required |
| --- | --- |
| Data contract | Approved source and KPI definitions; business timezone and handling of missing, late, and duplicate rows. |
| Access | Read-only source permissions; the customer role can open only its own dashboard. Test unauthenticated and wrong-customer access with synthetic records. |
| Reconciliation | For one fixed reporting period, all KPI values agree with the customer's independently calculated totals or an agreed, documented tolerance. Include at least one null, duplicate and timezone boundary in the test set. |
| Operations | Agree freshness threshold and operator; record a successful refresh, a test of the stale-data warning, and safe recovery from a failed refresh. Show the last successful refresh on the dashboard. |
| Handoff | Customer signs off on the agreed KPIs and roles; deliver owner instructions, refresh schedule, escalation route, and retention/deletion steps. |
| Billing | An authorized, supported payment path is recorded for the accepted quote separately from technical acceptance. The current PayPal cap and subscription flags must not change as part of dashboard implementation. |

Start with synthetic data. Move to a customer source only after the data contract and access gates pass. Keep customer-specific evidence private. Do not advertise a completed deployment before customer acceptance and documented operational evidence.

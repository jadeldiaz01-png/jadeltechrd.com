// Fixture-only adapter to the actual D1 Workers binding. No imports from a runtime
// entry point, no host or account selection, no transport, and no financial effect.
import { evaluateCatalogPayment } from "../../catalog-payment-preflight/contract.mjs";
import { invoiceQuoteDigest } from "../../catalog-payment-preflight/sandbox/adapter.mjs";

const MODE = "LOCAL_D1_FIXTURE";
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const FIXTURE_ID = /^00000000-0000-4000-8000-[0-9]{12}$/;
const FIXTURE_INVOICE = /^INV2-(?:AAAA-BBBB-CCCC|TEST-TEST-TEST)-[A-Z0-9]{4}$/;
const RECURRING = new Set(["monthly", "monthly_pack"]);
const FIXTURE_EMAIL = "sb-fixture1234@personal.example.com";
const is = (re, value) => typeof value === "string" && re.test(value);
const version = (v) => Number.isSafeInteger(v) && v >= 1 && v <= 1_000_000_000;
const minor = (n) => Number.isSafeInteger(n) && n >= 1 && n <= 100_000_000;
const iso = (s) => typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const exact = (x, keys) => x !== null && typeof x === "object" && !Array.isArray(x)
  && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
const HOLD = (code) => ({status:"HOLD", code, paid:false});
const identity = ["reservation_id", "quote_id", "quote_version", "quote_digest", "approved_sha", "recipient_sha256"];
const authSQL = `FROM instrument_reservations r
  JOIN d1_fixture_authority a USING (reservation_id,quote_id,quote_version)
  JOIN d1_fixture_snapshots s USING (quote_id,quote_version,quote_digest)
  WHERE r.instrument='INVOICE' AND r.currency='USD'`;
const identitySQL = " AND r.reservation_id=? AND r.quote_id=? AND r.quote_version=? AND a.quote_digest=? AND a.approved_sha=? AND a.recipient_sha256=?";
const values = (c) => identity.map(k => c[k]);

export async function fixtureRecipientDigest() {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(FIXTURE_EMAIL)))]
    .map(x => x.toString(16).padStart(2,"0")).join("");
}

export async function makeFixtureD1Bridge({DB, mode, approvedSha, now} = {}) {
  if (mode !== MODE || !is(SHA, approvedSha) || typeof now !== "function" ||
      typeof DB?.withSession !== "function") throw new Error("D1_FIXTURE_DISABLED");
  const recipient = await fixtureRecipientDigest();
  const timeout = () => HOLD("D1_RESULT_UNCERTAIN_MANUAL_READBACK_ONLY");
  const primary = () => {
    const session = DB.withSession("first-primary");
    if (typeof session?.prepare !== "function" || typeof session?.batch !== "function")
      throw new Error("PRIMARY_SESSION_REQUIRED");
    return session;
  };
  const current = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000)
      throw new Error("INVALID_FIXTURE_CLOCK");
    return value;
  };
  const isIdentity = (c) => is(UUID,c.reservation_id) && is(FIXTURE_ID,c.quote_id) && version(c.quote_version)
    && is(DIGEST,c.quote_digest) && c.approved_sha === approvedSha && c.recipient_sha256 === recipient;
  const changes = (r) => r?.success === true && Number.isInteger(r.meta?.changes) ? r.meta.changes : -1;
  const one = (r, n) => Array.isArray(r) && r.length === n && r.every(x => changes(x) === 1);
  const persist = async (sql, args) => {
    const s = primary();
    const results = await s.batch([s.prepare(sql).bind(...args)]);
    if (!Array.isArray(results) || results.length !== 1 || ![0,1].includes(changes(results[0])))
      throw new Error("UNKNOWN_D1_BATCH_RESULT");
    return changes(results[0]) === 1;
  };
  const quotePlan = async (quote, at) => {
    if (!is(FIXTURE_ID,quote?.quote_id) || !version(quote.version) ||
       !Array.isArray(quote.lines) || !quote.lines.every(l => is(FIXTURE_ID,l?.line_id))) return null;
    const q = evaluateCatalogPayment({quote,now:at});
    if (q.status !== "INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL" || q.currency !== "USD" || !minor(q.upfront_minor)) return null;
    const digest = await invoiceQuoteDigest(quote,at);
    return is(DIGEST,digest) ? {digest,amount:q.upfront_minor} : null;
  };

  return Object.freeze({
    async seedAcceptedFixture(command) {
      try {
        const c = structuredClone(command);
        if (!exact(c,["quote","project_id"]) || !is(FIXTURE_ID,c.project_id)) return HOLD("INVALID_FIXTURE_QUOTE");
        const q = c.quote, plan = await quotePlan(q,current());
        if (!plan) return HOLD("INVALID_FIXTURE_QUOTE");
        const s = primary();
        const lines = q.lines.filter(l => !RECURRING.has(l.price_component));
        const result = await s.batch([
          s.prepare("INSERT INTO prototype_quotes VALUES (?,?,?,'ACCEPTED',?,'USD')").bind(q.quote_id,q.version,c.project_id,plan.amount),
          ...lines.map(l => s.prepare("INSERT INTO prototype_quote_items VALUES (?,?,?,?,'USD')")
            .bind(l.line_id,q.quote_id,q.version,l.line_amount_minor)),
          s.prepare("INSERT INTO d1_fixture_snapshots VALUES (?,?,?)").bind(q.quote_id,q.version,plan.digest),
        ]);
        return one(result,lines.length+2) ? {status:"FIXTURE_QUOTE_SEEDED",paid:false} : timeout();
      } catch { return timeout(); }
    },

    async holdQuote(command) {
      try {
        const c = structuredClone(command);
        if (!exact(c,["quote","instrument","approval"]) || !["CHECKOUT","INVOICE"].includes(c.instrument))
          return HOLD("INVALID_FIXTURE_INTENT");
        const at = current(), q = c.quote, plan = await quotePlan(q,at), a = c.approval;
        if (!plan || (c.instrument === "CHECKOUT" && a !== null) ||
          (c.instrument === "INVOICE" && (
            !exact(a,["approval_ref","approved_sha","expires_at","recipient_sha256"]) ||
            !is(FIXTURE_ID,a.approval_ref) || a.approved_sha !== approvedSha ||
            a.recipient_sha256 !== recipient || !iso(a.expires_at) || Date.parse(a.expires_at) <= at
          ))) return HOLD("FIXTURE_APPROVAL_OR_QUOTE_INVALID");
        const s = primary();
        const id = crypto.randomUUID();
        const statements = [
          s.prepare(`INSERT INTO instrument_reservations
            (quote_id,quote_version,project_id,reservation_id,instrument,amount_minor,currency)
            SELECT q.quote_id,q.version,q.project_id,?,?,q.amount_minor,q.currency
            FROM prototype_quotes q JOIN d1_fixture_snapshots h
              ON q.quote_id=h.quote_id AND q.version=h.quote_version
            WHERE q.quote_id=? AND q.version=? AND h.quote_digest=? AND q.amount_minor=? AND q.currency='USD'
              AND NOT EXISTS (SELECT 1 FROM instrument_reservations already WHERE already.project_id=q.project_id)`)
            .bind(id,c.instrument,q.quote_id,q.version,plan.digest,plan.amount),
        ];
        if (c.instrument === "INVOICE") statements.push(
          s.prepare(`INSERT INTO d1_fixture_authority
            SELECT reservation_id,quote_id,quote_version,?,?,?,?,?
            FROM instrument_reservations WHERE reservation_id=? AND instrument='INVOICE'
              AND quote_id=? AND quote_version=? AND amount_minor=? AND currency='USD'`)
            .bind(plan.digest,approvedSha,recipient,a.approval_ref,a.expires_at,id,q.quote_id,q.version,plan.amount),
        );
        const results = await s.batch(statements);
        if (one(results,statements.length)) return {status:"FIXTURE_INSTRUMENT_HELD",reservation_id:id,paid:false};
        if (Array.isArray(results) && results.length === statements.length && results.every(r => changes(r) === 0))
          return HOLD("EXISTING_HOLD_OR_SNAPSHOT_MISMATCH");
        return timeout();
      } catch { return timeout(); }
    },

    async loadReservation(command) {
      try {
        const c = structuredClone(command);
        if (!exact(c,["quote_id","quote_version"]) || !is(FIXTURE_ID,c.quote_id) || !version(c.quote_version)) return null;
        const s = primary();
        const row = await s.prepare(`SELECT r.reservation_id,r.quote_id,r.quote_version,r.amount_minor,r.currency,
          s.quote_digest,a.approved_sha,a.approval_ref,a.expires_at,a.recipient_sha256 ${authSQL}
          AND r.quote_id=? AND r.quote_version=? AND a.approved_sha=? AND a.recipient_sha256=?`)
          .bind(c.quote_id,c.quote_version,approvedSha,recipient).first();
        if (!row) return null;
        return {reservation_id:row.reservation_id,quote_id:row.quote_id,quote_version:row.quote_version,
          instrument:"PAYPAL_INVOICE",environment:"sandbox",state:"RESERVED",currency:row.currency,
          upfront_minor:row.amount_minor,approved_sha:row.approved_sha,approval_ref:row.approval_ref,
          expires_at:row.expires_at,quote_digest:row.quote_digest,recipient_sha256:row.recipient_sha256};
      } catch { return null; }
    },

    async claimSandbox(command) {
      try {
        const c = structuredClone(command);
        if (!exact(c,[...identity,"approval_ref","upfront_minor","currency","operation"]) || !isIdentity(c) ||
            !is(FIXTURE_ID,c.approval_ref) || !minor(c.upfront_minor) || c.currency !== "USD" ||
            c.operation !== "SANDBOX_INVOICE_DRAFT_CREATE") return {claimed:false};
        const stamp = new Date(current()).toISOString();
        const recorded = await persist(`INSERT INTO d1_fixture_attempts
          SELECT r.reservation_id,a.quote_digest,a.approved_sha,a.recipient_sha256,? ${authSQL}${identitySQL}
          AND a.approval_ref=? AND r.amount_minor=? AND a.expires_at>?
          AND NOT EXISTS(SELECT 1 FROM d1_fixture_attempts x WHERE x.reservation_id=r.reservation_id)`,
          [stamp,...values(c),c.approval_ref,c.upfront_minor,stamp]);
        return {claimed:recorded};
      } catch { return {claimed:false}; }
    },

    async bindKnownInvoice(command) {
      try {
        const c = structuredClone(command);
        if (!exact(c,[...identity,"invoice_id","proof"]) || !isIdentity(c) || !is(FIXTURE_INVOICE,c.invoice_id) ||
            c.proof !== "SANDBOX_INVOICE_DRAFT_CREATED") return {bound:false};
        const stored = await persist(`INSERT INTO d1_fixture_invoice_links
          SELECT r.reservation_id,? ${authSQL}${identitySQL}
          AND EXISTS(SELECT 1 FROM d1_fixture_attempts x WHERE x.reservation_id=r.reservation_id)
          AND NOT EXISTS(SELECT 1 FROM d1_fixture_invoice_links i WHERE i.reservation_id=r.reservation_id OR i.invoice_id=?)`,
          [c.invoice_id,...values(c),c.invoice_id]);
        return {bound:stored};
      } catch { return {bound:false}; }
    },

    async finalizeKnownInvoice(command) {
      try {
        const c = structuredClone(command);
        if (!exact(c,[...identity,"invoice_id","upfront_minor","currency","proof"]) || !isIdentity(c) ||
            !is(FIXTURE_INVOICE,c.invoice_id) || !minor(c.upfront_minor) || c.currency !== "USD" ||
            c.proof !== "SANDBOX_INVOICE_DRAFT_READBACK") return {finalized:false};
        const recorded = await persist(`INSERT INTO d1_fixture_readbacks
          SELECT r.reservation_id,?,r.amount_minor,r.currency ${authSQL}${identitySQL}
          AND r.amount_minor=?
          AND EXISTS(SELECT 1 FROM d1_fixture_invoice_links i WHERE i.reservation_id=r.reservation_id AND i.invoice_id=?)
          AND NOT EXISTS(SELECT 1 FROM d1_fixture_readbacks h WHERE h.reservation_id=r.reservation_id)`,
          [c.invoice_id,...values(c),c.upfront_minor,c.invoice_id]);
        return {finalized:recorded};
      } catch { return {finalized:false}; }
    },
  });
}

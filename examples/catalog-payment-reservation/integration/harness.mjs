import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { evaluateCatalogPayment } from "../../catalog-payment-preflight/contract.mjs";
import { createSandboxInvoiceAdapter, invoiceQuoteDigest } from "../../catalog-payment-preflight/sandbox/adapter.mjs";

const BASE = "https://api-m.sandbox.paypal.com/v2/invoicing/invoices";
const ID = "INV2-AAAA-BBBB-CCCC-DDDD";
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RECURRING = new Set(["monthly","monthly_pack"]);
const providers = new WeakMap();
const baseSchema = readFileSync(new URL("../schema.sql",import.meta.url),"utf-8");
const extension = readFileSync(new URL("./integration.sql",import.meta.url),"utf-8");
const hold = (code) => ({status:"HOLD",code,scope:"LOCAL_SYNTHETIC",paid:false});
const valid = (re,v) => typeof v === "string" && re.test(v);

export function makeLocalProvider(mode="normal") {
  if (!["normal","timeout","wrong-recipient","wrong-amount"].includes(mode)) throw new Error("INVALID_FIXTURE_MODE");
  const observed={posts:0,gets:0,draft:null,request_ids:[]};
  const provider=Object.freeze({
    counts:()=>({posts:observed.posts,gets:observed.gets,drafts:Number(observed.draft!==null),request_ids:[...observed.request_ids]})
  });
  providers.set(provider,async (url,init)=>{
    if (init.redirect!=="error") throw new Error("FIXTURE_UNEXPECTED_REDIRECT_POLICY");
    if (url===BASE && init.method==="POST") {
      observed.posts++;
      observed.request_ids.push(init.headers["PayPal-Request-Id"]);
      const body=JSON.parse(init.body);
      if (observed.draft!==null) throw new Error("FIXTURE_DUPLICATE_DRAFT");
      const toCents=(text)=>{
        const [usd,cents]=text.split(".");
        return Number(usd)*100+Number(cents);
      };
      const total=body.items.reduce((n,l)=>n+toCents(l.unit_amount.value)*Number(l.quantity),0);
      observed.draft={...body,id:ID,status:"DRAFT",amount:{currency_code:"USD",value:String(Math.trunc(total/100))+"."+String(total%100).padStart(2,"0")}};
      // Model a provider that accepted the draft before the connection timed out.
      if (mode==="timeout") throw new DOMException("synthetic provider timeout","TimeoutError");
      return Response.json({href:BASE+"/"+ID},{status:201});
    }
    if (url===BASE+"/"+ID && init.method==="GET" && observed.draft) {
      observed.gets++;
      const result=structuredClone(observed.draft);
      if (mode==="wrong-recipient") result.primary_recipients[0].billing_info.email_address="mismatch@example.invalid";
      if (mode==="wrong-amount") result.items[0].unit_amount.value="1.00";
      return Response.json(result);
    }
    throw new Error("FIXTURE_UNEXPECTED_HTTP_VERB_OR_PATH");
  });
  return provider;
}

function tx(db,work) {
  db.exec("BEGIN IMMEDIATE");
  try {const r=work();db.exec("COMMIT");return r;}
  catch (e) {db.exec("ROLLBACK");throw e;}
}

const authoritySql=`SELECT r.reservation_id,r.quote_id,r.quote_version,r.instrument,r.amount_minor,r.currency,
  a.approval_ref,a.approved_sha,a.expires_at,s.quote_digest
  FROM instrument_reservations r JOIN invoice_fixture_approvals a USING (reservation_id)
  JOIN invoice_fixture_quote_snapshots s USING (quote_id,quote_version)
  WHERE r.quote_id=? AND r.quote_version=? AND r.instrument='INVOICE'`;

function reservationProjection(row) {
  // Translate the persistence vocabulary into the exact, narrow adapter vocabulary.
  return {reservation_id:row.reservation_id,quote_id:row.quote_id,quote_version:row.quote_version,
    instrument:"PAYPAL_INVOICE",environment:"sandbox",state:"RESERVED",currency:row.currency,
    upfront_minor:row.amount_minor,approved_sha:row.approved_sha,approval_ref:row.approval_ref,
    expires_at:row.expires_at,quote_digest:row.quote_digest};
}

function claim(db,request,approvedSha,now) {
  if (request.operation!=="SANDBOX_INVOICE_DRAFT_CREATE" || request.approved_sha!==approvedSha) return false;
  return tx(db,()=>db.prepare(`INSERT INTO invoice_fixture_attempts(reservation_id,quote_digest,approved_sha)
    SELECT r.reservation_id,s.quote_digest,a.approved_sha
    FROM instrument_reservations r JOIN invoice_fixture_approvals a USING (reservation_id)
    JOIN invoice_fixture_quote_snapshots s USING (quote_id,quote_version)
    WHERE r.reservation_id=? AND r.quote_id=? AND r.quote_version=? AND r.instrument='INVOICE'
      AND r.currency='USD' AND s.quote_digest=? AND a.approved_sha=? AND a.expires_at>?
    ON CONFLICT(reservation_id) DO NOTHING`).run(request.reservation_id,request.quote_id,request.quote_version,
      request.quote_digest,approvedSha,new Date(now).toISOString()).changes===1);
}

// The only network-like implementation this harness accepts was created by makeLocalProvider.
export function openFixtureHarness({filename, initialize=false, provider, approvedSha, now}) {
  const fetchImpl=providers.get(provider);
  if (typeof fetchImpl!=="function" || !valid(SHA,approvedSha) || typeof now!=="function") throw new Error("INVALID_FIXTURE_SETUP");
  const db=new DatabaseSync(filename);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=3000;");
    if (db.prepare("PRAGMA foreign_keys").get().foreign_keys!==1 ||
        db.prepare("PRAGMA recursive_triggers").get().recursive_triggers!==1) throw new Error("FIXTURE_SQLITE_GUARDS_INACTIVE");
    if (initialize) {db.exec(baseSchema);db.exec(extension);}
  } catch (error) {db.close();throw error;}

  const adapter=createSandboxInvoiceAdapter({enabled:true,approvedSha,now,fetchImpl,
    getSandboxAccessToken:()=>"fixture-token-not-a-credential",
    claimDraftAttempt:(r)=>claim(db,r,approvedSha,now())});
  const held=(quote)=>db.prepare("SELECT * FROM instrument_reservations WHERE quote_id=? AND quote_version=?").get(quote.quote_id,quote.version);
  const auth=(quote)=>db.prepare(authoritySql).get(quote.quote_id,quote.version);
  async function plan(quote) {
    const q=evaluateCatalogPayment({quote,now:now()});
    if (q.status!=="INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL") return null;
    const digest=await invoiceQuoteDigest(quote,now());
    return digest ? {amount:q.upfront_minor,digest} : null;
  }
  function installHold(quote,projectId,amount,instrument) {
    const reservation_id=randomUUID();
    db.prepare(`INSERT INTO instrument_reservations
      (quote_id,quote_version,project_id,reservation_id,instrument,amount_minor,currency)
      VALUES (?,?,?,?,?,?,'USD')`).run(quote.quote_id,quote.version,projectId,reservation_id,instrument,amount);
    return reservation_id;
  }
  function snapshot(quote) {
    return db.prepare(`SELECT q.project_id,q.amount_minor,q.currency,s.quote_digest
      FROM prototype_quotes q JOIN invoice_fixture_quote_snapshots s
        ON q.quote_id=s.quote_id AND q.version=s.quote_version
      WHERE q.quote_id=? AND q.version=?`).get(quote.quote_id,quote.version);
  }
  function completeSnapshotMatch(row,p) {
    return row && row.quote_digest===p.digest && row.amount_minor===p.amount && row.currency==="USD";
  }

  return Object.freeze({
    close:()=>db.close(),
    counts:()=>({...db.prepare(`SELECT
      (SELECT count(*) FROM instrument_reservations) AS reservations,
      (SELECT count(*) FROM invoice_fixture_attempts) AS attempts,
      (SELECT count(*) FROM invoice_fixture_outcomes) AS outcomes,
      (SELECT count(*) FROM invoice_fixture_outcomes WHERE state='AMBIGUOUS') AS ambiguous,
      (SELECT count(*) FROM observed_transactions) AS transactions,
      (SELECT count(*) FROM payment_matches) AS paid_matches`).get()}),
    async seedAcceptedFixture({quote:input,project_id}) {
      const quote=structuredClone(input);
      const p=await plan(quote);
      if (!p || !valid(UUID,project_id)) return hold("FIXTURE_QUOTE_INVALID");
      return tx(db,()=>{
        db.prepare("INSERT INTO prototype_quotes VALUES (?,?,?,'ACCEPTED',?,'USD')").run(quote.quote_id,quote.version,project_id,p.amount);
        const insert=db.prepare("INSERT INTO prototype_quote_items VALUES (?,?,?,?,'USD')");
        for(const line of quote.lines) if(!RECURRING.has(line.price_component))
          insert.run(line.line_id,quote.quote_id,quote.version,line.line_amount_minor);
        db.prepare("INSERT INTO invoice_fixture_quote_snapshots VALUES (?,?,?)").run(quote.quote_id,quote.version,p.digest);
        return {status:"FIXTURE_QUOTE_SEEDED"};
      });
    },
    async seedHistoricalCheckoutHold({quote:input}) {
      const quote=structuredClone(input), p=await plan(quote);
      if (!p) return hold("FIXTURE_QUOTE_INVALID");
      return tx(db,()=>{
        if (held(quote)) return hold("INSTRUMENT_ALREADY_RESERVED");
        const row=snapshot(quote);
        if (!completeSnapshotMatch(row,p)) return hold("FIXTURE_QUOTE_MISMATCH");
        // Historical test fixture only; never creates a payable checkout or extends the $250 pilot.
        installHold(quote,row.project_id,p.amount,"CHECKOUT");
        return {status:"HISTORICAL_CHECKOUT_FIXTURE_HELD"};
      });
    },
    async reserveInvoice({quote:input,approval_ref,expires_at,sha}) {
      const quote=structuredClone(input), p=await plan(quote);
      if (!p || sha!==approvedSha || !valid(UUID,approval_ref) || typeof expires_at!=="string" ||
          !Number.isFinite(Date.parse(expires_at)) || new Date(expires_at).toISOString()!==expires_at || Date.parse(expires_at)<=now())
        return hold("FIXTURE_APPROVAL_OR_QUOTE_INVALID");
      try {
        return tx(db,()=>{
          const row=snapshot(quote);
          if (!completeSnapshotMatch(row,p)) return hold("FIXTURE_QUOTE_MISMATCH");
          const prior=held(quote);
          if (prior) {
            const a=auth(quote);
            if (prior.instrument!=="INVOICE" || !a || a.approval_ref!==approval_ref || a.approved_sha!==sha ||
                a.expires_at!==expires_at || a.quote_digest!==p.digest) return hold("INSTRUMENT_ALREADY_RESERVED");
            return {status:"FIXTURE_RESERVATION_REUSED",reservation_id:prior.reservation_id};
          }
          const id=installHold(quote,row.project_id,p.amount,"INVOICE");
          db.prepare("INSERT INTO invoice_fixture_approvals VALUES (?,?,?,?)").run(id,approval_ref,sha,expires_at);
          return {status:"FIXTURE_INVOICE_RESERVED",reservation_id:id};
        });
      } catch {return hold("FIXTURE_RESERVATION_CONFLICT");}
    },
    async issueDraft({quote:input}) {
      const quote=structuredClone(input), p=await plan(quote);
      if (!p) return hold("FIXTURE_QUOTE_INVALID");
      const row=auth(quote);
      if (!row || row.quote_digest!==p.digest) return hold("NO_MATCHED_INVOICE_RESERVATION");
      const result=await adapter.createDraft({quote,reservation:reservationProjection(row)});
      if (result.status==="HOLD") return result;
      try {
        tx(db,()=>db.prepare("INSERT INTO invoice_fixture_outcomes VALUES (?,?,?)").run(row.reservation_id,
          result.status==="DRAFT_CREATED_REQUIRES_READBACK"?"DRAFT_OBSERVED":"AMBIGUOUS",
          result.invoice_id??null));
      } catch {return hold("ATTEMPT_RETAINED_READ_ONLY_RECONCILIATION_REQUIRED");}
      return result;
    },
    async verifyDraft({quote:input}) {
      const quote=structuredClone(input), p=await plan(quote);
      if (!p) return hold("FIXTURE_QUOTE_INVALID");
      const row=auth(quote);
      if (!row || row.quote_digest!==p.digest) return hold("NO_MATCHED_INVOICE_RESERVATION");
      const observed=db.prepare("SELECT sandbox_invoice_id FROM invoice_fixture_outcomes WHERE reservation_id=? AND state='DRAFT_OBSERVED'").get(row.reservation_id);
      if (!observed) return hold("ATTEMPT_RETAINED_NO_DRAFT_ID");
      return adapter.readDraft({quote,reservation:reservationProjection(row),invoice_id:observed.sandbox_invoice_id});
    }
  });
}

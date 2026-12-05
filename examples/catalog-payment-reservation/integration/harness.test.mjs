import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openFixtureHarness,makeLocalProvider } from "./harness.mjs";
import { buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION } from "../../../commercial-runtime/src/service-pricing.mjs";

const SHA="a".repeat(40), CLOCK=Date.parse("2026-12-01T10:00:00Z");
const uuid=(i)=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
function syntheticQuote({ids=["support","social"],expires_at=null,n=1}={}) {
  const lines=buildCatalogQuoteItems(ids).map((l,i)=>({
    line_id:uuid(100+n*20+i),service_id:l.service_id,price_component:l.price_component,catalog_version:SERVICE_PRICING_CATALOG_VERSION,
    quantity:l.quantity,unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor
  }));
  return {quote_id:uuid(n),version:1,status:"ACCEPTED",policy_status:"ALLOWED",accepted_at:"2026-11-30T10:00:00Z",expires_at,
    currency:"USD",lines,total_amount_minor:lines.reduce((a,l)=>a+l.line_amount_minor,0)};
}
function fixture(t,{mode="normal",quote=syntheticQuote()}={}) {
  const dir=mkdtempSync(join(tmpdir(),"catalog-payments-local-"));
  const filename=join(dir,"fixture.sqlite"), provider=makeLocalProvider(mode), open=new Set();
  let localClock=CLOCK;
  const connect=(initialize=false)=>{
    const connection=openFixtureHarness({filename,initialize,provider,approvedSha:SHA,now:()=>localClock});
    open.add(connection);return connection;
  };
  const close=(db)=>{db.close();open.delete(db);};
  t.after(()=>{for(const db of open)close(db);rmSync(dir,{recursive:true,force:true});});
  return {db:connect(true),connect,provider,close,quote,
    advance:(clock)=>{localClock=clock;},
    approval:{quote,approval_ref:uuid(3),expires_at:"2026-12-02T10:00:00.000Z",sha:SHA}};
}
const seed=async (f)=>assert.equal((await f.db.seedAcceptedFixture({quote:f.quote,project_id:uuid(2)})).status,"FIXTURE_QUOTE_SEEDED");

test("historical checkout holds the shared instrument reservation and prevents invoice or provider touches",async t=>{
  const f=fixture(t);await seed(f);
  assert.equal((await f.db.seedHistoricalCheckoutHold({quote:f.quote})).status,"HISTORICAL_CHECKOUT_FIXTURE_HELD");
  assert.equal((await f.db.reserveInvoice(f.approval)).code,"INSTRUMENT_ALREADY_RESERVED");
  assert.equal((await f.db.issueDraft({quote:f.quote})).code,"NO_MATCHED_INVOICE_RESERVATION");
  assert.equal((await f.db.verifyDraft({quote:f.quote})).code,"NO_MATCHED_INVOICE_RESERVATION");
  assert.deepEqual(f.provider.counts(),{posts:0,gets:0,drafts:0,request_ids:[]});
  assert.deepEqual(f.db.counts(),{reservations:1,attempts:0,outcomes:0,ambiguous:0,transactions:0,paid_matches:0});
});

test("invoice reservation replays consistently; two authorities contend across connections and only one invokes draft POST",async t=>{
  const f=fixture(t);await seed(f);
  const concurrent=f.connect();
  const reserved=await f.db.reserveInvoice(f.approval);
  assert.equal(reserved.status,"FIXTURE_INVOICE_RESERVED");
  assert.deepEqual(await concurrent.reserveInvoice(f.approval),{status:"FIXTURE_RESERVATION_REUSED",reservation_id:reserved.reservation_id});
  const pair=await Promise.all([f.db.issueDraft({quote:f.quote}),concurrent.issueDraft({quote:f.quote})]);
  assert.equal(pair.filter(x=>x.status==="DRAFT_CREATED_REQUIRES_READBACK").length,1);
  assert.equal(pair.filter(x=>x.code==="DRAFT_ATTEMPT_NOT_CLAIMED").length,1);
  assert.equal((await f.db.issueDraft({quote:f.quote})).code,"DRAFT_ATTEMPT_NOT_CLAIMED");
  const result=await concurrent.verifyDraft({quote:f.quote});
  assert.equal(result.status,"SANDBOX_DRAFT_VERIFIED");
  assert.equal(result.upfront_minor,165000);assert.equal(result.line_count,2);assert.equal(result.paid,false);
  assert.deepEqual(f.provider.counts(),{posts:1,gets:1,drafts:1,request_ids:[reserved.reservation_id]});
  assert.deepEqual(f.db.counts(),{reservations:1,attempts:1,outcomes:1,ambiguous:0,transactions:0,paid_matches:0});
});

test("timeout after provider accepted draft keeps hold across reopening and prohibits retries and fallback",async t=>{
  const f=fixture(t,{mode:"timeout"});await seed(f);
  const reserved=await f.db.reserveInvoice(f.approval);
  const uncertain=await f.db.issueDraft({quote:f.quote});
  assert.equal(uncertain.status,"DRAFT_CREATE_UNCERTAIN_NEEDS_RECONCILIATION");
  f.close(f.db);
  const reopened=f.connect();
  assert.equal((await reopened.issueDraft({quote:f.quote})).code,"DRAFT_ATTEMPT_NOT_CLAIMED");
  assert.equal((await reopened.seedHistoricalCheckoutHold({quote:f.quote})).code,"INSTRUMENT_ALREADY_RESERVED");
  assert.equal((await reopened.verifyDraft({quote:f.quote})).code,"ATTEMPT_RETAINED_NO_DRAFT_ID");
  assert.deepEqual(f.provider.counts(),{posts:1,gets:0,drafts:1,request_ids:[reserved.reservation_id]});
  assert.deepEqual(reopened.counts(),{reservations:1,attempts:1,outcomes:1,ambiguous:1,transactions:0,paid_matches:0});
});

for (const mode of ["wrong-recipient","wrong-amount"]) test("readback rejects "+mode+" despite unchanged total",async t=>{
  const f=fixture(t,{mode});await seed(f);
  await f.db.reserveInvoice(f.approval);
  assert.equal((await f.db.issueDraft({quote:f.quote})).status,"DRAFT_CREATED_REQUIRES_READBACK");
  assert.equal((await f.db.verifyDraft({quote:f.quote})).code,"DRAFT_READBACK_NOT_MATCHED");
  assert.equal(f.db.counts().paid_matches,0);
  assert.equal(f.db.counts().attempts,1);
});

test("forged quote line, altered approval, wrong SHA, and unbranded provider fail without billing",async t=>{
  const f=fixture(t);await seed(f);
  assert.equal((await f.db.reserveInvoice({...f.approval,sha:"b".repeat(40)})).code,"FIXTURE_APPROVAL_OR_QUOTE_INVALID");
  const changed=structuredClone(f.quote);
  [changed.lines[0].line_id,changed.lines[1].line_id]=[changed.lines[1].line_id,changed.lines[0].line_id];
  assert.equal((await f.db.reserveInvoice({...f.approval,quote:changed})).code,"FIXTURE_QUOTE_MISMATCH");
  await f.db.reserveInvoice(f.approval);
  assert.equal((await f.db.reserveInvoice({...f.approval,approval_ref:uuid(4)})).code,"INSTRUMENT_ALREADY_RESERVED");
  assert.equal((await f.db.issueDraft({quote:changed})).code,"NO_MATCHED_INVOICE_RESERVATION");
  assert.throws(()=>openFixtureHarness({provider:{fetch:globalThis.fetch},approvedSha:SHA,now:()=>CLOCK}),/INVALID_FIXTURE_SETUP/);
  assert.equal(f.provider.counts().posts,0);
});

test("expiry keeps a prior hold and prioritizes separate read-only recovery over creating another draft",async t=>{
  const f=fixture(t,{quote:syntheticQuote({expires_at:"2026-12-01T11:00:00Z"})});await seed(f);
  await f.db.reserveInvoice(f.approval);
  assert.equal((await f.db.issueDraft({quote:f.quote})).status,"DRAFT_CREATED_REQUIRES_READBACK");
  f.advance(Date.parse("2026-12-01T12:00:00Z"));
  assert.equal((await f.db.issueDraft({quote:f.quote})).code,"FIXTURE_QUOTE_INVALID");
  assert.equal((await f.db.verifyDraft({quote:f.quote})).code,"FIXTURE_QUOTE_INVALID");
  assert.equal(f.db.counts().reservations,1);
  assert.equal(f.db.counts().attempts,1);
  assert.equal(f.provider.counts().posts,1);
  assert.equal(f.provider.counts().gets,0);
});

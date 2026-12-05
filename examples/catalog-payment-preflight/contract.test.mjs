import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCatalogPayment as evaluate } from "./contract.mjs";
import { buildCatalogQuoteItems, SERVICE_PRICING_CATALOG, SERVICE_PRICING_CATALOG_VERSION } from "../../commercial-runtime/src/service-pricing.mjs";

const clock = Date.parse("2026-12-01T12:00:00Z");
const uuid = (i) => "00000000-0000-4000-8000-" + String(i).padStart(12,"0");
const line = (d,i) => ({
  line_id:uuid(i+100),service_id:d.service_id,price_component:d.price_component,
  catalog_version:SERVICE_PRICING_CATALOG_VERSION,quantity:d.quantity,unit_amount_minor:d.unit_amount_minor,
  line_amount_minor:d.quantity*d.unit_amount_minor
});
function quote(ids, map=(l)=>l) {
  const lines=map(buildCatalogQuoteItems(ids).map(line));
  return {quote_id:uuid(1),version:1,status:"ACCEPTED",policy_status:"ALLOWED",accepted_at:"2026-11-30T12:00:00Z",
    expires_at:null,currency:"USD",total_amount_minor:lines.reduce((n,l)=>n+l.line_amount_minor,0),lines};
}
function evidence(q) {
  const lines=q.lines.filter((l)=>!["monthly","monthly_pack"].includes(l.price_component)).map((l)=>({
    line_ref:l.line_id,quantity:l.quantity,currency:"USD",unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.line_amount_minor
  }));
  const expected=lines.reduce((n,l)=>n+l.line_amount_minor,0);
  const id="INV2-SYNTHETIC-01", tx="TX-SYNTHETIC-01", merchant="MERCHANT-FIXTURE-01";
  return {binding:{provider:"paypal-invoicing-v2",invoice_id:id,quote_id:q.quote_id,quote_version:q.version,merchant_ref:merchant},
    invoice:{id,reference:q.quote_id,state:"PAID",currency:"USD",amount_minor:expected,payment_ids:[tx],outstanding_minor:0,refund_minor:0,lines},
    payment:{provider:"paypal-invoicing-v2",id:tx,invoice_id:id,merchant_ref:merchant,type:"PAYPAL",state:"COMPLETED",currency:"USD",gross_minor:expected},
    event:{id:"WH-SYNTHETIC-01",type:"INVOICING.INVOICE.PAID",verification:"VERIFIED",invoice_id:id}};
}
const run=(q,e,settled=[])=>evaluate({quote:q,now:clock,evidence:e,settled});
const hold=(q,e,settled)=>assert.equal(run(q,e,settled).status,"HOLD");

const ids=Object.keys(SERVICE_PRICING_CATALOG);
assert.equal(ids.length,11);
for (const id of ids) test(id+" accepted one-time quote follows the correct billing route",()=>{
  const q=quote([id]); const r=run(q);
  const recurring=q.lines.filter((l)=>["monthly","monthly_pack"].includes(l.price_component)).reduce((n,l)=>n+l.line_amount_minor,0);
  assert.equal(r.upfront_minor,q.total_amount_minor-recurring);
  assert.equal(r.excluded_recurring_minor,recurring);
  assert.equal(r.status,["architecture","cineforge"].includes(id)?"PILOT_CHECKOUT_CANDIDATE":"INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL");
  assert.equal(r.authorized,false);
  assert.equal(r.write_ledger,false);
});
test("US$250.00 inclusive; US$250.01 or combined upfront above cap goes to one invoice candidate",()=>{
  assert.equal(run(quote(["architecture"])).status,"PILOT_CHECKOUT_CANDIDATE");
  const above=quote(["architecture"],([l])=>[{...l,unit_amount_minor:25001,line_amount_minor:25001}]);
  assert.equal(run(above).status,"INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL");
  const combined=run(quote(["architecture","cineforge"]));
  assert.equal(combined.status,"INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL");
  assert.equal(combined.upfront_minor,43000);
});
test("approval, USD, line arithmetic, labels, clock and quoted amounts fail closed",()=>{
  const q=quote(["support"]);
  for(const mutate of [
    (x)=>x.status="ISSUED",(x)=>x.policy_status="DENIED",(x)=>x.currency="DOP",(x)=>x.total_amount_minor=1,
    (x)=>x.expires_at="2026-11-30T01:00:00Z",(x)=>x.accepted_at="2026-12-02T01:00:00Z",
    (x)=>x.buyer_email="fixture@example.invalid",(x)=>x.lines[0].service_id="constructor",
    (x)=>x.lines[0].price_component="constructor",(x)=>x.lines[0].catalog_version="old",
    (x)=>x.lines[0].line_id=x.lines[1].line_id,(x)=>x.lines[0].unit_amount_minor=1,
  ]) {const x=structuredClone(q);mutate(x);hold(x);}
  hold(quote(["support"],(lines)=>lines.filter((l)=>l.price_component==="monthly")));
  assert.equal(evaluate({quote:q}).status,"HOLD");
});
test("single complete PayPal payment matches proof of every line, not aggregate only",()=>{
  const q=quote(["support","social"]); const ev=evidence(q);
  ev.invoice.lines.reverse();
  const r=run(q,ev);
  assert.equal(r.status,"MATCHED_CANDIDATE");
  assert.deepEqual(r.allocations.map((x)=>[x.service_id,x.amount_minor]),[["support",90000],["social",75000]]);
  assert.equal(r.receipt.amount_minor,165000);
  assert.equal(r.write_ledger,false);
  for(const mutate of [
    (x)=>x.invoice.reference=uuid(4),(x)=>x.binding.quote_version=2,(x)=>x.invoice.currency="DOP",
    (x)=>x.invoice.amount_minor=1,(x)=>x.payment.gross_minor=1,(x)=>x.payment.merchant_ref="WRONG-MERCHANT",
    (x)=>x.payment.id="WRONG-TRANSACTION",(x)=>x.payment.currency="DOP",(x)=>x.payment.provider="paypal-checkout",
    (x)=>x.event.verification="UNVERIFIED",(x)=>x.event.invoice_id="WRONG-INVOICE",
    (x)=>x.invoice.outstanding_minor=1,(x)=>x.invoice.refund_minor=1,(x)=>x.invoice.payment_ids.push("OTHER-TXN"),
    (x)=>x.invoice.lines[0].currency="DOP",(x)=>x.invoice.lines[0].quantity=2,(x)=>x.invoice.lines.push(x.invoice.lines[0]),
    (x)=>x.invoice.lines[0].line_ref=x.invoice.lines[1].line_ref,
    (x)=>{x.invoice.lines[0].line_amount_minor+=100;x.invoice.lines[1].line_amount_minor-=100;},
  ]) {const x=structuredClone(ev);mutate(x);hold(q,x);}
});
test("pending, partial, manually marked and non-PayPal payments never settle",()=>{
  const q=quote(["support"]), ev=evidence(q);
  for(const state of ["PAYMENT_PENDING","PARTIALLY_PAID","MARKED_AS_PAID","PAID_UNKNOWN","PARTIALLY_REFUNDED","UNPAID","REFUNDED"])
    hold(q,{...ev,invoice:{...ev.invoice,state}});
  for(const state of ["PENDING","PARTIAL","DENIED","REFUNDED"])
    hold(q,{...ev,payment:{...ev.payment,state}});
  hold(q,{...ev,payment:{...ev.payment,type:"EXTERNAL"}});
});
test("repeat or equivalent notification is a no-op; conflicting or multiple matches hold",()=>{
  const q=quote(["support"]), ev=evidence(q), {receipt}=run(q,ev);
  assert.equal(run(q,ev,[receipt]).status,"DUPLICATE_NOOP");
  const repeated={...ev,event:{...ev.event,id:"WH-SYNTHETIC-02"}};
  assert.equal(run(q,repeated,[receipt]).status,"DUPLICATE_NOOP");
  hold(q,ev,[receipt,receipt]);
  hold(q,ev,[{...receipt,quote_id:uuid(99)}]);
  hold(q,ev,[{...receipt,invoice_id:"INV2-OTHER-INVOICE"}]);
  hold(q,ev,[{...receipt,provider:"paypal-checkout"}]);
});

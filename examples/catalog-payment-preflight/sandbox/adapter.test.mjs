import test from "node:test";
import assert from "node:assert/strict";
import { createSandboxInvoiceAdapter, invoiceQuoteDigest } from "./adapter.mjs";
import { buildCatalogQuoteItems, SERVICE_PRICING_CATALOG_VERSION, SERVICE_DISPLAY_NAMES } from "../../../commercial-runtime/src/service-pricing.mjs";
const NOW=Date.parse("2026-12-01T10:00:00Z"), SHA="a".repeat(40);
const BASE="https://api-m.sandbox.paypal.com/v2/invoicing/invoices";
const ID="INV2-AAAA-BBBB-CCCC-DDDD", WRONG="INV2-EEEE-FFFF-GGGG-HHHH";
const TOKEN="fixture-token-never-printed";
const uuid=(i)=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
async function fixture(ids=["support","social"]) {
  const lines=buildCatalogQuoteItems(ids).map((l,i)=>({
    line_id:uuid(i+100),service_id:l.service_id,price_component:l.price_component,
    catalog_version:SERVICE_PRICING_CATALOG_VERSION,quantity:l.quantity,unit_amount_minor:l.unit_amount_minor,
    line_amount_minor:l.quantity*l.unit_amount_minor
  }));
  const quote={quote_id:uuid(1),version:1,status:"ACCEPTED",policy_status:"ALLOWED",
    accepted_at:"2026-11-30T10:00:00Z",expires_at:null,currency:"USD",
    total_amount_minor:lines.reduce((a,l)=>a+l.line_amount_minor,0),lines};
  return {quote,reservation:{reservation_id:uuid(2),quote_id:quote.quote_id,quote_version:1,environment:"sandbox",
    instrument:"PAYPAL_INVOICE",state:"RESERVED",currency:"USD",approved_sha:SHA,approval_ref:uuid(3),expires_at:"2026-12-02T10:00:00Z",
    upfront_minor:lines.filter((x)=>!["monthly","monthly_pack"].includes(x.price_component)).reduce((a,l)=>a+l.line_amount_minor,0),
    quote_digest:await invoiceQuoteDigest(quote,NOW)}};
}
function setup(fetchImpl,options={}) {
  const claimed=new Set();
  return createSandboxInvoiceAdapter({enabled:true,approvedSha:SHA,now:()=>NOW,fetchImpl,getSandboxAccessToken:()=>TOKEN,
    claimDraftAttempt:({reservation_id})=>{if(claimed.has(reservation_id))return false;claimed.add(reservation_id);return true;},...options});
}
function rawDraft({quote,reservation}) {
  const asDollars=(n)=>(n/100).toFixed(2);
  return {id:ID,status:"DRAFT",detail:{reference:quote.quote_id,currency_code:"USD"},
    amount:{currency_code:"USD",value:asDollars(reservation.upfront_minor)},
    configuration:{allow_tip:false,partial_payment:{allow_partial_payment:false}},
    primary_recipients:[{billing_info:{email_address:"catalog-invoice-fixture@example.invalid"}}],
    items:quote.lines.filter((l)=>!["monthly","monthly_pack"].includes(l.price_component)).map((l)=>({
      name:"JTD:"+l.line_id,description:SERVICE_DISPLAY_NAMES[l.service_id],quantity:String(l.quantity),
      unit_amount:{currency_code:"USD",value:asDollars(l.unit_amount_minor)}
    }))
  };
}

test("both methods are disabled by default before credentials, claim or network",async()=>{
  let touched=0;
  const api=setup(()=>++touched,{enabled:false,getSandboxAccessToken:()=>++touched,claimDraftAttempt:()=>++touched});
  const f=await fixture();
  assert.equal((await api.createDraft(f)).code,"SANDBOX_DISABLED");
  assert.equal((await api.readDraft({...f,invoice_id:ID})).code,"SANDBOX_DISABLED");
  assert.equal(touched,0);
});

test("accepted quote and one-shot reservation create just one Sandbox DRAFT with exact USD lines and no recurrent items",async()=>{
  const f=await fixture();
  const calls=[], claims=[];
  let used=false;
  const api=setup((url,init)=>{
    calls.push([url,init]);
    return Response.json({href:BASE+"/"+ID},{status:201,headers:{Location:"/v2/invoicing/invoices/"+ID}});
  },{claimDraftAttempt:(c)=>{claims.push(c);if(used)return false;used=true;return true;}});
  assert.deepEqual(Object.keys(api).sort(),["createDraft","readDraft"]);
  assert.deepEqual(await api.createDraft(f),{status:"DRAFT_CREATED_REQUIRES_READBACK",environment:"sandbox",invoice_id:ID,paid:false});
  assert.equal((await api.createDraft(f)).code,"DRAFT_ATTEMPT_NOT_CLAIMED");
  assert.equal(calls.length,1);
  assert.equal(claims[0].quote_digest,f.reservation.quote_digest);
  assert.equal(claims[0].operation,"SANDBOX_INVOICE_DRAFT_CREATE");
  const [url, init]=calls[0];
  assert.equal(url,BASE);assert.equal(init.method,"POST");assert.equal(init.redirect,"error");
  assert.equal(init.headers["PayPal-Request-Id"],f.reservation.reservation_id);
  assert.equal(init.headers.Authorization,"Bearer "+TOKEN);
  const body=JSON.parse(init.body);
  assert.deepEqual(body.detail,{currency_code:"USD",reference:f.quote.quote_id});
  assert.deepEqual(body.items.map((l)=>[l.name,l.quantity,l.unit_amount.currency_code,l.unit_amount.value]),
    [["JTD:"+uuid(100),"1","USD","900.00"],["JTD:"+uuid(101),"1","USD","750.00"]]);
  assert.deepEqual(body.configuration,{allow_tip:false,partial_payment:{allow_partial_payment:false}});
  assert.equal(body.primary_recipients[0].billing_info.email_address,"catalog-invoice-fixture@example.invalid");
  assert.equal(JSON.stringify(body).includes(TOKEN),false);
});

test("cent amounts are preserved, and stable request ID does not change between identical fixture reductions",async()=>{
  const f=await fixture(["architecture"]);
  f.quote.lines[0]={...f.quote.lines[0],unit_amount_minor:25001,line_amount_minor:25001};
  f.quote.total_amount_minor=25001;f.reservation.upfront_minor=25001;
  f.reservation.quote_digest=await invoiceQuoteDigest(f.quote,NOW);
  const keys=[];
  for(let i=0;i<2;i++){
    const api=setup((_url,init)=>{
      keys.push(init.headers["PayPal-Request-Id"]);
      assert.equal(JSON.parse(init.body).items[0].unit_amount.value,"250.01");
      return new Response(null,{status:201,headers:{Location:BASE+"/"+ID}});
    });
    assert.equal((await api.createDraft(f)).status,"DRAFT_CREATED_REQUIRES_READBACK");
  }
  assert.deepEqual(keys,[f.reservation.reservation_id,f.reservation.reservation_id]);
});

test("below cap, changed immutable quote, invalid reservations, missing claim, injected recipient and invalid path hold",async()=>{
  let count=0;const fn=()=>{count++;throw new Error("must not call")};
  const f=await fixture(), api=setup(fn);
  assert.equal((await api.createDraft(await fixture(["architecture"]))).status,"HOLD");
  for(const mutate of [
    (x)=>x.quote.status="ISSUED",(x)=>x.quote.policy_status="PENDING",(x)=>x.quote.currency="DOP",
    (x)=>{[x.quote.lines[0].line_id,x.quote.lines[1].line_id]=[x.quote.lines[1].line_id,x.quote.lines[0].line_id];},
    (x)=>x.reservation.quote_digest="f".repeat(64),(x)=>x.reservation.approved_sha="b".repeat(40),
    (x)=>x.reservation.environment="live",(x)=>x.reservation.instrument="PAYPAL_CHECKOUT",
    (x)=>x.reservation.state="CONFLICT",(x)=>x.reservation.approval_ref="",(x)=>x.reservation.upfront_minor=1,
    (x)=>x.reservation.expires_at="2026-11-30T00:00:00Z",(x)=>x.email="real@example.invalid"
  ]) {const x=structuredClone(f);mutate(x);assert.equal((await api.createDraft(x)).status,"HOLD");}
  for(const id of [ID+"/send","https://api-m.paypal.com/v2/invoicing/invoices/"+ID,ID+"?x=1","../"+ID])
    assert.equal((await api.readDraft({...f,invoice_id:id})).status,"HOLD");
  assert.equal((await setup(fn,{claimDraftAttempt:()=>false}).createDraft(f)).code,"DRAFT_ATTEMPT_NOT_CLAIMED");
  assert.equal(count,0);
});

test("unexpected provider responses produce uncertain status, never retry automatically or follow links",async()=>{
  const f=await fixture();
  for(const next of [
    ()=>Response.json({href:"https://api-m.paypal.com/v2/invoicing/invoices/"+ID},{status:201}),
    ()=>Response.json({href:"https://attacker.invalid/v2/invoicing/invoices/"+ID},{status:201}),
    ()=>Response.json({href:BASE+"/"+ID+"/send"},{status:201}),
    ()=>Response.json({href:BASE+"/"+ID},{status:201,headers:{Location:BASE+"/"+WRONG}}),
    ()=>Response.json({href:BASE+"/"+ID+"?unexpected=1"},{status:201}),
    ()=>Response.json({href:BASE+"/"+ID,status:"PAID"},{status:201}),
    ()=>Response.json({href:BASE+"/"+ID,links:[{rel:"self",href:BASE+"/"+WRONG}]},{status:201}),
    ()=>Response.json({hint:"x".repeat(132000)},{status:201}),
    ()=>new Response(null,{status:302,headers:{Location:BASE+"/"+ID}}),
    ()=>new Response(null,{status:500}),
    ()=>{throw new Error(TOKEN);}
  ]) {
    let calls=0;
    const api=setup(()=>{calls++;return next();});
    assert.deepEqual(await api.createDraft(f),{status:"DRAFT_CREATE_UNCERTAIN_NEEDS_RECONCILIATION",environment:"sandbox",paid:false});
    assert.equal((await api.createDraft(f)).code,"DRAFT_ATTEMPT_NOT_CLAIMED");
    assert.equal(calls,1);
  }
});

test("readback reconstructs pinned GET and verifies identity, fixture, status and every line without marking paid",async()=>{
  const f=await fixture(), api=setup((url,init)=>{
    assert.equal(url,BASE+"/"+ID);
    assert.equal(init.method,"GET");assert.equal(init.redirect,"error");assert.equal(init.body,undefined);
    const payload=rawDraft(f);
    payload.items.reverse();
    return Response.json(payload);
  });
  assert.deepEqual(await api.readDraft({...f,invoice_id:ID}),{
    status:"SANDBOX_DRAFT_VERIFIED",environment:"sandbox",invoice_id:ID,quote_id:uuid(1),currency:"USD",
    upfront_minor:165000,line_count:2,paid:false
  });
  for(const change of [
    (x)=>x.id=WRONG,(x)=>x.status="PAID",(x)=>x.status="MARKED_AS_PAID",(x)=>x.status="PARTIALLY_PAID",
    (x)=>x.status="PAYMENT_PENDING",(x)=>x.detail.reference=uuid(999),(x)=>x.detail.currency_code="EUR",
    (x)=>x.amount.value="1650.01",(x)=>x.items[0].unit_amount.value="899.99",(x)=>x.items[0].quantity="2",
    (x)=>x.items[0].name=x.items[1].name,(x)=>x.items[0].unit_amount.currency_code="DOP",
    (x)=>x.items[0].discount={amount:{currency_code:"USD",value:"1.00"}},
    (x)=>x.primary_recipients[0].billing_info.email_address="other@example.invalid",
    (x)=>x.configuration.partial_payment.allow_partial_payment=true,
    (x)=>x.payments={transactions:[{type:"PAYPAL",payment_id:"FAKE"}]}
  ]) {
    const x=rawDraft(f);change(x);
    assert.equal((await setup(()=>Response.json(x)).readDraft({...f,invoice_id:ID})).code,"DRAFT_READBACK_NOT_MATCHED");
  }
});

test("creation and readback stay bound to one approved command snapshot during async verification",async()=>{
  const f=await fixture();
  const original=structuredClone(f);
  const calls=[];
  const api=setup((url,init)=>{
    calls.push([url,init.method]);
    if(init.method==="POST"){
      const body=JSON.parse(init.body);
      assert.equal(body.items[0].unit_amount.value,"900.00");
      assert.equal(init.headers["PayPal-Request-Id"],original.reservation.reservation_id);
      return Response.json({href:BASE+"/"+ID},{status:201});
    }
    return Response.json(rawDraft(original));
  });
  const creating=api.createDraft(f);
  f.reservation.reservation_id=uuid(9);
  f.quote.lines[0].unit_amount_minor=90001;
  assert.equal((await creating).status,"DRAFT_CREATED_REQUIRES_READBACK");
  const readCommand={...structuredClone(original),invoice_id:ID};
  const reading=api.readDraft(readCommand);
  readCommand.quote.lines[0].unit_amount_minor=90002;
  readCommand.reservation.quote_digest="b".repeat(64);
  readCommand.invoice_id=WRONG;
  assert.equal((await reading).status,"SANDBOX_DRAFT_VERIFIED");
  assert.deepEqual(calls,[[BASE,"POST"],[BASE+"/"+ID,"GET"]]);
});

test("readback rejects conflicting provider identity wherever the response supplies it",async()=>{
  const f=await fixture();
  const body=rawDraft(f);
  for(const [value,headers] of [
    [{...body,href:BASE+"/"+WRONG},{}],
    [{...body,links:[{rel:"self",href:BASE+"/"+WRONG}]},{}],
    [body,{Location:BASE+"/"+WRONG}],
    [{...body,href:"https://api-m.paypal.com/v2/invoicing/invoices/"+ID},{}]
  ]) {
    const api=setup(()=>Response.json(value,{headers}));
    assert.equal((await api.readDraft({...f,invoice_id:ID})).code,"DRAFT_READBACK_NOT_MATCHED");
  }
  const api=setup(()=>Response.json({...body,href:BASE+"/"+ID,links:[{rel:"self",href:BASE+"/"+ID}]},{headers:{Location:"/v2/invoicing/invoices/"+ID}}));
  assert.equal((await api.readDraft({...f,invoice_id:ID})).status,"SANDBOX_DRAFT_VERIFIED");
});

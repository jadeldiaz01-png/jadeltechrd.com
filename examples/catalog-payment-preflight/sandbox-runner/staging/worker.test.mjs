import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash,createHmac } from "node:crypto";
import { buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION } from "../../../../commercial-runtime/src/service-pricing.mjs";
import { invoiceQuoteDigest } from "../../sandbox/adapter.mjs";
const require=createRequire(import.meta.url);
const {Miniflare,convertV4MiniflareOptions}=require("miniflare");
assert.equal(require("wrangler/package.json").version,"4.127.1");
assert.equal(require("miniflare/package.json").version,"5.20260828.0-alpha");
assert.equal(require("workerd/package.json").version,"1.20260828.1");

const ROOT=fileURLToPath(new URL("../../../../",import.meta.url));
const SHA="a".repeat(40), KEY="ab".repeat(32);
const HOST="invoice-sandbox-fixture.jadeltechrd.com", PATH="/internal/sandbox-invoice-draft/execute";
const NS="jadel-catalog-invoice-sandbox-fixture", ORIGIN="https://api-m.sandbox.paypal.com";
const ID="INV2-AAAA-BBBB-CCCC-DDDD";
const PAYER="sb-testpayer1234@personal.example.com", BUSINESS="sb-testseller9876@business.example.com";
const CLIENT="sandbox_fixture_client_id", SECRET="sandbox_fixture_client_secret";
const digest=(text)=>createHash("sha256").update(text,"utf8").digest("hex");
const uuid=(n)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
function split(path){
  const py=[
    "import json,sqlite3,sys","src=open(sys.argv[1],encoding='utf-8').read()",
    "buffer=''; out=[]","for line in src.splitlines(keepends=True):"," buffer+=line",
    " if sqlite3.complete_statement(buffer):","  out.append(buffer); buffer=''",
    "if buffer.strip(): raise SystemExit('incomplete SQL')","if buffer: out[-1]+=buffer","assert ''.join(out)==src","print(json.dumps(out))"
  ].join("\n");
  return JSON.parse(execFileSync("python3",["-c",py,path],{encoding:"utf8"}));
}
async function fixture(t, mode="normal", settings={}) {
  const stamp=Date.now();
  const lines=buildCatalogQuoteItems(["support","social"]).map((l,i)=>({line_id:uuid(i+100),service_id:l.service_id,
    price_component:l.price_component,catalog_version:SERVICE_PRICING_CATALOG_VERSION,quantity:l.quantity,
    unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor}));
  const quote={quote_id:uuid(1),version:1,status:"ACCEPTED",policy_status:"ALLOWED",accepted_at:new Date(stamp-60_000).toISOString(),
    expires_at:null,currency:"USD",total_amount_minor:lines.reduce((n,l)=>n+l.line_amount_minor,0),lines};
  const approval={case_id:uuid(2),quote,reservation_id:uuid(3),approval_ref:uuid(4),expires_at:new Date(stamp+3600_000).toISOString(),approved_sha:SHA};
  const out=[], money=165000;
  let draft;
  const outboundService=async (r)=>{
    out.push([r.method,r.url,r.headers.get("PayPal-Request-Id")]);
    if(r.method==="POST"&&r.url===ORIGIN+"/v1/oauth2/token"){
      assert.equal(await r.text(),"grant_type=client_credentials");
      assert.equal(r.headers.get("Authorization"),"Basic "+Buffer.from(CLIENT+":"+SECRET).toString("base64"));
      return Response.json({token_type:"Bearer",access_token:"local_fixture_token",scope:"https://api.paypal.com/v1/invoicing:*"});
    }
    if(r.method==="POST"&&r.url===ORIGIN+"/v2/invoicing/invoices"){
      const b=await r.json();
      assert.equal(r.headers.get("PayPal-Request-Id"),approval.reservation_id);
      assert.equal(b.invoicer.email_address,BUSINESS);
      assert.equal(b.primary_recipients[0].billing_info.email_address,PAYER);
      assert.equal(b.items.length,2);
      assert.deepEqual(b.items.map(x=>x.unit_amount.value),["900.00","750.00"]);
      draft={...b,id:ID,status:"DRAFT",amount:{currency_code:"USD",value:"1650.00"}};
      if(mode==="redirect") return new Response(null,{status:302,headers:{Location:"https://api-m.paypal.com/v2/invoicing/invoices/"+ID}});
      return mode==="ambiguous" ? new Response(null,{status:504}) :
        Response.json({href:ORIGIN+"/v2/invoicing/invoices/"+ID},{status:201});
    }
    if(r.method==="GET"&&r.url===ORIGIN+"/v2/invoicing/invoices/"+ID && draft){
      if(mode==="wrong-recipient") draft.primary_recipients[0].billing_info.email_address="sb-wrong1234@personal.example.com";
      if(mode==="wrong-merchant") draft.invoicer.email_address="sb-wrong9876@business.example.com";
      if(mode==="wrong-line") draft.items[0].unit_amount.value="899.99";
      return Response.json(draft);
    }
    assert.fail("Unexpected outbound fixture request");
  };
  const f="examples/catalog-payment-preflight/sandbox-runner/staging/";
  const modules=[f+"worker.mjs",f+"authority.mjs",f+"provider.mjs","examples/catalog-payment-preflight/contract.mjs",
    "examples/catalog-payment-preflight/sandbox/adapter.mjs","commercial-runtime/src/service-pricing.mjs"].map((n)=>{
    const path=join(ROOT,n);return {type:"ESModule",path,contents:readFileSync(path,"utf8")};
  });
  const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:"stage-invoice-offline-fixture",
    modules,modulesRoot:ROOT,compatibilityDate:"2026-08-31",d1Databases:{DB:"e4a59553-7f99-42e9-a592-99d2ae1a01aa"},
    outboundService,bindings:{STAGE_MODE:"ISOLATED_PAYPAL_INVOICE_SANDBOX",STAGING_D1_NAMESPACE:NS,EXPECTED_SHA:SHA,
      STAGE_EXPECTED_HOST:HOST,STAGE_VERSION_METADATA:{tag:"git:"+SHA},STAGE_APPROVED_CASE_JSON:JSON.stringify(approval),
      PAYPAL_INVOICE_SANDBOX_CLIENT_ID:CLIENT,PAYPAL_INVOICE_SANDBOX_CLIENT_SECRET:SECRET,
      PAYPAL_INVOICE_SANDBOX_RECIPIENT:PAYER,PAYPAL_INVOICE_SANDBOX_MERCHANT:BUSINESS,
      SANDBOX_INVOICE_RAIL_HMAC_KEY:KEY,...settings}
  }]}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB"), s=db.withSession("first-primary");
  for(const file of ["examples/catalog-payment-reservation/schema.sql",f+"schema.sql"])
    await s.batch(split(join(ROOT,file)).map(sql=>s.prepare(sql)));
  const upfront=lines.filter(l=>l.price_component==="setup");
  await s.batch([
    s.prepare("INSERT INTO prototype_quotes VALUES (?,1,?,'ACCEPTED',?,'USD')").bind(quote.quote_id,uuid(5),money),
    ...upfront.map(l=>s.prepare("INSERT INTO prototype_quote_items VALUES (?,?,1,?,'USD')").bind(l.line_id,quote.quote_id,l.line_amount_minor)),
    s.prepare("INSERT INTO instrument_reservations VALUES (?,1,?,?,'INVOICE',?,'USD')").bind(quote.quote_id,uuid(5),approval.reservation_id,money),
    s.prepare("INSERT INTO sandbox_stage_case VALUES (1,?,?,?,?,?,?,?,?,?,?,'USD',?,?,?)")
      .bind(NS,approval.case_id,SHA,quote.quote_id,1,await invoiceQuoteDigest(quote,stamp),approval.reservation_id,
        approval.approval_ref,approval.expires_at,money,digest(PAYER),digest(BUSINESS),digest(CLIENT))
  ]);
  return {out,approval,async count(){
    return {...await s.prepare(`SELECT
      (SELECT count(*) FROM sandbox_stage_attempts) AS attempts,
      (SELECT count(*) FROM sandbox_stage_invoice_links) AS links,
      (SELECT count(*) FROM sandbox_stage_readbacks) AS receipts,
      (SELECT count(*) FROM payment_matches) AS paid`).first()};
  },async invoke({body=JSON.stringify({case_id:approval.case_id}),nonce=uuid(80),key=KEY,ts=String(Math.floor(Date.now()/1000)),
      replaceBody, host=HOST,method="POST",path=PATH}={}){
    const signature=createHmac("sha256",Buffer.from(key,"hex")).update([
      "jadel-invoice-sandbox-v1","POST",PATH,SHA,ts,nonce,digest(body)].join("\n")).digest("hex");
    const r=await mf.dispatchFetch("https://"+host+path,{
      method, headers:{"content-type":"application/json","X-JTD-Rail-TS":ts,"X-JTD-Rail-Nonce":nonce,"X-JTD-Rail-Signature":signature},
      body:method==="POST" ? (replaceBody??body) : undefined
    });
    return {status:r.status,body:await r.json()};
  }};
}

test("only authenticated, fresh, correctly targeted requests can enter; no invalid request reaches PayPal",async t=>{
  const f=await fixture(t);
  for(const ch of [
    {key:"cd".repeat(32)}, {replaceBody:JSON.stringify({case_id:uuid(7)})},
    {ts:String(Math.floor(Date.now()/1000)-91)},{ts:String(Math.floor(Date.now()/1000)+91)}
  ]) assert.equal((await f.invoke(ch)).status,403);
  for(const ch of [{host:"wrong.fixture.invalid"},{path:PATH+"?x=1"},{path:"/"},{method:"GET"}])
    assert.equal((await f.invoke(ch)).status,404);
  assert.equal((await f.invoke({body:JSON.stringify({case_id:uuid(8),price:1})})).status,400);
  assert.equal((await f.invoke({body:JSON.stringify({case_id:uuid(8)})})).body.code,"CASE_BINDING_NOT_PROVEN");
  assert.deepEqual(f.out,[]);
  assert.deepEqual(await f.count(),{attempts:0,links:0,receipts:0,paid:0});
});

test("actual Stage Worker admits one signed case, stores one claim/link/readback, and only emits a redacted draft receipt",async t=>{
  const f=await fixture(t);
  const results=await Promise.all([f.invoke(),f.invoke({nonce:uuid(81)})]);
  const ok=results.filter(x=>x.status===200), denied=results.filter(x=>x.status===409);
  assert.equal(ok.length,1,JSON.stringify(results));assert.equal(denied.length,1,JSON.stringify(results));
  assert.equal(ok[0].body.result,"SANDBOX_DRAFT_VERIFIED");assert.equal(ok[0].body.invoice_sha256,digest(ID));
  assert.equal(ok[0].body.paid,false);assert.equal(ok[0].body.sent,false);
  for(const privateValue of [CLIENT,SECRET,PAYER,BUSINESS,ID,f.approval.quote.quote_id,f.approval.reservation_id])
    assert.equal(JSON.stringify(ok[0].body).includes(privateValue),false);
  assert.deepEqual(f.out.map(x=>x[0]),["POST","POST","GET"]);
  assert.deepEqual(await f.count(),{attempts:1,links:1,receipts:1,paid:0});
  assert.equal((await f.invoke()).status,409);
  assert.equal(f.out.length,3);
});

for(const mode of ["ambiguous","redirect","wrong-recipient","wrong-merchant","wrong-line"])
  test("Stage Worker stops on "+mode+" with retained attempt and no paid readback",async t=>{
    const f=await fixture(t,mode);
    const first=await f.invoke(), next=await f.invoke({nonce:uuid(82)});
    assert.equal(first.body.result,"HOLD_RETAIN_CLAIM",JSON.stringify(first));
    assert.equal(next.status,409);
    assert.deepEqual(await f.count(),{attempts:1,links:["ambiguous","redirect"].includes(mode)?0:1,receipts:0,paid:0});
    assert.equal(f.out.length,["ambiguous","redirect"].includes(mode)?2:3);
  });

test("wrong version metadata and wrong identity in isolated bindings deny before claim",async t=>{
  const wrong=await fixture(t,"normal",{STAGE_VERSION_METADATA:{tag:"git:"+"b".repeat(40)}});
  assert.equal((await wrong.invoke()).status,404);
  assert.deepEqual(wrong.out,[]);
  const badProfile=await fixture(t,"normal",{PAYPAL_INVOICE_SANDBOX_RECIPIENT:"sb-other9876@personal.example.com"});
  assert.equal((await badProfile.invoke()).body.code,"CASE_BINDING_NOT_PROVEN");
  assert.deepEqual(badProfile.out,[]);
});


test("account-scoped workers.dev needs the Worker flag, exact configured host and original HMAC",async t=>{
  const dev="jadel-catalog-invoice-sandbox-isolated.fixture-sandbox.workers.dev";
  const off=await fixture(t,"normal",{STAGE_EXPECTED_HOST:dev});
  assert.equal((await off.invoke({host:dev})).status,404);
  assert.deepEqual(off.out,[]);
  const f=await fixture(t,"normal",{STAGE_EXPECTED_HOST:dev,STAGE_WORKERS_DEV_ARMED:"true"});
  for(const host of [HOST,"jadeltechrd.com",dev.replace("fixture-sandbox","wrong-account"),"preview-"+dev])
    assert.equal((await f.invoke({host})).status,404);
  assert.equal((await f.invoke({host:dev,key:"cd".repeat(32)})).status,403);
  assert.deepEqual(f.out,[]);
  const r=await f.invoke({host:dev});
  assert.equal(r.status,200,JSON.stringify(r));
  assert.equal(r.body.sent,false);assert.equal(r.body.paid,false);
  assert.equal((await f.invoke({host:dev,nonce:uuid(81)})).status,409);
});

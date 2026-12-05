import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION } from "../../../commercial-runtime/src/service-pricing.mjs";
import { makeFixtureD1Bridge } from "../../catalog-payment-reservation/d1/bridge.mjs";
import { invoiceQuoteDigest } from "../sandbox/adapter.mjs";
import { makeSandboxDraftRunner,fingerprint } from "./runner.mjs";

// Local helper dependencies only: install privately outside the git tree and
// point NODE_PATH at that node_modules directory. No provider network is used.
const require=createRequire(import.meta.url);
const {Miniflare,convertV4MiniflareOptions}=require("miniflare");
assert.equal(require("wrangler/package.json").version,"4.127.1");
assert.equal(require("miniflare/package.json").version,"5.20260828.0-alpha");
assert.equal(require("workerd/package.json").version,"1.20260828.1");
const ROOT=fileURLToPath(new URL("../../../",import.meta.url));
const NOW=Date.parse("2026-12-01T10:00:00Z"), SHA="a".repeat(40);
const ID="INV2-AAAA-BBBB-CCCC-DDDD";
const ORIGIN="https://api-m.sandbox.paypal.com";
const uuid=(i)=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const PAYER="sb-fixture1234@personal.example.com", MERCHANT="sb-fixture6543@business.example.com";
const creds={client_id:"sandbox_fixture_client_id",client_secret:"sandbox_fixture_client_secret",recipient:PAYER,merchant:MERCHANT};
const profile={approved_sha:SHA,recipient_sha256:fingerprint(PAYER),merchant_sha256:fingerprint(MERCHANT),client_id_sha256:fingerprint(creds.client_id)};

const schemas=[fileURLToPath(new URL("../../catalog-payment-reservation/schema.sql",import.meta.url)),
  fileURLToPath(new URL("../../catalog-payment-reservation/d1/schema.sql",import.meta.url))];
function sqlStatements(path){
  const python=[
    "import json,sqlite3,sys",
    "text=open(sys.argv[1],encoding='utf-8').read()",
    "buffer=''; statements=[]",
    "for line in text.splitlines(keepends=True):",
    " buffer+=line",
    " if sqlite3.complete_statement(buffer):",
    "  statements.append(buffer); buffer=''",
    "if buffer.strip(): raise SystemExit('Incomplete statement')",
    "print(json.dumps(statements))"
  ].join("\n");
  return JSON.parse(execFileSync("python3",["-c",python,path],{encoding:"utf8"}));
}

async function makeFixture(t){
  const mf=new Miniflare(convertV4MiniflareOptions({workers:[{
    name:"catalog-runner-private-fixture",modules:true,modulesRoot:ROOT,
    script:"export default {fetch(){return new Response('not an ingress',{status:404});}}",
    compatibilityDate:"2026-08-31",d1Databases:{DB:"85646dac-0ae4-4cf2-aa84-4bb1ac17a001"}
  }]}));
  t.after(()=>mf.dispose());
  const DB=await mf.getD1Database("DB");
  for(const path of schemas) await DB.batch(sqlStatements(path).map((s)=>DB.prepare(s)));
  const bridge=await makeFixtureD1Bridge({DB,mode:"LOCAL_D1_FIXTURE",approvedSha:SHA,now:()=>NOW});
  return {DB,bridge};
}
function quoteFixture(n=1){
  const lines=buildCatalogQuoteItems(["support","social"]).map((l,i)=>({
    line_id:uuid(n*100+i+1),service_id:l.service_id,price_component:l.price_component,catalog_version:SERVICE_PRICING_CATALOG_VERSION,
    quantity:l.quantity,unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor
  }));
  return {quote_id:uuid(n),version:1,status:"ACCEPTED",policy_status:"ALLOWED",accepted_at:"2026-11-30T10:00:00Z",expires_at:null,
    currency:"USD",total_amount_minor:lines.reduce((a,l)=>a+l.line_amount_minor,0),lines};
}

async function approved(bridge,n=1){
  const quote=quoteFixture(n);
  assert.equal((await bridge.seedAcceptedFixture({quote,project_id:uuid(n+10)})).status,"FIXTURE_QUOTE_SEEDED");
  const a={approval_ref:uuid(n+20),approved_sha:SHA,expires_at:"2026-12-01T11:00:00.000Z",recipient_sha256:profile.recipient_sha256};
  assert.equal((await bridge.holdQuote({quote,instrument:"INVOICE",approval:a})).status,"FIXTURE_INSTRUMENT_HELD");
  const raw=await bridge.loadReservation({quote_id:quote.quote_id,quote_version:quote.version});
  const {state,approval_ref,expires_at,recipient_sha256,...reservation}=raw;
  assert.equal(state,"RESERVED");
  assert.equal(approval_ref,a.approval_ref);
  assert.equal(reservation.quote_digest,await invoiceQuoteDigest(quote,NOW));
  return {quote,reservation,approval:{approval_ref,approved_sha:SHA,recipient_sha256,expires_at,purpose:"SANDBOX_INVOICE_DRAFT_ONLY"}};
}
function fakePayPal(timeout=false){
  let draft;
  const calls=[];
  const fake=async (url,init)=>{
    calls.push({url,method:init.method,request_id:init.headers["PayPal-Request-Id"]});
    if(url===ORIGIN+"/v1/oauth2/token" && init.method==="POST")
      return Response.json({access_token:"synthetic_token_no_egress",token_type:"Bearer",scope:"https://api.paypal.com/v1/invoicing:*"});
    if(url===ORIGIN+"/v2/invoicing/invoices" && init.method==="POST"){
      if(draft) throw Error("fixture duplicate provider draft");
      draft={...JSON.parse(init.body),id:ID,status:"DRAFT",amount:{currency_code:"USD",value:"1650.00"}};
      if(timeout) throw new DOMException("simulated timeout after server stored draft","TimeoutError");
      return Response.json({href:url+"/"+ID},{status:201});
    }
    if(url===ORIGIN+"/v2/invoicing/invoices/"+ID && init.method==="GET" && draft) return Response.json(draft);
    assert.fail("unexpected mocked route");
  };
  return {calls,fake};
}
function runner(bridge,fake){
  return makeSandboxDraftRunner({authority:bridge,enabled:true,reviewedSha:SHA,protectedProfile:profile,
    loadProtectedSandboxCredentials:()=>creds,fetchImpl:fake,now:()=>NOW,verifyBuild:()=>true});
}

async function books(DB,id){
  return {...await DB.withSession("first-primary").prepare(`SELECT
  (SELECT count(*) FROM instrument_reservations WHERE reservation_id=?) AS held,
  (SELECT count(*) FROM d1_fixture_attempts WHERE reservation_id=?) AS claimed,
  (SELECT count(*) FROM d1_fixture_invoice_links WHERE reservation_id=?) AS bound,
  (SELECT count(*) FROM d1_fixture_readbacks WHERE reservation_id=?) AS readbacks,
  (SELECT count(*) FROM payment_matches) AS paid`).bind(id,id,id,id).first()};
}

test("integrated runner on local D1 persists one claim, bind and receipt while two concurrent calls try a draft",async (t)=>{
  const {DB,bridge}=await makeFixture(t), cmd=await approved(bridge);
  const pp=fakePayPal(),wrapped=runner(bridge,pp.fake);
  const pair=await Promise.all([wrapped.run(cmd),wrapped.run(cmd)]);
  assert.equal(pair.filter((r)=>r.result==="SANDBOX_DRAFT_VERIFIED").length,1,JSON.stringify(pair));
  assert.equal(pair.filter((r)=>r.code==="ATTEMPT_NOT_CLAIMED").length,1,JSON.stringify(pair));
  assert.deepEqual(pp.calls.map((c)=>c.method),["POST","POST","GET"]);
  assert.equal(pp.calls[1].request_id,cmd.reservation.reservation_id);
  const receipt=pair.find((r)=>r.result==="SANDBOX_DRAFT_VERIFIED");
  assert.equal(receipt.invoice_sha256,fingerprint(ID));assert.equal(receipt.paid,false);assert.equal(receipt.sent,false);
  assert.deepEqual(await books(DB,cmd.reservation.reservation_id),{held:1,claimed:1,bound:1,readbacks:1,paid:0});
});
test("integrated runner retains D1 claim after a possibly accepted draft and cannot retry",async (t)=>{
  const {DB,bridge}=await makeFixture(t),cmd=await approved(bridge);
  const pp=fakePayPal(true),wrapped=runner(bridge,pp.fake);
  const first=await wrapped.run(cmd);
  assert.equal(first.code,"DRAFT_CREATE_AMBIGUOUS",JSON.stringify(first));
  const second=await runner(bridge,pp.fake).run(cmd);
  assert.equal(second.code,"ATTEMPT_NOT_CLAIMED",JSON.stringify(second));
  assert.deepEqual(pp.calls.map((c)=>c.method),["POST","POST"]);
  assert.deepEqual(await books(DB,cmd.reservation.reservation_id),{held:1,claimed:1,bound:0,readbacks:0,paid:0});
});

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSandboxDraftRunner, verifyCheckoutSha,fingerprint } from "./runner.mjs";
import { invoiceQuoteDigest } from "../sandbox/adapter.mjs";
import { buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION } from "../../../commercial-runtime/src/service-pricing.mjs";

const SHA="a".repeat(40),NOW=Date.parse("2026-12-01T10:00:00Z");
const ORIGIN="https://api-m.sandbox.paypal.com", ID="INV2-AAAA-BBBB-CCCC-DDDD";
const scopes="https://api.paypal.com/v1/invoicing:*";
const uuid=(i)=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const creds={client_id:"sandbox_fixture_client_id",client_secret:"sandbox_fixture_client_secret",
  recipient:"sb-fixture1234@personal.example.com",merchant:"sb-fixture6543@business.example.com"};
const profile={approved_sha:SHA,recipient_sha256:fingerprint(creds.recipient),merchant_sha256:fingerprint(creds.merchant),client_id_sha256:fingerprint(creds.client_id)};
async function example(){
 const rows=buildCatalogQuoteItems(["support","social"]).map((l,i)=>({
   line_id:uuid(i+10),service_id:l.service_id,price_component:l.price_component,catalog_version:SERVICE_PRICING_CATALOG_VERSION,
   quantity:l.quantity,unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor
 }));
 const quote={quote_id:uuid(1),version:1,status:"ACCEPTED",policy_status:"ALLOWED",accepted_at:"2026-11-30T10:00:00Z",
   expires_at:null,currency:"USD",total_amount_minor:rows.reduce((n,l)=>n+l.line_amount_minor,0),lines:rows};
 return {quote,reservation:{reservation_id:uuid(2),quote_id:quote.quote_id,quote_version:1,
   quote_digest:await invoiceQuoteDigest(quote,NOW),approved_sha:SHA,upfront_minor:165000,currency:"USD",
   instrument:"PAYPAL_INVOICE",environment:"sandbox"},
   approval:{approval_ref:uuid(3),approved_sha:SHA,recipient_sha256:profile.recipient_sha256,
     expires_at:"2026-12-02T10:00:00Z",purpose:"SANDBOX_INVOICE_DRAFT_ONLY"}};
}
function fixture({outcome="normal",opts={}}={}){
 const acts=[];let claimed=false,body;
 const authority={
   async claimSandbox(v){acts.push(["claim",v]);if(claimed)return {claimed:false};claimed=true;return {claimed:true};},
   async bindKnownInvoice(v){acts.push(["bind",v]);return {bound:outcome!=="bind-denied"};},
   async finalizeKnownInvoice(v){acts.push(["finalize",v]);return {finalized:outcome!=="finalize-denied"};}
 };
 const env={
   enabled:true,reviewedSha:SHA,protectedProfile:profile,loadProtectedSandboxCredentials:()=>creds,authority,
   now:()=>NOW,verifyBuild:(s)=>s===SHA,fetchImpl:async(url,init)=>{
      acts.push(["fetch",url,init]);
      assert.equal(init.redirect,"error");
      if(url===ORIGIN+"/v1/oauth2/token" && init.method==="POST"){
        assert.equal(init.body,"grant_type=client_credentials");
        assert.equal(init.headers.Authorization,"Basic "+Buffer.from(creds.client_id+":"+creds.client_secret).toString("base64"));
        return Response.json({access_token:"synthetic_access_token",token_type:"Bearer",scope:outcome==="scope"?"not-invoicing":scopes});
      }
      if(url===ORIGIN+"/v2/invoicing/invoices" && init.method==="POST"){
        body=JSON.parse(init.body);
        assert.equal(init.headers["PayPal-Request-Id"],uuid(2));
        if(outcome==="timeout") throw new DOMException("fixture accepted, network timed out","TimeoutError");
        if(outcome==="bad-origin") return Response.json({href:"https://api-m.paypal.com/v2/invoicing/invoices/"+ID},{status:201});
        return Response.json({href:url+"/"+ID},{status:201});
      }
      if(url===ORIGIN+"/v2/invoicing/invoices/"+ID && init.method==="GET" && body){
        const reply={...structuredClone(body),id:ID,status:"DRAFT",amount:{currency_code:"USD",value:"1650.00"}};
        if(outcome==="bad-recipient") reply.primary_recipients[0].billing_info.email_address="sb-other9876@personal.example.com";
        if(outcome==="bad-lines") reply.items[0].unit_amount.value="899.99";
        if(outcome==="bad-invoice-link") reply.href=ORIGIN+"/v2/invoicing/invoices/INV2-EEEE-FFFF-GGGG-HHHH";
        if(outcome==="bad-merchant") reply.invoicer.email_address="sb-other9876@business.example.com";
        return Response.json(reply);
      }
      assert.fail("unexpected provider request");
    },...opts
 };
 return {runner:makeSandboxDraftRunner(env),acts,authorized:authority,body:()=>body};
}
test("actual exported runner defaults closed, wrong SHA fails, and default authority never goes to OAuth",async()=>{
 const cmd=await example();
 let calls=0;
 assert.equal((await makeSandboxDraftRunner({fetchImpl:()=>{calls++;}}).run(cmd)).code,"RUNNER_CLOSED");
 assert.equal(calls,0);
 const f=fixture({opts:{verifyBuild:()=>false}});
 assert.equal((await f.runner.run(cmd)).code,"RUNNER_CLOSED");
 assert.equal(f.acts.length,0);
 const absent=fixture({opts:{authority:undefined}});
 assert.equal((await absent.runner.run(cmd)).code,"ATTEMPT_NOT_CLAIMED");
 assert.equal(absent.acts.length,0);
});
test("clean Git HEAD verification accepts exact commit and denies dirty, untracked or stale work",()=>{
 const cwd=mkdtempSync(join(tmpdir(),"invoice-runner-verify-"));
 const git=(...a)=>execFileSync("git",a,{cwd,encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();
 try{
  git("init","-q");writeFileSync(join(cwd,"fixture.txt"),"one");
  git("add","fixture.txt");git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
  const sha=git("rev-parse","HEAD");
  assert.equal(verifyCheckoutSha(sha,cwd),true);
  assert.equal(verifyCheckoutSha("b".repeat(40),cwd),false);
  writeFileSync(join(cwd,"fixture.txt"),"two");
  assert.equal(verifyCheckoutSha(sha,cwd),false);
  git("restore","fixture.txt");
  writeFileSync(join(cwd,"untracked"),"fixture");
  assert.equal(verifyCheckoutSha(sha,cwd),false);
 }finally{rmSync(cwd,{recursive:true,force:true});}
});
test("one claim precedes OAuth then POST DRAFT then bind, GET, finalize; receipt is redacted",async()=>{
 const f=fixture(),cmd=await example(),r=await f.runner.run(cmd);
 assert.equal(r.result,"SANDBOX_DRAFT_VERIFIED");
 assert.deepEqual(f.acts.map(a=>a[0]),["claim","fetch","fetch","bind","fetch","finalize"]);
 assert.equal(f.acts[0][1].recipient_sha256,profile.recipient_sha256);
 assert.equal(f.acts[0][1].upfront_minor,165000);
 assert.equal(f.acts[3][1].proof,"SANDBOX_INVOICE_DRAFT_CREATED");
 assert.equal(f.acts[5][1].proof,"SANDBOX_INVOICE_DRAFT_READBACK");
 assert.equal(f.acts[5][1].currency,"USD");
 assert.equal(f.acts[5][1].upfront_minor,165000);
 assert.equal(r.invoice_sha256,fingerprint(ID));
 assert.equal(r.paid,false);assert.equal(r.sent,false);
 assert.equal(f.body().items.length,2);
 assert.deepEqual(f.body().items.map(l=>l.unit_amount.value),["900.00","750.00"]);
 for(const sensitive of [ID,creds.recipient,creds.merchant,creds.client_secret,cmd.quote.quote_id])
   assert.equal(JSON.stringify(r).includes(sensitive),false);
 assert.equal((await f.runner.run(cmd)).code,"ATTEMPT_NOT_CLAIMED");
 assert.equal(f.acts.filter(a=>a[0]==="fetch").length,3);
});
test("wrong recipient format or fingerprint, wrong merchant/client and tampered approvals never claim or fetch",async()=>{
 const cmd=await example();
 for(const entry of [
  {...creds,recipient:"customer@company.invalid"},
  {...creds,recipient:"sb-wrong123@personal.example.com"},
  {...creds,merchant:"sb-wrong123@business.example.com"}, {...creds,client_id:"wrong_client_fingerprint"}
 ]){
   const f=fixture({opts:{loadProtectedSandboxCredentials:()=>entry}});
   assert.equal((await f.runner.run(cmd)).code,"SANDBOX_PROFILE_NOT_PROVEN");
   assert.equal(f.acts.length,0);
 }
 for(const mutate of [
    x=>x.quote.lines[0].unit_amount_minor=123,
    x=>x.approval.purpose="PAY",
    x=>x.approval.expires_at="2026-11-30",
    x=>x.reservation.environment="live",
    x=>x.reservation.quote_digest="b".repeat(64)
 ]) {
  const f=fixture(),x=structuredClone(cmd);mutate(x);
  assert.equal((await f.runner.run(x)).code,"APPROVAL_OR_QUOTE_INVALID");
  assert.equal(f.acts.length,0);
 }
});
test("clones command before asynchronous Git verification and never reads caller mutation",async()=>{
 const f=fixture({opts:{verifyBuild:async()=>true}}),cmd=await example();
 const p=f.runner.run(cmd);
 cmd.quote.lines[0].unit_amount_minor=1;
 cmd.reservation.reservation_id=uuid(99);
 assert.equal((await p).result,"SANDBOX_DRAFT_VERIFIED");
 assert.equal(f.body().items[0].unit_amount.value,"900.00");
});
test("OAuth/POST/readback ambiguity consumes claim; no duplicate, send, fallback or false paid receipt",async()=>{
 const cmd=await example();
 for(const [outcome,expected] of [
   ["scope","SANDBOX_OAUTH_NOT_VERIFIED"],["timeout","DRAFT_CREATE_AMBIGUOUS"],["bad-origin","DRAFT_CREATE_AMBIGUOUS"],
   ["bind-denied","BIND_NOT_VERIFIED"],["bad-recipient","DRAFT_READBACK_NOT_VERIFIED"],["bad-merchant","DRAFT_READBACK_NOT_VERIFIED"],
   ["bad-lines","DRAFT_READBACK_NOT_VERIFIED"],["bad-invoice-link","DRAFT_READBACK_NOT_VERIFIED"],["finalize-denied","FINALIZE_NOT_VERIFIED"]
 ]){
    const f=fixture({outcome}),r=await f.runner.run(cmd);
    assert.equal(r.result,"HOLD_RETAIN_CLAIM");assert.equal(r.code,expected);
    assert.equal(r.paid,false);assert.equal(r.sent,false);
    const count=f.acts.filter(a=>a[0]==="fetch").length;
    assert.equal((await f.runner.run(cmd)).code,"ATTEMPT_NOT_CLAIMED");
    assert.equal(f.acts.filter(a=>a[0]==="fetch").length,count);
    assert.equal(f.acts.some(a=>a[0]==="fetch" && /\/send|\/capture/.test(a[1])),false);
  }
});

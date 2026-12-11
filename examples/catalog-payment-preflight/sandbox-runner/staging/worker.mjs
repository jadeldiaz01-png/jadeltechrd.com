import { evaluateCatalogPayment } from "../../contract.mjs";
import { invoiceQuoteDigest } from "../../sandbox/adapter.mjs";
import { makeStageAuthority } from "./authority.mjs";
import { OAUTH,INVOICES,expectedInvoice,onlySandbox,readJsonLimited,invoiceId,correctReadback } from "./provider.mjs";

const PATH="/internal/sandbox-invoice-draft/execute";
const SCOPE="https://api.paypal.com/v1/invoicing:*";
const SHA=/^[a-f0-9]{40}$/;
const HEX=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const NAMESPACE=/^jadel-catalog-invoice-sandbox-[a-z0-9-]{1,32}$/;
const HOST=/^invoice-sandbox-[a-z0-9-]{1,32}\.jadeltechrd\.com$/;
const DEV_HOST=/^jadel-catalog-invoice-sandbox-[a-z0-9]{3,24}\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const PERSONAL=/^sb-[a-z0-9]{4,64}@personal\.example\.com$/;
const BUSINESS=/^sb-[a-z0-9]{4,64}@business\.example\.com$/;
const CREDENTIAL=/^[A-Za-z0-9_-]{16,256}$/;
const TOKEN=/^[A-Za-z0-9._~-]{12,4096}$/;
const RECURRING=new Set(["monthly","monthly_pack"]);
const enc=new TextEncoder();
const match=(re,x)=>typeof x==="string"&&re.test(x);
const bytes=(hex)=>Uint8Array.from(hex.match(/../g).map((x)=>Number.parseInt(x,16)));
const hex=(array)=>[...new Uint8Array(array)].map((x)=>x.toString(16).padStart(2,"0")).join("");
const sha256=async(value)=>hex(await crypto.subtle.digest("SHA-256",typeof value==="string"?enc.encode(value):value));
const exact=(x,names)=>x!==null&&typeof x==="object"&&Object.getPrototypeOf(x)===Object.prototype&&
  Object.keys(x).length===names.length&&names.every((n)=>Object.hasOwn(x,n));
const json=(data,status)=>Response.json(data,{status,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}});
const hold=(code,status=409)=>json({result:"HOLD",code,sandbox:true,sent:false,paid:false},status);
const held=(code)=>json({result:"HOLD_RETAIN_CLAIM",code,sandbox:true,sent:false,paid:false},409);

async function readSmall(request) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim()!=="application/json"||!request.body) return null;
  const buf=new Uint8Array(160), rd=request.body.getReader();
  let n=0;
  try {
    while(true){
      const {done,value}=await rd.read();
      if(done)break;
      if(n+value.byteLength>buf.length){await rd.cancel();return null;}
      buf.set(value,n);n+=value.byteLength;
    }
    return buf.subarray(0,n);
  } catch {return null;} finally {rd.releaseLock();}
}
async function authenticate(request, env, body,clock) {
  const stamp=request.headers.get("X-JTD-Rail-TS"), nonce=request.headers.get("X-JTD-Rail-Nonce"),
    signature=request.headers.get("X-JTD-Rail-Signature");
  if(!match(/^\d{10}$/,stamp)||!match(UUID,nonce)||!match(HEX,signature)||!match(HEX,env.SANDBOX_INVOICE_RAIL_HMAC_KEY)||
      !Number.isFinite(clock)||Math.abs(Math.floor(clock/1000)-Number(stamp))>90)return null;
  const key=await crypto.subtle.importKey("raw",bytes(env.SANDBOX_INVOICE_RAIL_HMAC_KEY),
    {name:"HMAC",hash:"SHA-256"},false,["verify"]);
  const text=["jadel-invoice-sandbox-v1","POST",PATH,env.EXPECTED_SHA,stamp,nonce,await sha256(body)].join("\n");
  return await crypto.subtle.verify("HMAC",key,bytes(signature),enc.encode(text))?nonce:null;
}
function topology(env,url) {
  return env.STAGE_MODE==="ISOLATED_PAYPAL_INVOICE_SANDBOX"&&match(NAMESPACE,env.STAGING_D1_NAMESPACE)&&
    match(SHA,env.EXPECTED_SHA)&&(match(HOST,env.STAGE_EXPECTED_HOST)||
      (env.STAGE_WORKERS_DEV_ARMED==="true"&&match(DEV_HOST,env.STAGE_EXPECTED_HOST)))&&
    url.protocol==="https:"&&url.host===env.STAGE_EXPECTED_HOST&&
    env.STAGE_VERSION_METADATA?.tag==="git:"+env.EXPECTED_SHA;
}
async function approved(env, caseId,clock,authority) {
  if(typeof env.STAGE_APPROVED_CASE_JSON!=="string"||env.STAGE_APPROVED_CASE_JSON.length>18000)return null;
  const c=JSON.parse(env.STAGE_APPROVED_CASE_JSON);
  if(!exact(c,["case_id","quote","reservation_id","approval_ref","expires_at","approved_sha"])||
      c.case_id!==caseId||c.approved_sha!==env.EXPECTED_SHA||!match(UUID,c.reservation_id)||!match(UUID,c.approval_ref)||
      typeof c.expires_at!=="string"||!Number.isFinite(Date.parse(c.expires_at))||
      new Date(c.expires_at).toISOString()!==c.expires_at||Date.parse(c.expires_at)<=clock)return null;
  const q=evaluateCatalogPayment({quote:c.quote,now:clock});
  if(q.status!=="INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL")return null;
  const creds={client_id:env.PAYPAL_INVOICE_SANDBOX_CLIENT_ID,client_secret:env.PAYPAL_INVOICE_SANDBOX_CLIENT_SECRET,
    recipient:env.PAYPAL_INVOICE_SANDBOX_RECIPIENT,merchant:env.PAYPAL_INVOICE_SANDBOX_MERCHANT};
  if(!match(PERSONAL,creds.recipient)||!match(BUSINESS,creds.merchant)||
      !match(CREDENTIAL,creds.client_id)||!match(CREDENTIAL,creds.client_secret))return null;
  const e=await authority.inspect(caseId,env.STAGING_D1_NAMESPACE,env.EXPECTED_SHA), row=e?.row;
  if (!row||row.quote_id!==c.quote.quote_id||row.quote_version!==c.quote.version||
      row.upfront_minor!==q.upfront_minor||row.currency!=="USD"||row.reservation_id!==c.reservation_id||
      row.approval_ref!==c.approval_ref||row.expires_at!==c.expires_at||
      row.quote_digest!==await invoiceQuoteDigest(c.quote,clock)||row.buyer_sha256!==await sha256(creds.recipient)||
      row.seller_sha256!==await sha256(creds.merchant)||row.client_sha256!==await sha256(creds.client_id))return null;
  const expected=new Map(c.quote.lines.filter(l=>!RECURRING.has(l.price_component)).map(l=>[l.line_id,l.line_amount_minor]));
  if(!Array.isArray(e.items)||e.items.length!==expected.size)return null;
  for(const item of e.items){
    if(item.currency!=="USD"||expected.get(item.quote_item_id)!==item.amount_minor)return null;
    expected.delete(item.quote_item_id);
  }
  return {row,creds,quote:c.quote};
}

// Actual isolated stage composition. Deployment, DB provisioning and outbound authorizations are not supplied here.
export function makeStagingWorker({network=(url,init)=>fetch(url,init),now=()=>Date.now()}={}) {
  return Object.freeze({
    async fetch(request,env) {
      const url=new URL(request.url);
      if(request.method!=="POST"||url.pathname!==PATH||url.search||!topology(env,url))
        return hold("RAIL_CLOSED",404);
      const body=await readSmall(request);
      if(!body)return hold("INVALID_REQUEST",400);
      const clock=now();
      let nonce;
      try{nonce=await authenticate(request,env,body,clock);}catch{return hold("UNAUTHORIZED",403);}
      if(!nonce)return hold("UNAUTHORIZED",403);
      const raw=new TextDecoder().decode(body);
      const id=raw.match(/^\s*\{\s*"case_id"\s*:\s*"([a-f0-9-]{36})"\s*\}\s*$/u)?.[1];
      if(!match(UUID,id))return hold("INVALID_CASE",400);
      let authority,plan;
      try{
        authority=makeStageAuthority(env.DB);
        plan=await approved(env,id,clock,authority);
      }catch{return hold("CASE_BINDING_NOT_PROVEN");}
      if(!plan)return hold("CASE_BINDING_NOT_PROVEN");
      const {row,creds,quote}=plan;
      try{
        if(!await authority.claim(row,nonce,new Date(now()).toISOString()))return hold("ATTEMPT_NOT_CLAIMED");
      }catch{return held("CLAIM_RESULT_AMBIGUOUS");}

      let token;
      try {
        const auth=await onlySandbox(network,OAUTH,"POST",{
          Accept:"application/json","Content-Type":"application/x-www-form-urlencoded",
          Authorization:"Basic "+btoa(creds.client_id+":"+creds.client_secret)
        },"grant_type=client_credentials");
        if(auth.status!==200)return held("SANDBOX_OAUTH_NOT_VERIFIED");
        const a=await readJsonLimited(auth);
        if(a.token_type!=="Bearer"||!match(TOKEN,a.access_token)||typeof a.scope!=="string"||
          !a.scope.split(/\s+/).includes(SCOPE))return held("SANDBOX_OAUTH_NOT_VERIFIED");
        token=a.access_token;
      }catch{return held("SANDBOX_OAUTH_NOT_VERIFIED");}
      const headers={Accept:"application/json",Authorization:"Bearer "+token};
      const invoice=expectedInvoice(quote,creds);
      let invoiceRef;
      try{
        const created=await onlySandbox(network,INVOICES,"POST",{
          ...headers,"Content-Type":"application/json","PayPal-Request-Id":row.reservation_id
        },JSON.stringify(invoice));
        if(created.status!==201)return held("DRAFT_CREATE_AMBIGUOUS");
        invoiceRef=invoiceId(created,await readJsonLimited(created));
        if(!invoiceRef)return held("DRAFT_CREATE_AMBIGUOUS");
      }catch{return held("DRAFT_CREATE_AMBIGUOUS");}
      try{
        if(!await authority.bind(row.case_id,nonce,invoiceRef))return held("INVOICE_BIND_NOT_VERIFIED");
      }catch{return held("INVOICE_BIND_NOT_VERIFIED");}
      try{
        const read=await onlySandbox(network,INVOICES+"/"+invoiceRef,"GET",headers);
        if(read.status!==200)return held("DRAFT_READBACK_NOT_VERIFIED");
        const draft=await readJsonLimited(read);
        if(invoiceId(read,draft)!==invoiceRef||!correctReadback(draft,invoice,invoiceRef,row.upfront_minor))
          return held("DRAFT_READBACK_NOT_VERIFIED");
        const invoiceHash=await sha256(invoiceRef);
        if(!await authority.finish(row.case_id,nonce,invoiceRef,invoiceHash,row.upfront_minor,invoice.items.length))
          return held("DRAFT_READBACK_NOT_RECORDED");
        return json({result:"SANDBOX_DRAFT_VERIFIED",reviewed_sha:env.EXPECTED_SHA,invoice_sha256:invoiceHash,
          quote_sha256:await sha256(row.quote_id),quote_digest:row.quote_digest,currency:"USD",upfront_minor:row.upfront_minor,
          line_count:invoice.items.length,sandbox:true,sent:false,paid:false},200);
      }catch{return held("DRAFT_READBACK_OR_RECORD_AMBIGUOUS");}
    }
  });
}
export default makeStagingWorker();

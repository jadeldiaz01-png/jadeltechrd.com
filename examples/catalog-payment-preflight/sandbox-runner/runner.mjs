import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluateCatalogPayment } from "../contract.mjs";
import { invoiceQuoteDigest } from "../sandbox/adapter.mjs";
import { SERVICE_DISPLAY_NAMES } from "../../../commercial-runtime/src/service-pricing.mjs";

const ORIGIN = "https://api-m.sandbox.paypal.com";
const OAUTH = "/v1/oauth2/token";
const INVOICES = "/v2/invoicing/invoices";
const SCOPE = "https://api.paypal.com/v1/invoicing:*";
const HEX = /^[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVOICE_ID = /^INV2-(?:[A-Z0-9]{4}-){3}[A-Z0-9]{4}$/;
const PERSONAL = /^sb-[a-z0-9]{4,64}@personal\.example\.com$/;
const BUSINESS = /^sb-[a-z0-9]{4,64}@business\.example\.com$/;
const CREDENTIAL = /^[A-Za-z0-9_-]{16,256}$/;
const TOKEN = /^[A-Za-z0-9._~-]{12,4096}$/;
const LIMIT = 128 * 1024;
const repositoryRoot = fileURLToPath(new URL("../../../",import.meta.url));
const recurring = new Set(["monthly","monthly_pack"]);
const exact = (x,fields) => x !== null && typeof x === "object" &&
  Object.getPrototypeOf(x) === Object.prototype && Object.keys(x).length === fields.length &&
  fields.every((key)=>Object.hasOwn(x,key));
const match = (pattern,v) => typeof v === "string" && pattern.test(v);
export const fingerprint = (x) => createHash("sha256").update(x,"utf8").digest("hex");

const hold = (code) => ({result:"HOLD",code,sandbox:true,sent:false,paid:false});
const uncertain = (code) => ({result:"HOLD_RETAIN_CLAIM",code,sandbox:true,sent:false,paid:false});

export const closedAuthority = Object.freeze({
  async claimSandbox(){return {claimed:false};},
  async bindKnownInvoice(){return {bound:false};},
  async finalizeKnownInvoice(){return {finalized:false};}
});

export function verifyCheckoutSha(expectedSha, cwd = repositoryRoot) {
  if (!match(SHA,expectedSha)) return false;
  const git = (...args)=>execFileSync("git",["--no-optional-locks",...args],{
    cwd,encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:5000
  }).trim();
  try {
    return realpathSync(git("rev-parse","--show-toplevel"))===realpathSync(cwd) &&
      git("rev-parse","--verify","HEAD")===expectedSha &&
      git("status","--porcelain=v1","--untracked-files=all")==="";
  } catch {return false;}
}

const selection = (command) => exact(command,["quote","reservation","approval"]);
function inputStillApproved(quote,reservation,approval,sha,clock) {
  const route=evaluateCatalogPayment({quote,now:clock});
  return route.status === "INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL" &&
    exact(reservation,["reservation_id","quote_id","quote_version","quote_digest","approved_sha","upfront_minor","currency","instrument","environment"]) &&
    match(UUID,reservation.reservation_id) && reservation.quote_id===quote.quote_id && reservation.quote_version===quote.version &&
    match(HEX,reservation.quote_digest) && reservation.approved_sha===sha && reservation.upfront_minor===route.upfront_minor &&
    reservation.currency==="USD" && reservation.instrument==="PAYPAL_INVOICE" && reservation.environment==="sandbox" &&
    exact(approval,["approval_ref","approved_sha","recipient_sha256","expires_at","purpose"]) && match(UUID,approval.approval_ref) &&
    approval.approved_sha===sha && match(HEX,approval.recipient_sha256) && approval.purpose==="SANDBOX_INVOICE_DRAFT_ONLY" &&
    typeof approval.expires_at==="string" && Number.isFinite(Date.parse(approval.expires_at)) && Date.parse(approval.expires_at)>clock;
}
function protectedProfileMatches(profile,creds,sha,recipientSha) {
  return exact(profile,["approved_sha","recipient_sha256","merchant_sha256","client_id_sha256"]) &&
    profile.approved_sha===sha && match(HEX,profile.merchant_sha256) && match(HEX,profile.client_id_sha256) &&
    profile.recipient_sha256===recipientSha &&
    exact(creds,["client_id","client_secret","recipient","merchant"]) &&
    match(CREDENTIAL,creds.client_id) && match(CREDENTIAL,creds.client_secret) &&
    match(PERSONAL,creds.recipient) && match(BUSINESS,creds.merchant) &&
    fingerprint(creds.recipient)===recipientSha && fingerprint(creds.merchant)===profile.merchant_sha256 &&
    fingerprint(creds.client_id)===profile.client_id_sha256;
}
function centsMinor(x) {
  const s=x?.value;
  if(x?.currency_code!=="USD" || typeof s!=="string" || !/^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$/.test(s)) return null;
  const [d,c=""]=s.split(".");
  return Number(d)*100+Number(c.padEnd(2,"0"));
}
const toDollars = (n) => String(Math.floor(n/100))+"."+String(n%100).padStart(2,"0");
function expectedInvoice(quote,creds) {
  return {
    detail:{currency_code:"USD",reference:quote.quote_id},
    invoicer:{email_address:creds.merchant},
    primary_recipients:[{billing_info:{email_address:creds.recipient}}],
    items:quote.lines.filter((l)=>!recurring.has(l.price_component)).map((l)=>({
      name:"JTD:"+l.line_id,description:SERVICE_DISPLAY_NAMES[l.service_id],quantity:String(l.quantity),
      unit_amount:{currency_code:"USD",value:toDollars(l.unit_amount_minor)}
    })),
    configuration:{allow_tip:false,partial_payment:{allow_partial_payment:false}}
  };
}
function idFromLink(url) {
  if (typeof url!=="string" || url.length>165) return null;
  const prefix=(url.startsWith("/")?"":ORIGIN)+INVOICES+"/";
  if (!url.startsWith(prefix)) return null;
  const id=url.slice(prefix.length);
  return match(INVOICE_ID,id)?id:null;
}
function invoiceId(response,body) {
  if (!body || typeof body!=="object" || Array.isArray(body) || (Object.hasOwn(body,"status") && body.status!=="DRAFT")) return null;
  const ids=[];
  if(Object.hasOwn(body,"id")) ids.push(match(INVOICE_ID,body.id)?body.id:null);
  if(Object.hasOwn(body,"href")) ids.push(idFromLink(body.href));
  const location=response.headers.get("Location");
  if(location!==null) ids.push(idFromLink(location));
  if(Object.hasOwn(body,"links")&&!Array.isArray(body.links)) return null;
  for(const link of body.links??[]) if(link?.rel==="self") ids.push(idFromLink(link.href));
  return ids.length && ids[0] && ids.every((x)=>x===ids[0])?ids[0]:null;
}
function correctReadback(actual,wanted,id,total) {
  if (actual.id!==id || actual.status!=="DRAFT" || actual.detail?.reference!==wanted.detail.reference ||
      actual.detail.currency_code!=="USD" || centsMinor(actual.amount)!==total ||
      actual.invoicer?.email_address!==wanted.invoicer.email_address ||
      !Array.isArray(actual.primary_recipients) || actual.primary_recipients.length!==1 ||
      actual.primary_recipients[0]?.billing_info?.email_address!==wanted.primary_recipients[0].billing_info.email_address ||
      actual.configuration?.allow_tip!==false || actual.configuration?.partial_payment?.allow_partial_payment!==false ||
      (actual.payments?.transactions?.length??0)!==0 || !Array.isArray(actual.items) || actual.items.length!==wanted.items.length)
    return false;
  const expected=new Map(wanted.items.map((i)=>[i.name,i]));
  for(const item of actual.items){
    const row=expected.get(item?.name);
    if(!row || item.description!==row.description || item.quantity!==row.quantity ||
      centsMinor(item.unit_amount)!==centsMinor(row.unit_amount) || item.tax || item.discount) return false;
    expected.delete(item.name);
  }
  return true;
}
async function readJsonLimited(response) {
  if (!response.body) return {};
  const rd=response.body.getReader(), out=new Uint8Array(LIMIT);
  let n=0;
  try{
    while(true){
      const {done,value}=await rd.read();
      if(done) break;
      if(n+value.byteLength>LIMIT){await rd.cancel();throw Error("response cap");}
      out.set(value,n);n+=value.byteLength;
    }
  } finally {rd.releaseLock();}
  return n ? JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(out.subarray(0,n))) : {};
}
async function onlySandbox(fetchImpl,path,method,headers,body) {
  if (!((method==="POST" && (path===OAUTH || path===INVOICES)) ||
    (method==="GET" && path.startsWith(INVOICES+"/") && match(INVOICE_ID,path.slice(INVOICES.length+1)))))
    throw Error("route denied");
  const url=ORIGIN+path;
  const response=await fetchImpl(url,{method,headers,body,redirect:"error",signal:AbortSignal.timeout(10_000)});
  if (!response || response.redirected || (response.url && response.url!==url)) throw Error("response origin denied");
  return response;
}
function commandProof(reservation,approval) {
  return {reservation_id:reservation.reservation_id,quote_id:reservation.quote_id,quote_version:reservation.quote_version,
    quote_digest:reservation.quote_digest,approved_sha:reservation.approved_sha,upfront_minor:reservation.upfront_minor,
    currency:"USD",recipient_sha256:approval.recipient_sha256,approval_ref:approval.approval_ref};
}

export function makeSandboxDraftRunner({
  enabled=false, reviewedSha, protectedProfile, loadProtectedSandboxCredentials, authority=closedAuthority,
  fetchImpl, now=()=>Date.now(), verifyBuild=verifyCheckoutSha
}={}) {
  return Object.freeze({
    async run(command) {
      if (enabled!==true || !match(SHA,reviewedSha) || !selection(command) ||
          typeof fetchImpl!=="function" || typeof loadProtectedSandboxCredentials!=="function") return hold("RUNNER_CLOSED");
      // Clone before asynchronous pricing/authorization/network checks.
      let item,profile;
      try {item=structuredClone(command);profile=structuredClone(protectedProfile);}
      catch {return hold("INPUT_NOT_MINIMIZED");}
      if (await Promise.resolve().then(()=>verifyBuild(reviewedSha)).catch(()=>false)!==true) return hold("RUNNER_CLOSED");
      const {quote,reservation,approval}=item;
      let creds;
      try {
        const clock=now();
        if (!inputStillApproved(quote,reservation,approval,reviewedSha,clock) ||
            await invoiceQuoteDigest(quote,clock)!==reservation.quote_digest) return hold("APPROVAL_OR_QUOTE_INVALID");
        creds=structuredClone(await loadProtectedSandboxCredentials());
        if (!protectedProfileMatches(profile,creds,reviewedSha,approval.recipient_sha256)) return hold("SANDBOX_PROFILE_NOT_PROVEN");
      } catch {return hold("APPROVAL_OR_QUOTE_INVALID");}
      const proof=commandProof(reservation,approval);
      let claim;
      try {claim=await authority.claimSandbox({...proof,operation:"SANDBOX_INVOICE_DRAFT_CREATE"});}
      catch {return uncertain("CLAIM_RESULT_AMBIGUOUS");}
      if (claim?.claimed!==true) return hold("ATTEMPT_NOT_CLAIMED");

      let token;
      try {
        const auth=await onlySandbox(fetchImpl,OAUTH,"POST",{
          Accept:"application/json","Content-Type":"application/x-www-form-urlencoded",
          Authorization:"Basic "+Buffer.from(creds.client_id+":"+creds.client_secret).toString("base64")
        },"grant_type=client_credentials");
        if(auth.status!==200) return uncertain("SANDBOX_OAUTH_NOT_VERIFIED");
        const data=await readJsonLimited(auth);
        if(data.token_type!=="Bearer" || !match(TOKEN,data.access_token) || typeof data.scope!=="string" ||
          !data.scope.split(/\s+/).includes(SCOPE)) return uncertain("SANDBOX_OAUTH_NOT_VERIFIED");
        token=data.access_token;
      } catch {return uncertain("SANDBOX_OAUTH_NOT_VERIFIED");}
      const privateHeaders={Accept:"application/json",Authorization:"Bearer "+token};
      const wanted=expectedInvoice(quote,creds);
      let id;
      try{
        const create=await onlySandbox(fetchImpl,INVOICES,"POST",{
          ...privateHeaders,"Content-Type":"application/json","PayPal-Request-Id":reservation.reservation_id
        },JSON.stringify(wanted));
        if(create.status!==201) return uncertain("DRAFT_CREATE_AMBIGUOUS");
        id=invoiceId(create,await readJsonLimited(create));
        if(!id) return uncertain("DRAFT_CREATE_AMBIGUOUS");
      }catch{return uncertain("DRAFT_CREATE_AMBIGUOUS");}
      try{
        const b=await authority.bindKnownInvoice({reservation_id:proof.reservation_id,quote_id:proof.quote_id,
          quote_version:proof.quote_version,quote_digest:proof.quote_digest,approved_sha:proof.approved_sha,
          recipient_sha256:proof.recipient_sha256,invoice_id:id,proof:"SANDBOX_INVOICE_DRAFT_CREATED"});
        if(b?.bound!==true) return uncertain("BIND_NOT_VERIFIED");
      }catch{return uncertain("BIND_NOT_VERIFIED");}

      try {
        const read=await onlySandbox(fetchImpl,INVOICES+"/"+id,"GET",privateHeaders);
        if(read.status!==200) return uncertain("DRAFT_READBACK_NOT_VERIFIED");
        const body=await readJsonLimited(read);
        if(invoiceId(read,body)!==id || !correctReadback(body,wanted,id,reservation.upfront_minor))
          return uncertain("DRAFT_READBACK_NOT_VERIFIED");
        const finish=await authority.finalizeKnownInvoice({reservation_id:proof.reservation_id,quote_id:proof.quote_id,
          quote_version:proof.quote_version,quote_digest:proof.quote_digest,approved_sha:proof.approved_sha,
          recipient_sha256:proof.recipient_sha256,invoice_id:id,upfront_minor:proof.upfront_minor,currency:"USD",proof:"SANDBOX_INVOICE_DRAFT_READBACK"});
        if(finish?.finalized!==true) return uncertain("FINALIZE_NOT_VERIFIED");
      } catch {return uncertain("DRAFT_READBACK_OR_FINALIZE_AMBIGUOUS");}
      return {result:"SANDBOX_DRAFT_VERIFIED",sandbox:true,sent:false,paid:false,reviewed_sha:reviewedSha,
        invoice_sha256:fingerprint(id),quote_sha256:fingerprint(quote.quote_id),quote_digest:proof.quote_digest,
        currency:"USD",upfront_minor:reservation.upfront_minor,line_count:wanted.items.length};
    }
  });
}

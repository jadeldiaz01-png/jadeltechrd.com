import { evaluateCatalogPayment } from "../contract.mjs";
import { SERVICE_DISPLAY_NAMES } from "../../../commercial-runtime/src/service-pricing.mjs";

const ORIGIN = "https://api-m.sandbox.paypal.com";
const INVOICES = "/v2/invoicing/invoices";
const FIXTURE_RECIPIENT = "catalog-invoice-fixture@example.invalid";
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ID = /^INV2-(?:[A-Z0-9]{4}-){3}[A-Z0-9]{4}$/;
const MONTHLY = new Set(["monthly","monthly_pack"]);
const LIMIT = 128 * 1024;
const exact = (object,expected) => object !== null && typeof object === "object" &&
  Object.getPrototypeOf(object) === Object.prototype && Object.keys(object).length === expected.length &&
  expected.every((key)=>Object.hasOwn(object,key));
const matches = (pattern,x) => typeof x === "string" && pattern.test(x);

function deny(code) {
  return {status:"HOLD",code,environment:"sandbox",paid:false};
}
function uncertain() {
  // A provider may have accepted the POST before a network or response error.
  // No retry, send, or reservation release follows from this result.
  return {status:"DRAFT_CREATE_UNCERTAIN_NEEDS_RECONCILIATION",environment:"sandbox",paid:false};
}
function usd(minor) {
  return String(Math.trunc(minor/100))+"."+String(minor%100).padStart(2,"0");
}
function providerCents(money) {
  const v=money?.value;
  if (money?.currency_code !== "USD" || typeof v !== "string" || !/^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$/.test(v)) return null;
  const [d,c=""] = v.split(".");
  return Number(d)*100 + Number(c.padEnd(2,"0"));
}
// The reservation authority must pin this digest over the authoritative accepted quote.
export async function invoiceQuoteDigest(quote, now) {
  if (evaluateCatalogPayment({quote,now}).status !== "INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL") return null;
  const canonical = JSON.stringify([
    quote.quote_id,quote.version,quote.status,quote.policy_status,quote.accepted_at,quote.expires_at,quote.currency,quote.total_amount_minor,
    quote.lines.map((l)=>[l.line_id,l.service_id,l.price_component,l.catalog_version,l.quantity,l.unit_amount_minor,l.line_amount_minor])
      .sort((a,b)=>a[0].localeCompare(b[0]))
  ]);
  const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical));
  return [...new Uint8Array(hash)].map((b)=>b.toString(16).padStart(2,"0")).join("");
}
async function eligible(quote,reservation,approvedSha,now) {
  const q=evaluateCatalogPayment({quote,now});
  if (q.status !== "INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL" ||
      !exact(reservation,["reservation_id","quote_id","quote_version","instrument","environment",
        "state","currency","upfront_minor","approved_sha","approval_ref","expires_at","quote_digest"]) ||
      !matches(UUID,reservation.reservation_id) || reservation.quote_id !== quote.quote_id ||
      reservation.quote_version !== quote.version || reservation.instrument !== "PAYPAL_INVOICE" ||
      reservation.environment !== "sandbox" || reservation.state !== "RESERVED" ||
      reservation.currency !== "USD" || reservation.upfront_minor !== q.upfront_minor ||
      reservation.approved_sha !== approvedSha || !matches(UUID,reservation.approval_ref) ||
      typeof reservation.expires_at !== "string" || !Number.isFinite(Date.parse(reservation.expires_at)) ||
      Date.parse(reservation.expires_at) <= now || !matches(DIGEST,reservation.quote_digest) ||
      reservation.quote_digest !== await invoiceQuoteDigest(quote,now)) return null;
  return {
    reference:quote.quote_id, total:q.upfront_minor,
    lines:quote.lines.filter((l)=>!MONTHLY.has(l.price_component)).map((l)=>({
      key:"JTD:"+l.line_id, name:SERVICE_DISPLAY_NAMES[l.service_id],
      quantity:l.quantity, unit:l.unit_amount_minor
    }))
  };
}
function draftBody(projection) {
  return {
    detail:{currency_code:"USD",reference:projection.reference},
    invoicer:{name:{given_name:"Jadel",surname:"Sandbox Fixture"}},
    primary_recipients:[{billing_info:{email_address:FIXTURE_RECIPIENT}}],
    items:projection.lines.map((l)=>({
      name:l.key, description:l.name, quantity:String(l.quantity), unit_amount:{currency_code:"USD",value:usd(l.unit)}
    })),
    configuration:{allow_tip:false,partial_payment:{allow_partial_payment:false}}
  };
}

function idFromLocation(location) {
  if (typeof location !== "string" || location.length > 165) return null;
  const prefix=location.startsWith("/") ? INVOICES+"/" : ORIGIN+INVOICES+"/";
  if (!location.startsWith(prefix)) return null;
  const id=location.slice(prefix.length);
  return matches(ID,id) ? id : null;
}
function draftId(headers,body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const values=[];
  const location=headers.get("location");
  if (location !== null) values.push(idFromLocation(location));
  if (Object.hasOwn(body,"href")) values.push(idFromLocation(body.href));
  if (Object.hasOwn(body,"id")) values.push(matches(ID,body.id)?body.id:null);
  if (Object.hasOwn(body,"links") && !Array.isArray(body.links)) return null;
  for (const link of (body.links ?? [])) if (link?.rel === "self") values.push(idFromLocation(link.href));
  if (Object.hasOwn(body,"status") && body.status !== "DRAFT") return null;
  return values.length && values[0] && values.every((x)=>x===values[0]) ? values[0] : null;
}

async function limitedBody(response) {
  if (!response.body) return {};
  const reader=response.body.getReader();
  const data=new Uint8Array(LIMIT);
  let read=0;
  try {
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      if (value.byteLength + read > LIMIT) {
        await reader.cancel();
        throw new Error("BODY_LIMIT");
      }
      data.set(value,read);
      read+=value.byteLength;
    }
  } finally { reader.releaseLock(); }
  return read===0 ? {} : JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(0,read)));
}

function providerDraftMatches(body,id,p) {
  if (body?.id !== id || body.status !== "DRAFT" || body.detail?.reference !== p.reference ||
      body.detail.currency_code !== "USD" || providerCents(body.amount) !== p.total ||
      body.configuration?.allow_tip !== false || body.configuration?.partial_payment?.allow_partial_payment !== false ||
      !Array.isArray(body.primary_recipients) || body.primary_recipients.length !== 1 ||
      body.primary_recipients[0]?.billing_info?.email_address !== FIXTURE_RECIPIENT ||
      (body.payments?.transactions?.length ?? 0) !== 0 ||
      !Array.isArray(body.items) || body.items.length !== p.lines.length) return false;
  const expected = new Map(p.lines.map((l)=>[l.key,l]));
  for (const row of body.items) {
    const l=expected.get(row?.name);
    if (!l || row.description !== l.name || row.quantity !== String(l.quantity) ||
        providerCents(row.unit_amount) !== l.unit || row.tax || row.discount) return false;
    expected.delete(row.name);
  }
  return true;
}

function snapshotCommand(cmd, fields) {
  // Copy before the first await. The approval, claim and provider payload must
  // all refer to one value snapshot, never to mutable caller-owned objects.
  if (!exact(cmd,fields)) return null;
  try {
    const snapshot=structuredClone(cmd);
    return exact(snapshot,fields) ? snapshot : null;
  } catch {return null;}
}

// No global fetch, env credentials, provider discovery, send endpoint, or auto-activation.
export function createSandboxInvoiceAdapter({enabled = false, approvedSha, fetchImpl, getSandboxAccessToken, claimDraftAttempt, now} = {}) {
  const ready=enabled===true && matches(SHA,approvedSha) && typeof fetchImpl === "function" &&
    typeof getSandboxAccessToken === "function" && typeof claimDraftAttempt === "function" && typeof now === "function";
  async function request(path,method,body,requestId) {
    const token=await getSandboxAccessToken();
    if (!matches(/^[A-Za-z0-9._~-]{12,4096}$/,token)) throw new Error("INVALID_SANDBOX_TOKEN");
    const url=ORIGIN+path;
    const init={method,redirect:"error",signal:AbortSignal.timeout(10_000),headers:{Accept:"application/json",Authorization:"Bearer "+token}};
    if (method === "POST") {
      init.headers["Content-Type"]="application/json";
      init.headers["PayPal-Request-Id"]=requestId;
      init.body=JSON.stringify(body);
    }
    const response=await fetchImpl(url,init);
    if (!response || response.redirected || (response.url && response.url !== url)) throw new Error("UNEXPECTED_RESPONSE_ORIGIN");
    return response;
  }
  return Object.freeze({
    async createDraft(command) {
      if (!ready) return deny("SANDBOX_DISABLED");
      const input=snapshotCommand(command,["quote","reservation"]);
      if (!input) return deny("INVALID_COMMAND");
      const {quote,reservation}=input;
      let projection;
      try {projection=await eligible(quote,reservation,approvedSha,now());} catch {/* fail closed */}
      if (!projection) return deny("QUOTE_OR_RESERVATION_INVALID");
      try {
        const claimed=await claimDraftAttempt({reservation_id:reservation.reservation_id,quote_id:quote.quote_id,
          quote_version:quote.version,quote_digest:reservation.quote_digest,approved_sha:approvedSha,
          operation:"SANDBOX_INVOICE_DRAFT_CREATE"});
        if (claimed !== true) return deny("DRAFT_ATTEMPT_NOT_CLAIMED");
      } catch {return deny("DRAFT_ATTEMPT_NOT_CLAIMED");}
      try {
        const r=await request(INVOICES,"POST",draftBody(projection),reservation.reservation_id);
        if (r.status !== 201) return uncertain();
        const id=draftId(r.headers,await limitedBody(r));
        if (!id) return uncertain();
        return {status:"DRAFT_CREATED_REQUIRES_READBACK",environment:"sandbox",invoice_id:id,paid:false};
      } catch {return uncertain();}
    },
    async readDraft(command) {
      if (!ready) return deny("SANDBOX_DISABLED");
      const input=snapshotCommand(command,["quote","reservation","invoice_id"]);
      if (!input || !matches(ID,input.invoice_id)) return deny("INVALID_COMMAND");
      const {quote,reservation,invoice_id:id}=input;
      let projection;
      try {projection=await eligible(quote,reservation,approvedSha,now());} catch {/* fail closed */}
      if (!projection) return deny("QUOTE_OR_RESERVATION_INVALID");
      try {
        const r=await request(INVOICES+"/"+id,"GET");
        if (r.status !== 200) return deny("DRAFT_READBACK_NOT_MATCHED");
        const body=await limitedBody(r);
        if (draftId(r.headers,body)!==id || !providerDraftMatches(body,id,projection)) return deny("DRAFT_READBACK_NOT_MATCHED");
        return {status:"SANDBOX_DRAFT_VERIFIED",environment:"sandbox",invoice_id:id,
          quote_id:projection.reference,currency:"USD",upfront_minor:projection.total,line_count:projection.lines.length,paid:false};
      } catch {return deny("DRAFT_READBACK_NOT_MATCHED");}
    }
  });
}

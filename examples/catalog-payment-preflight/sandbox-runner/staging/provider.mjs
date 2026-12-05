import { SERVICE_DISPLAY_NAMES } from "../../../../commercial-runtime/src/service-pricing.mjs";
export const OAUTH="/v1/oauth2/token";
export const INVOICES="/v2/invoicing/invoices";
const ORIGIN="https://api-m.sandbox.paypal.com";
const INVOICE_ID=/^INV2-(?:[A-Z0-9]{4}-){3}[A-Z0-9]{4}$/;
const LIMIT=128*1024;
const recurring=new Set(["monthly","monthly_pack"]);
const match=(re,v)=>typeof v==="string"&&re.test(v);

function centsMinor(x) {
  const s=x?.value;
  if(x?.currency_code!=="USD" || typeof s!=="string" || !/^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$/.test(s)) return null;
  const [d,c=""]=s.split(".");
  return Number(d)*100+Number(c.padEnd(2,"0"));
}
const toDollars = (n) => String(Math.floor(n/100))+"."+String(n%100).padStart(2,"0");
export function expectedInvoice(quote,creds) {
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
export function invoiceId(response,body) {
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
export function correctReadback(actual,wanted,id,total) {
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
export async function readJsonLimited(response) {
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
export async function onlySandbox(fetchImpl,path,method,headers,body) {
  if (!((method==="POST" && (path===OAUTH || path===INVOICES)) ||
    (method==="GET" && path.startsWith(INVOICES+"/") && match(INVOICE_ID,path.slice(INVOICES.length+1)))))
    throw Error("route denied");
  const url=ORIGIN+path;
  const response=await fetchImpl(url,{method,headers,body,redirect:"manual",signal:AbortSignal.timeout(10_000)});
  if (!response || response.redirected || (response.status>=300 && response.status<400) || (response.url && response.url!==url)) throw Error("response origin denied");
  return response;
}

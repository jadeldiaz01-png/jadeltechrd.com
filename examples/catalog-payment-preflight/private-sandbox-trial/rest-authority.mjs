import {createHash,randomUUID} from 'node:crypto';

const SHA=/^[a-f0-9]{40}$/, HEX=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVOICE=/^INV2-(?:[A-Z0-9]{4}-){3}[A-Z0-9]{4}$/;
const NS=/^jadel-catalog-invoice-sandbox-[a-z0-9]{1,32}$/;
const utc=x=>typeof x==='string' && Number.isFinite(Date.parse(x)) && new Date(x).toISOString()===x;
const match=(regex,x)=>typeof x==='string'&&regex.test(x);
const freeze=x=>Object.freeze(x);
export const MOCK_QUERY_URL='https://api.cloudflare.com/client/v4/accounts/00000000000000000000000000000000/d1/database/00000000-0000-4000-8000-000000000001/query';

const CLAIM=`INSERT INTO sandbox_stage_attempts(case_id,nonce,invoked_at)
 SELECT c.case_id,?,? FROM sandbox_stage_case c
 JOIN instrument_reservations r ON r.reservation_id=c.reservation_id AND r.quote_id=c.quote_id
    AND r.quote_version=c.quote_version AND r.amount_minor=c.upfront_minor
    AND r.currency=c.currency AND r.instrument='INVOICE'
 JOIN prototype_quotes q ON q.quote_id=c.quote_id AND q.version=c.quote_version
    AND q.status='ACCEPTED' AND q.amount_minor=c.upfront_minor AND q.currency=c.currency
 WHERE c.singleton=1 AND c.case_id=? AND c.namespace=? AND c.expected_sha=?
    AND c.quote_id=? AND c.quote_version=? AND c.quote_digest=? AND c.reservation_id=?
    AND c.approval_ref=? AND c.upfront_minor=? AND c.currency='USD' AND c.expires_at=? AND c.expires_at>?
    AND c.buyer_sha256=? AND c.seller_sha256=? AND c.client_sha256=?
    AND (SELECT COUNT(*) FROM prototype_quote_items i WHERE i.quote_id=c.quote_id AND i.quote_version=c.quote_version)=?
    AND NOT EXISTS(SELECT 1 FROM json_each(?) x WHERE NOT EXISTS(
       SELECT 1 FROM prototype_quote_items i WHERE i.quote_id=c.quote_id AND i.quote_version=c.quote_version
          AND i.quote_item_id=json_extract(x.value,'$.id') AND i.amount_minor=json_extract(x.value,'$.minor')
          AND i.currency='USD'))
    AND NOT EXISTS(SELECT 1 FROM sandbox_stage_attempts a WHERE a.case_id=c.case_id OR a.nonce=?)
 RETURNING case_id,nonce`;

const BIND=`INSERT INTO sandbox_stage_invoice_links(case_id,invoice_id)
 SELECT a.case_id,? FROM sandbox_stage_attempts a WHERE a.case_id=? AND a.nonce=?
   AND NOT EXISTS(SELECT 1 FROM sandbox_stage_invoice_links l WHERE l.case_id=a.case_id OR l.invoice_id=?)
 RETURNING case_id,invoice_id`;

const FINISH=`INSERT INTO sandbox_stage_readbacks(case_id,invoice_sha256,amount_minor,currency,line_count)
 SELECT a.case_id,?,c.upfront_minor,c.currency,? FROM sandbox_stage_case c
 JOIN sandbox_stage_attempts a ON a.case_id=c.case_id JOIN sandbox_stage_invoice_links l ON l.case_id=a.case_id
 WHERE a.case_id=? AND a.nonce=? AND l.invoice_id=? AND c.upfront_minor=? AND c.currency='USD'
   AND NOT EXISTS(SELECT 1 FROM sandbox_stage_readbacks f WHERE f.case_id=a.case_id)
 RETURNING case_id,invoice_sha256,amount_minor,currency,line_count`;

function validate(c){
  return c&&[c.case_id,c.quote_id,c.reservation_id,c.approval_ref].every(x=>match(UUID,x))
    && match(NS,c.namespace)&&match(SHA,c.approved_sha)
    && [c.quote_digest,c.recipient_sha256,c.merchant_sha256,c.client_id_sha256].every(x=>match(HEX,x))
    && utc(c.expires_at)&&Number.isSafeInteger(c.quote_version)&&c.quote_version>0
    && Number.isSafeInteger(c.upfront_minor)&&c.upfront_minor>25_000&&c.upfront_minor<=100_000_000
    && Number.isInteger(c.line_count)&&c.line_count>=1&&c.line_count<=20&&c.currency==='USD'
    && Array.isArray(c.items)&&c.items.length===c.line_count
    && c.items.every(x=>x&&match(UUID,x.id)&&Number.isSafeInteger(x.minor)&&x.minor>0&&x.minor<=c.upfront_minor)
    && new Set(c.items.map(x=>x.id)).size===c.line_count
    && c.items.reduce((sum,x)=>sum+x.minor,0)===c.upfront_minor;
}

const same=(proof,c,keys)=>proof&&keys.every(key=>proof[key]===c[key]);
const identity=['reservation_id','quote_id','quote_version','quote_digest','approved_sha','recipient_sha256'];
const closed=()=>freeze({async claimSandbox(){return {claimed:false};},
  async bindKnownInvoice(){return {bound:false};},async finalizeKnownInvoice(){return {finalized:false};}});

// Only synthetic account/UUID and no bearer authentication, even in explicit
// mock mode. The public CLI does not import this module and cannot arm REST.
export function makeMockD1RestAuthority({mode,scope,mockFetch,now=()=>Date.now()}={}){
  if(mode!=='SIMULATED_D1_HTTP_ONLY'||typeof mockFetch!=='function')return closed();
  const c=freeze(structuredClone(scope));
  if(!validate(c))return closed();
  let nonce,known,claimed=false,used=false,bindUsed=false,finishUsed=false;

  async function execute(sql,params){
    const r=await mockFetch(MOCK_QUERY_URL,{method:'POST',redirect:'error',
      headers:{Accept:'application/json','Content-Type':'application/json'},
      body:JSON.stringify({sql,params}),signal:AbortSignal.timeout(4000)});
    if(!r||r.status!==200||r.redirected===true||(r.url&&r.url!==MOCK_QUERY_URL))throw Error('D1_HTTP_UNPROVEN');
    const x=await r.json(), item=x?.result?.[0];
    if(x?.success!==true||!Array.isArray(x.errors)||x.errors.length!==0||x.result.length!==1||item?.success!==true
        ||item.meta?.served_by_primary!==true||!Array.isArray(item.results)||item.results.length>1
        ||item.meta.changes!==item.results.length)throw Error('D1_RESPONSE_UNPROVEN');
    return item.results[0]??null;
  }
  return freeze({
    async claimSandbox(p){
      if(used||!same(p,c,[...identity,'approval_ref','upfront_minor','currency'])||
          p.operation!=='SANDBOX_INVOICE_DRAFT_CREATE')return {claimed:false};
      const t=new Date(now()).toISOString();
      if(t>=c.expires_at)return {claimed:false};
      used=true; nonce=randomUUID();
      const row=await execute(CLAIM,[nonce,t,c.case_id,c.namespace,c.approved_sha,c.quote_id,c.quote_version,c.quote_digest,
        c.reservation_id,c.approval_ref,c.upfront_minor,c.expires_at,t,c.recipient_sha256,c.merchant_sha256,c.client_id_sha256,c.line_count,JSON.stringify(c.items.map(({id,minor})=>({id,minor}))),nonce]);
      if(row===null)return {claimed:false};
      if(row.case_id!==c.case_id||row.nonce!==nonce)throw Error('D1_CLAIM_PROOF_UNPROVEN');
      claimed=true;return {claimed:true};
    },
    async bindKnownInvoice(p){
      if(!claimed||bindUsed||!same(p,c,identity)||!match(INVOICE,p.invoice_id)||
        p.proof!=='SANDBOX_INVOICE_DRAFT_CREATED')return {bound:false};
      bindUsed=true;
      const id=p.invoice_id;
      const row=await execute(BIND,[id,c.case_id,nonce,id]);
      if(row===null)return {bound:false};
      if(row.case_id!==c.case_id||row.invoice_id!==id)throw Error('D1_BIND_PROOF_UNPROVEN');
      known=id;return {bound:true};
    },
    async finalizeKnownInvoice(p){
      if(!known||finishUsed||!same(p,c,[...identity,'upfront_minor','currency'])||known!==p.invoice_id||
        p.proof!=='SANDBOX_INVOICE_DRAFT_READBACK')return {finalized:false};
      finishUsed=true;
      const hash=createHash('sha256').update(known).digest('hex');
      const row=await execute(FINISH,[hash,c.line_count,c.case_id,nonce,known,c.upfront_minor]);
      if(row===null)return {finalized:false};
      if(row.case_id!==c.case_id||row.invoice_sha256!==hash||row.amount_minor!==c.upfront_minor||
        row.currency!=='USD'||row.line_count!==c.line_count)throw Error('D1_READBACK_PROOF_UNPROVEN');
      return {finalized:true};
    }
  });
}

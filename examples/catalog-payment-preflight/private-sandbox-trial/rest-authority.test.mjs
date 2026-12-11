import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION} from '../../../commercial-runtime/src/service-pricing.mjs';
import {invoiceQuoteDigest} from '../sandbox/adapter.mjs';
import {makeSandboxDraftRunner,fingerprint} from '../sandbox-runner/runner.mjs';
import {makeMockD1RestAuthority,MOCK_QUERY_URL} from './rest-authority.mjs';
const when=Date.parse('2026-12-01T10:00:00Z'), uid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const id='INV2-AAAA-BBBB-CCCC-DDDD', ORIGIN='https://api-m.sandbox.paypal.com';
const credentials={client_id:'sandbox_fixture_client_id',client_secret:'sandbox_fixture_client_secret',
  recipient:'sb-fixture1234@personal.example.com',merchant:'sb-fixture6543@business.example.com'};

async function fixture(t,fail){
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  t.after(()=>db.close());
  for(const file of ['../../catalog-payment-reservation/schema.sql','../sandbox-runner/staging/schema.sql'])
    db.exec(readFileSync(new URL(file,import.meta.url),'utf8'));
  const lines=buildCatalogQuoteItems(['support']).map((l,i)=>({line_id:uid(10+i),service_id:l.service_id,
    price_component:l.price_component,catalog_version:SERVICE_PRICING_CATALOG_VERSION,quantity:l.quantity,
    unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor}));
  const total=lines.reduce((n,l)=>n+l.line_amount_minor,0);
  const quote={quote_id:uid(1),version:1,status:'ACCEPTED',policy_status:'ALLOWED',accepted_at:'2026-11-30T10:00:00Z',
    expires_at:null,currency:'USD',total_amount_minor:total,lines};
  const scope={case_id:uid(2),namespace:'jadel-catalog-invoice-sandbox-fixture',approved_sha:'a'.repeat(40),
    quote_id:quote.quote_id,quote_version:1,quote_digest:await invoiceQuoteDigest(quote,when),reservation_id:uid(3),
    approval_ref:uid(4),expires_at:'2026-12-01T11:00:00.000Z',upfront_minor:90000,currency:'USD',line_count:1,
    items:lines.filter(l=>l.price_component==='setup').map(l=>({id:l.line_id,minor:l.line_amount_minor})),
    recipient_sha256:fingerprint(credentials.recipient),merchant_sha256:fingerprint(credentials.merchant),
    client_id_sha256:fingerprint(credentials.client_id)};
  db.prepare("INSERT INTO prototype_quotes VALUES (?,1,?,'ACCEPTED',?,'USD')").run(quote.quote_id,uid(5),scope.upfront_minor);
  for(const l of lines.filter(l=>l.price_component==='setup'))
    db.prepare("INSERT INTO prototype_quote_items VALUES (?,?,1,?,'USD')").run(l.line_id,quote.quote_id,l.line_amount_minor);
  db.prepare("INSERT INTO instrument_reservations VALUES (?,1,?,?,'INVOICE',?,'USD')").run(quote.quote_id,uid(5),scope.reservation_id,scope.upfront_minor);
  db.prepare("INSERT INTO sandbox_stage_case VALUES (1,?,?,?,?,?,?,?,?,?,?,'USD',?,?,?)")
    .run(scope.namespace,scope.case_id,scope.approved_sha,scope.quote_id,scope.quote_version,scope.quote_digest,scope.reservation_id,
      scope.approval_ref,scope.expires_at,scope.upfront_minor,scope.recipient_sha256,scope.merchant_sha256,scope.client_id_sha256);
  const {quote_id,quote_version,quote_digest,reservation_id,approved_sha,upfront_minor,currency,
    approval_ref,recipient_sha256,expires_at,merchant_sha256,client_id_sha256}=scope;
  const command={quote,reservation:{quote_id,quote_version,quote_digest,reservation_id,approved_sha,upfront_minor,currency,
    instrument:'PAYPAL_INVOICE',environment:'sandbox'},approval:{approval_ref,approved_sha,recipient_sha256,expires_at,purpose:'SANDBOX_INVOICE_DRAFT_ONLY'}};
  const http=[],pp=[];
  let draft;
  async function mockFetch(url,init){
    assert.equal(url,MOCK_QUERY_URL);assert.equal(init.method,'POST');assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,undefined);
    const {sql,params}=JSON.parse(init.body);
    http.push(sql.match(/^INSERT INTO (\w+)/)?.[1]);
    const results=db.prepare(sql).all(...params);
    if(http.length===1&&fail==='timeout')throw Error('simulated missing response after commit');
    return Response.json({success:true,errors:[],result:[{success:true,results,meta:{changes:results.length,
      served_by_primary:!(fail==='replica'&&http.length===1)}}]});
  }
  const authority=()=>makeMockD1RestAuthority({mode:'SIMULATED_D1_HTTP_ONLY',scope,mockFetch,now:()=>when});
  function runner(a=authority()){
    return makeSandboxDraftRunner({authority:a,enabled:true,reviewedSha:approved_sha,verifyBuild:()=>true,now:()=>when,
      protectedProfile:{approved_sha,recipient_sha256,merchant_sha256,client_id_sha256},loadProtectedSandboxCredentials:()=>credentials,
      fetchImpl:async(url,init)=>{
        assert.ok(url.startsWith(ORIGIN+'/'));pp.push(init.method+' '+new URL(url).pathname);
        if(url===ORIGIN+'/v1/oauth2/token')return Response.json({token_type:'Bearer',access_token:'synthetic_token_only',scope:'https://api.paypal.com/v1/invoicing:*'});
        if(init.method==='POST'&&url===ORIGIN+'/v2/invoicing/invoices'){
          draft={...JSON.parse(init.body),id,status:'DRAFT',amount:{currency_code:'USD',value:'900.00'}};
          return Response.json({id},{status:201});
        }
        if(init.method==='GET'&&url===ORIGIN+'/v2/invoicing/invoices/'+id)return Response.json(draft);
        assert.fail('unexpected operation');
      }});
  }
  const count=()=>Object.values(db.prepare(`SELECT (SELECT COUNT(*) FROM sandbox_stage_attempts) AS attempts,
    (SELECT COUNT(*) FROM sandbox_stage_invoice_links) AS links,(SELECT COUNT(*) FROM sandbox_stage_readbacks) AS receipts,
    (SELECT COUNT(*) FROM payment_matches) AS settlements`).get());
  return {runner,command,pp,http,count,scope,mockFetch};
}

test('two independent authority instances share one durable claim, provider mock draft and receipt',async t=>{
  const f=await fixture(t);
  const results=await Promise.all([f.runner().run(f.command),f.runner().run(f.command)]);
  assert.equal(results.filter(r=>r.result==='SANDBOX_DRAFT_VERIFIED').length,1,JSON.stringify(results));
  assert.equal(results.filter(r=>r.code==='ATTEMPT_NOT_CLAIMED').length,1);
  assert.deepEqual(f.pp,['POST /v1/oauth2/token','POST /v2/invoicing/invoices','GET /v2/invoicing/invoices/'+id]);
  assert.deepEqual(f.count(),[1,1,1,0]);
});
for(const failure of ['timeout','replica']){
  test('ambiguous or unproven primary claim retains hold: '+failure,async t=>{
    const f=await fixture(t,failure);const a=await f.runner().run(f.command);
    assert.equal(a.code,'CLAIM_RESULT_AMBIGUOUS');assert.deepEqual(f.pp,[]);
    assert.equal((await f.runner().run(f.command)).code,'ATTEMPT_NOT_CLAIMED');
    assert.deepEqual(f.count(),[1,0,0,0]);
  });
}
test('case mismatch and default remote closure cannot touch the provider',async t=>{
  const f=await fixture(t);
  const closed=makeMockD1RestAuthority({mode:'REMOTE',scope:f.scope,mockFetch:f.mockFetch});
  assert.equal((await f.runner(closed).run(f.command)).code,'ATTEMPT_NOT_CLAIMED');
  assert.deepEqual(f.http,[]);
  const changed=makeMockD1RestAuthority({mode:'SIMULATED_D1_HTTP_ONLY',scope:{...f.scope,case_id:uid(999)},mockFetch:f.mockFetch,now:()=>when});
  assert.equal((await f.runner(changed).run(f.command)).code,'ATTEMPT_NOT_CLAIMED');
  const changedLine=makeMockD1RestAuthority({mode:'SIMULATED_D1_HTTP_ONLY',scope:{...f.scope,items:[{id:uid(999),minor:90000}]},mockFetch:f.mockFetch,now:()=>when});
  assert.equal((await f.runner(changedLine).run(f.command)).code,'ATTEMPT_NOT_CLAIMED');
  assert.deepEqual(f.pp,[]);assert.deepEqual(f.count(),[0,0,0,0]);
});

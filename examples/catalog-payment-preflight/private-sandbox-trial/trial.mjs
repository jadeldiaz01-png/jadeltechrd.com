import {pathToFileURL,fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {makeFixtureD1Bridge} from '../../catalog-payment-reservation/d1/bridge.mjs';
import {makeSandboxDraftRunner,fingerprint} from '../sandbox-runner/runner.mjs';
import {buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION} from '../../../commercial-runtime/src/service-pricing.mjs';
import {LOCAL_MODE,openPrivateFixture} from './proxy.mjs';

const SH='a'.repeat(40), ORIGIN='https://api-m.sandbox.paypal.com', NOW=Date.parse('2026-12-01T10:00:00Z');
const FIXTURE_INVOICE='INV2-AAAA-BBBB-CCCC-DDDD';
const uid=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const profiles={client_id:'sandbox_fixture_client_id',client_secret:'sandbox_fixture_client_secret',
  recipient:'sb-fixture1234@personal.example.com',merchant:'sb-fixture6543@business.example.com'};
const paths=['../../catalog-payment-reservation/schema.sql','../../catalog-payment-reservation/d1/schema.sql'];
const splitScript=`import json,sqlite3,sys
result=[]; buf=''
with open(sys.argv[1],encoding='utf-8') as f:
 for line in f:
  buf+=line
  if sqlite3.complete_statement(buf):
   result.append(buf); buf=''
if buf.strip(): raise SystemExit('incomplete trusted SQL')
print(json.dumps(result))
`;
const closed=()=>({result:'HOLD_PRIVATE_REMOTE_DISABLED',provider_calls:0,paid:false,sent:false});

export async function runPrivateFixture(mode, {ambiguous=false}={}){
  if(mode!==LOCAL_MODE)return closed();
  const context=await openPrivateFixture({mode});
  if(context.result!=='LOCAL_D1_FIXTURE_OPEN')return closed();
  try{
    const {DB}=context;
    for(const path of paths){
      const sqlPath=fileURLToPath(new URL(path,import.meta.url));
      const statements=JSON.parse(execFileSync('python3',['-c',splitScript,sqlPath],{encoding:'utf8',timeout:5000}));
      await DB.batch(statements.map(s=>DB.prepare(s)));
    }
    const authority=await makeFixtureD1Bridge({DB,mode:'LOCAL_D1_FIXTURE',approvedSha:SH,now:()=>NOW});
    const lines=buildCatalogQuoteItems(['support']).map((l,i)=>({
      line_id:uid(i+101),service_id:l.service_id,price_component:l.price_component,catalog_version:SERVICE_PRICING_CATALOG_VERSION,
      quantity:l.quantity,unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor
    }));
    const quote={quote_id:uid(1),version:1,status:'ACCEPTED',policy_status:'ALLOWED',accepted_at:'2026-11-30T10:00:00Z',
      expires_at:null,currency:'USD',total_amount_minor:lines.reduce((sum,l)=>sum+l.line_amount_minor,0),lines};
    let approval={approval_ref:uid(21),approved_sha:SH,expires_at:'2026-12-01T11:00:00.000Z',recipient_sha256:fingerprint(profiles.recipient)};
    if((await authority.seedAcceptedFixture({quote,project_id:uid(11)})).status!=='FIXTURE_QUOTE_SEEDED' ||
      (await authority.holdQuote({quote,instrument:'INVOICE',approval})).status!=='FIXTURE_INSTRUMENT_HELD') throw Error('FIXTURE_RESERVATION_FAILED');
    const {state,approval_ref,expires_at,recipient_sha256,...reservation}=await authority.loadReservation({quote_id:quote.quote_id,quote_version:1});
    if(state!=='RESERVED'||approval_ref!==approval.approval_ref||expires_at!==approval.expires_at||recipient_sha256!==approval.recipient_sha256)
      throw Error('FIXTURE_RESERVATION_MISMATCH');
    approval={...approval,purpose:'SANDBOX_INVOICE_DRAFT_ONLY'};
    let draft;
    const methods=[];
    const fetchImpl=async (url,init)=>{
      if(init.method==='POST'&&url===ORIGIN+'/v1/oauth2/token'){
        methods.push('OAUTH');return Response.json({access_token:'synthetic_token_no_egress',token_type:'Bearer',scope:'https://api.paypal.com/v1/invoicing:*'});
      }
      if(init.method==='POST'&&url===ORIGIN+'/v2/invoicing/invoices'&&!draft){
        methods.push('DRAFT');
        const p=JSON.parse(init.body),cents=reservation.upfront_minor;
        draft={...p,id:FIXTURE_INVOICE,status:'DRAFT',amount:{currency_code:'USD',value:(cents/100).toFixed(2)}};
        if(ambiguous)throw Error('FIXTURE_TRANSPORT_AMBIGUOUS');
        return Response.json({href:url+'/'+FIXTURE_INVOICE},{status:201});
      }
      if(init.method==='GET'&&url===ORIGIN+'/v2/invoicing/invoices/'+FIXTURE_INVOICE&&draft){
        methods.push('READBACK');return Response.json(draft);
      }
      throw Error('FIXTURE_UNEXPECTED_MOCK_OPERATION');
    };
    // This SHA and credential fixture can never authorize an external action.
    const runner=makeSandboxDraftRunner({authority,enabled:true,reviewedSha:SH,verifyBuild:()=>true,now:()=>NOW,fetchImpl,
      protectedProfile:{approved_sha:SH,recipient_sha256:approval.recipient_sha256,
        merchant_sha256:fingerprint(profiles.merchant),client_id_sha256:fingerprint(profiles.client_id)},
      loadProtectedSandboxCredentials:()=>profiles});
    const command={quote,reservation,approval}, first=await runner.run(command), second=await runner.run(command);
    const counts=await DB.withSession('first-primary').prepare(`SELECT
       (SELECT COUNT(*) FROM d1_fixture_attempts) AS attempts,
       (SELECT COUNT(*) FROM d1_fixture_readbacks) AS readbacks,
       (SELECT COUNT(*) FROM payment_matches) AS settlements`).first();
    const pass=second.code==='ATTEMPT_NOT_CLAIMED'&&counts.attempts===1&&counts.settlements===0&&
      (ambiguous ? first.code==='DRAFT_CREATE_AMBIGUOUS'&&counts.readbacks===0&&methods.join(',')==='OAUTH,DRAFT'
                 : first.result==='SANDBOX_DRAFT_VERIFIED'&&counts.readbacks===1&&methods.join(',')==='OAUTH,DRAFT,READBACK');
    if(!pass) throw Error('FIXTURE_DURABLE_INVARIANT_FAILED:'+first.code+':'+second.code);
    return {result:ambiguous?'LOCAL_SIMULATED_HOLD_RETAINED':'LOCAL_SIMULATED_DRAFT_VERIFIED',
      provider_calls:0,mock_steps:methods,attempts:counts.attempts,readbacks:counts.readbacks,payments:counts.settlements,paid:false,sent:false};
  }finally{await context.dispose();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  let result;
  try{
    const args=process.argv.slice(2);
    result=args.length===1&&args[0]==='--offline-fixture'?await runPrivateFixture(LOCAL_MODE):closed();
  }catch{
    result={result:'HOLD_LOCAL_FIXTURE_NOT_VERIFIED',provider_calls:0,paid:false,sent:false};
  }
  console.log(JSON.stringify(result));
  if(!result.result.startsWith('LOCAL_SIMULATED_'))process.exitCode=2;
}

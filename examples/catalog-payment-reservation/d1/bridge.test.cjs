const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const assert = require("node:assert/strict");

const root = resolve(__dirname,"../../..");
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const uuid = (i) => "00000000-0000-4000-8000-"+String(i).padStart(12,"0");
const ID_A = "INV2-AAAA-BBBB-CCCC-DDDD";
const ID_B = "INV2-TEST-TEST-TEST-0001";
const recipient = require("node:crypto").createHash("sha256").update("sb-fixture1234@personal.example.com").digest("hex");
const digestOther = "b".repeat(64);
const approved = (n) => ({approval_ref:uuid(300+n), approved_sha:SHA,
  expires_at:"2026-12-02T10:00:00.000Z",recipient_sha256:recipient});

function loadStatements(path){
  const source = readFileSync(path,"utf-8");
  const python = spawnSync("python3",["-c",`
import json,sqlite3,sys
source=sys.stdin.read()
out=[]
record=''
for line in source.splitlines(keepends=True):
 record+=line
 if sqlite3.complete_statement(record):
  out.append(record)
  record=''
if record.strip(): raise ValueError("TRAILING_SQL")
if record: out[-1]+=record
assert ''.join(out)==source
print(json.dumps(out))
`],{input:source,encoding:"utf-8"});
  assert.equal(python.status,0,python.stderr);
  const statements = JSON.parse(python.stdout);
  assert.equal(statements.join(""),source);
  return statements;
}

test("actual Cloudflare D1 binding: atomic fixture hold, claim, binding and readback",async t=>{
  assert.equal(require("wrangler/package.json").version,"4.127.1");
  assert.equal(require("miniflare/package.json").version,"5.20260828.0-alpha");
  assert.equal(require("workerd/package.json").version,"1.20260828.1");
  const {buildCatalogQuoteItems,SERVICE_PRICING_CATALOG_VERSION} = await import(resolve(root,"commercial-runtime/src/service-pricing.mjs"));
  const modules = [resolve(__dirname,"worker-fixture.mjs"),resolve(__dirname,"bridge.mjs"),
    resolve(root,"examples/catalog-payment-preflight/contract.mjs"),
    resolve(root,"examples/catalog-payment-preflight/sandbox/adapter.mjs"),
    resolve(root,"commercial-runtime/src/service-pricing.mjs"),
  ].map(path=>({type:"ESModule",path,contents:readFileSync(path,"utf8")}));
  const mf = new Miniflare(convertV4MiniflareOptions({workers:[{name:"fixture-d1-bridge",
    modules,modulesRoot:root,
    compatibilityDate:"2026-08-31",d1Databases:{DB:"0eeed485-ef35-443d-9d3f-a871b9636797"}}]}));
  t.after(()=>mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.batch([...loadStatements(resolve(__dirname,"../schema.sql")),...loadStatements(resolve(__dirname,"schema.sql"))].map(s=>db.prepare(s)));
  const invoke = async (op,body) => {
    const r = await mf.dispatchFetch("http://fixture.invalid/"+op,{method:"POST",
      headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    assert.equal(r.status,200,await r.clone().text());
    return r.json();
  };
  const books = async (r) => {
    const s = db.withSession("first-primary");
    const f = (sql,...bindings) => s.prepare(sql).bind(...bindings).first();
    const row = await f(`SELECT
      (SELECT count(*) FROM instrument_reservations WHERE reservation_id=?) AS held,
      (SELECT count(*) FROM d1_fixture_attempts WHERE reservation_id=?) AS claimed,
      (SELECT count(*) FROM d1_fixture_invoice_links WHERE reservation_id=?) AS bound,
      (SELECT count(*) FROM d1_fixture_readbacks WHERE reservation_id=?) AS readback,
      (SELECT count(*) FROM payment_matches) AS paid`,r,r,r,r);
    return {...row};
  };
  const offer = (n) => {
    const lines = buildCatalogQuoteItems(["support","social"]).map((l,i)=>({
      line_id:uuid(1000+n*20+i),service_id:l.service_id,price_component:l.price_component,
      catalog_version:SERVICE_PRICING_CATALOG_VERSION,quantity:l.quantity,
      unit_amount_minor:l.unit_amount_minor,line_amount_minor:l.quantity*l.unit_amount_minor,
    }));
    return {quote_id:uuid(n),version:1,status:"ACCEPTED",policy_status:"ALLOWED",
      accepted_at:"2026-11-30T10:00:00Z",expires_at:null,currency:"USD",lines,
      total_amount_minor:lines.reduce((sum,l)=>sum+l.line_amount_minor,0)};
  };
  const seed = async (n) => {
    const q=offer(n);
    assert.equal((await invoke("seedAcceptedFixture",{quote:q,project_id:uuid(100+n)})).status,"FIXTURE_QUOTE_SEEDED");
    return q;
  };
  const key = (quote) => ({quote_id:quote.quote_id,quote_version:quote.version});
  const hold = (quote, p, instrument="INVOICE") => invoke("holdQuote",{quote,instrument,approval:p});
  const load = (q) => invoke("loadReservation",key(q));
  const base = (r) => ({reservation_id:r.reservation_id,quote_id:r.quote_id,quote_version:r.quote_version,
    quote_digest:r.quote_digest,approved_sha:r.approved_sha,recipient_sha256:r.recipient_sha256});
  const claim = (r, extra={}) => invoke("claimSandbox",{...base(r),approval_ref:r.approval_ref,upfront_minor:r.upfront_minor,
    currency:"USD",operation:"SANDBOX_INVOICE_DRAFT_CREATE",...extra});
  const bind = (r,id,extra={}) => invoke("bindKnownInvoice",{...base(r),invoice_id:id,proof:"SANDBOX_INVOICE_DRAFT_CREATED",...extra});
  const finalize = (r,id,extra={}) => invoke("finalizeKnownInvoice",{...base(r),invoice_id:id,currency:"USD",upfront_minor:r.upfront_minor,
    proof:"SANDBOX_INVOICE_DRAFT_READBACK",...extra});

  await t.test("checkout and invoice can never reserve the same quote; authoritative first-primary recovery",async()=>{
    const q=await seed(1);
    const outcomes=await Promise.all([hold(q,approved(1)),hold(q,null,"CHECKOUT")]);
    assert.equal(outcomes.filter(x=>x.status==="FIXTURE_INSTRUMENT_HELD").length,1);
    assert.equal(outcomes.filter(x=>x.status==="HOLD").length,1);
    const rows=await db.withSession("first-primary").prepare("SELECT instrument FROM instrument_reservations WHERE quote_id=?").bind(q.quote_id).all();
    assert.equal(rows.results.length,1);
    if (outcomes[0].status==="HOLD") assert.equal(await load(q),null);
    else assert.equal((await load(q)).reservation_id,outcomes[0].reservation_id);
    assert.equal((await hold(q,approved(1))).status,"HOLD");
  });
  await t.test("failure after hold write rolls back the whole batch",async()=>{
    const q=await seed(2), another=await seed(3), approval=approved(2);
    assert.equal((await hold(q,approval)).status,"FIXTURE_INSTRUMENT_HELD");
    const original=await load(q);
    assert.equal((await hold(another,approval)).code,"D1_RESULT_UNCERTAIN_MANUAL_READBACK_ONLY");
    assert.equal(await load(another),null);
    const none=await db.withSession("first-primary").prepare("SELECT count(*) AS n FROM instrument_reservations WHERE quote_id=?").bind(another.quote_id).first();
    assert.equal(none.n,0);
    assert.deepEqual(await load(q),original);
    assert.deepEqual(await books(original.reservation_id),{held:1,claimed:0,bound:0,readback:0,paid:0});
  });
  await t.test("approval, digest, SHA, buyer hash and amount exact; only one concurrent claim; timeout remains held",async()=>{
    const q=await seed(4);
    assert.equal((await hold(q,{...approved(4),expires_at:"2026-12-01T09:00:00.000Z"})).status,"HOLD");
    assert.equal((await hold({...q,lines:[]},approved(4))).status,"HOLD");
    assert.equal((await hold(q,approved(4))).status,"FIXTURE_INSTRUMENT_HELD");
    const r=await load(q);
    assert.equal(r.currency,"USD");
    for(const variant of [{quote_digest:digestOther},{approved_sha:OTHER_SHA},{recipient_sha256:digestOther},
      {approval_ref:uuid(1)},{upfront_minor:r.upfront_minor-1},{currency:"EUR"},{quote_version:2}])
      assert.deepEqual(await claim(r,variant),{claimed:false});
    const pair=await Promise.all([claim(r),claim(r)]);
    assert.equal(pair.filter(x=>x.claimed).length,1);
    // Model loss of the successful response; do not reissue or reopen the hold.
    assert.deepEqual(await claim(r),{claimed:false});
    assert.deepEqual(await finalize(r,ID_A),{finalized:false});
    assert.equal((await hold(q,null,"CHECKOUT")).status,"HOLD");
    assert.deepEqual(await books(r.reservation_id),{held:1,claimed:1,bound:0,readback:0,paid:0});
  });
  await t.test("draft ID is bound before readback and cannot be remapped to a second hold",async()=>{
    const q=await seed(5), other=await seed(6);
    await hold(q,approved(5)); await hold(other,approved(6));
    const r=await load(q), second=await load(other);
    assert.deepEqual(await bind(r,ID_A),{bound:false});
    assert.deepEqual(await finalize(r,ID_A),{finalized:false});
    assert.deepEqual(await claim(r),{claimed:true});
    assert.deepEqual(await claim(second),{claimed:true});
    assert.deepEqual(await bind(r,ID_A,{approved_sha:OTHER_SHA}),{bound:false});
    assert.deepEqual(await bind(r,ID_A),{bound:true});
    assert.deepEqual(await bind(second,ID_A),{bound:false});
    assert.deepEqual(await bind(r,ID_B),{bound:false});
    assert.deepEqual(await finalize(r,ID_B),{finalized:false});
    assert.deepEqual(await finalize(r,ID_A,{upfront_minor:r.upfront_minor-1}),{finalized:false});
    assert.deepEqual(await finalize(r,ID_A,{currency:"EUR"}),{finalized:false});
    assert.deepEqual(await finalize(r,ID_A,{recipient_sha256:digestOther}),{finalized:false});
    assert.deepEqual(await finalize(r,ID_A,{proof:"SANDBOX_INVOICE_DRAFT_CREATED"}),{finalized:false});
    assert.deepEqual(await finalize(second,ID_A),{finalized:false});
    const pair=await Promise.all([finalize(r,ID_A),finalize(r,ID_A)]);
    assert.equal(pair.filter(x=>x.finalized).length,1);
    assert.deepEqual(await books(r.reservation_id),{held:1,claimed:1,bound:1,readback:1,paid:0});
    assert.deepEqual(await books(second.reservation_id),{held:1,claimed:1,bound:0,readback:0,paid:0});
  });
});

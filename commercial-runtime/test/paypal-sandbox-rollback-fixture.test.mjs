import test from "node:test";
import assert from "node:assert/strict";
import worker from "../rollback-rehearsal/worker.mjs";

const req = (path, method="GET") => new Request("https://rollback-fixture.example" + path,{method});
const db={prepare(sql){assert.equal(sql,"SELECT 1 AS ready");return {async first(){return {ready:1};}};}};

test("A and B report identical payment-off and read-only D1 health", async()=>{
  for(const marker of ["A","B","A"]){
    const r=await worker.fetch(req("/health"),{REHEARSAL_MARKER:marker,REHEARSAL_DB:db});
    assert.equal(r.status,200);
    assert.deepEqual(await r.json(),{status:"ok",marker,d1:"read_ok",payments:"disabled"});
  }
});

test("fixture has no mutation routes or remote payment dependency",async()=>{
  const neverRead={prepare(){assert.fail("Unexpected database operation");}};
  for(const [path,method] of [["/api/v1/paypal/webhooks","POST"],["/api/v1/orders","GET"],["/health","POST"]]){
    const r=await worker.fetch(req(path,method),{REHEARSAL_MARKER:"A",REHEARSAL_DB:neverRead});
    assert.equal(r.status,404);
  }
});

test("unknown version marker or unavailable D1 fails the health check",async()=>{
  assert.equal((await worker.fetch(req("/health"),{REHEARSAL_MARKER:"C",REHEARSAL_DB:db})).status,503);
  assert.equal((await worker.fetch(req("/health"),{REHEARSAL_MARKER:"B",REHEARSAL_DB:{prepare(){throw Error("Unavailable");}}})).status,503);
});

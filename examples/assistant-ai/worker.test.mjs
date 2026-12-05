import test from "node:test";
import assert from "node:assert/strict";
import realEntry, { buildExample, MODEL } from "./worker.mjs";
const SHA = "a".repeat(40);
const good = (intent) => ({choices:[{finish_reason:"stop",message:{content:JSON.stringify({intent})}}]});
const post = (input, path="/classify", headers={"content-type":"application/json"}) =>
  new Request("https://catalog-demo.invalid"+path,{method:"POST",headers,body:JSON.stringify(input)});
const env = (run, opts={}) => ({AI:{run},CATALOG_AI_APPROVED_SHA:SHA,CATALOG_AI_ENABLED:"true",...opts});
const result = async (entry, request, bindings) => {
  const r = await entry.fetch(request, bindings);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"),"no-store");
  assert.equal(r.headers.has("access-control-allow-origin"),false);
  return r.json();
};
const allowed = buildExample({approvedBuildSha:SHA,timeoutMs:30});
test("as-shipped entry is off even with a caller-supplied valid approval and binding", async () => {
  let calls=0;
  assert.deepEqual(await result(realEntry,post({sample_id:"es-flow"}),env(() => ++calls)),{intent:"guide"});
  assert.equal(calls,0);
});
test("approved wired doubles receive controlled English and Spanish phrases only",async () => {
  for (const [sample_id,expected,word] of [["es-flow","blueprint","consultas"],["en-quote","request","proposal"]]) {
    let calls=0;
    const r=await result(allowed,post({sample_id}),env((model,request) => {
      calls++;
      assert.equal(model,MODEL);
      assert.equal(request.messages.length,2);
      assert.match(request.messages[1].content,new RegExp(word));
      assert.equal(request.max_completion_tokens,32);
      assert.equal(request.store,false);
      assert.equal(request.response_format.json_schema.strict,true);
      assert.equal(Object.hasOwn(request,"tools"),false);
      return good(expected);
    }));
    assert.deepEqual(r,{intent:expected});
    assert.equal(calls,1);
  }
});
test("wrong SHA, disabled or missing provider cannot classify",async () => {
  let calls=0;const run=() => ++calls;
  for(const e of [env(run,{CATALOG_AI_APPROVED_SHA:"b".repeat(40)}),env(run,{CATALOG_AI_ENABLED:"false"}),{}])
    assert.deepEqual(await result(allowed,post({sample_id:"es-flow"}),e),{intent:"guide"});
  assert.equal(calls,0);
});
test("unapproved bodies, routes, methods and PII never reach the model",async () => {
  let calls=0;
  for(const r of [
    post({sample_id:"unknown"}),
    post({sample_id:"toString"}),
    post({sample_id:"es-flow",email:"fixture@example.invalid"}),
    post({text:"fixture@example.invalid"}),
    post({sample_id:"x".repeat(200)}),
    post({sample_id:"en-flow"},"/other"),
    post({sample_id:"en-flow"},"/classify",{"content-type":"text/plain"}),
    new Request("https://catalog-demo.invalid/classify"),
    new Request("https://catalog-demo.invalid/classify",{method:"POST",headers:{"content-type":"application/json"},body:"{"})])
    assert.deepEqual(await result(allowed,r,env(() => ++calls)),{intent:"guide"});
  assert.equal(calls,0);
});
test("provider failure, timeout, impossible intents, free text and extra fields fail closed",async () => {
  for(const run of [
    () => {throw new Error("unavailable")},
    () => Promise.reject(new Error("offline")),
    () => new Promise(() => {}),
    () => good("charge"),
    () => ({choices:[{finish_reason:"length",message:{content:'{"intent":"services"}'}}]}),
    () => ({choices:[{finish_reason:"stop",message:{content:'{"intent":"services","text":"forbidden"}'}}]}),
    () => ({choices:[{finish_reason:"stop",message:{content:"AI-generated text"}}]}),
    () => ({choices:[{finish_reason:"stop",message:{content:'{"intent":"guide","intent":"services"}'}}]}),
    () => ({choices:[{finish_reason:"stop",message:{content:'{"intent":"services"}',tool_calls:[]}}]}),
    () => ({choices:[{},{}]})])
    assert.deepEqual(await result(allowed,post({sample_id:"es-flow"}),env(run)),{intent:"guide"});
});

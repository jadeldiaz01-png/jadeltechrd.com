import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openPrivateFixture,LOCAL_MODE} from './proxy.mjs';
import {runPrivateFixture} from './trial.mjs';
const cli=fileURLToPath(new URL('./trial.mjs',import.meta.url));
test('public entrypoint defaults closed and refuses remote even if requested explicitly',()=>{
  for(const args of [[],['--remote'],['--offline-fixture','--remote']]){
    const r=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:5000});
    assert.equal(r.status,2);assert.equal(JSON.parse(r.stdout).result,'HOLD_PRIVATE_REMOTE_DISABLED');
  }
});
test('proxy API stays closed by default and cannot be armed by caller configuration',async ()=>{
  assert.deepEqual(await openPrivateFixture(),{result:'HOLD_REMOTE_PROXY_NOT_AUTHORIZED'});
  assert.deepEqual(await openPrivateFixture({mode:'REMOTE',remoteBindings:true}),{result:'HOLD_REMOTE_PROXY_NOT_AUTHORIZED'});
});
test('actual CLI on local Wrangler D1 makes a single mocked draft and no payment',()=>{
  const r=spawnSync(process.execPath,[cli,'--offline-fixture'],{encoding:'utf8',timeout:25000});
  assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{
    result:'LOCAL_SIMULATED_DRAFT_VERIFIED',provider_calls:0,mock_steps:['OAUTH','DRAFT','READBACK'],
    attempts:1,readbacks:1,payments:0,paid:false,sent:false
  });
});
test('ambiguous mock create holds the D1 claim and never tries a second POST',async()=>{
  assert.deepEqual(await runPrivateFixture(LOCAL_MODE,{ambiguous:true}),{
    result:'LOCAL_SIMULATED_HOLD_RETAINED',provider_calls:0,mock_steps:['OAUTH','DRAFT'],
    attempts:1,readbacks:0,payments:0,paid:false,sent:false
  });
});

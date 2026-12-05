import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runSyntheticContract, serviceIds } from '../examples/service-pilots/checks.mjs';
import { examples } from '../examples/service-pilots/fixtures.mjs';
const fixture = (service, patch = {}) => ({...examples[service],scope:'SYNTHETIC_ONLY',...patch});

test('offline contract coverage matches the catalog except the separate Dashboards pilot', () => {
  const url=new URL('../agent-services.json', import.meta.url);
  const ids=JSON.parse(readFileSync(url)).services.map(x=>x.id).filter(x=>x!=='analytics').sort();
  assert.deepEqual(serviceIds,ids);
});
const cases = {
  architecture:[{reviewMinutes:13}, 'DISCOVERY_INCOMPLETE', { estimatedMinutesAfterReview:120 }],
  support:[{ticketTenant:'demo-b'}, 'TENANT_MISMATCH', { route:'HUMAN_ESCALATION' }],
  sales:[{contactPermission:'true'}, 'CONTACT_OR_CRM_POLICY', { score:86 }],
  social:[{asOf:'2026-12-06T11:00:00Z'}, 'STALE_OR_INVALID_SIGNAL', { viewsPerHour:300 }],
  cineforge:[{audio:'none'}, 'DELIVERY_QC_METADATA', { publish:'DISABLED' }],
  meta:[{scopes:['pages_read_engagement','pages_manage_posts']}, 'SCOPE_NOT_READ_ONLY', { appReview:'NOT_VERIFIED' }],
  revenue:[{ledgerStatus:'RECEIVED'}, 'SETTLEMENT_NOT_MATCHED', { contributionMinor:21120 }],
  quant:[{testStart:'2026-10-15T00:00:00Z'}, 'OVERLAP_OR_INVALID_SPLIT', { orderExecution:'DISABLED' }],
  governance:[{reviewer:'demo-author'}, 'NO_INDEPENDENT_REVIEW', { productionApproved:false }],
  multiagent:[{action:'publish'}, 'ACTION_NOT_ALLOWLISTED', { execution:'PLAN_ONLY' }]
};
for (const [service,[bad, reason, expected]] of Object.entries(cases)) {
  test(service+' runs only the synthetic contract and rejects unsafe inputs', () => {
    const good=runSyntheticContract(service,fixture(service));
    assert.equal(good.status,'PASS_OFFLINE');
    assert.equal(good.productionAuthorized,false);
    assert.equal(good.externalActions,0);
    for(const [k,v] of Object.entries(expected)) assert.equal(good.output[k],v);
    const denied=runSyntheticContract(service,fixture(service,bad));
    assert.equal(denied.status,'BLOCKED');
    assert.equal(denied.reason,reason);
    assert.equal(denied.output,undefined);
    assert.equal(runSyntheticContract(service,fixture(service,{scope:'PRODUCTION'})).status,'BLOCKED');
  });
}
test('negative values, conflicting evidence, and unsupported scopes remain blocked',()=> {
  assert.equal(runSyntheticContract('revenue',fixture('revenue',{feeMinor:-1})).reason,'COST_OR_AMOUNT_UNKNOWN');
  assert.equal(runSyntheticContract('meta',fixture('meta',{page:'demo-other'})).reason,'UNAPPROVED_PAGE');
  assert.equal(runSyntheticContract('multiagent',fixture('multiagent',{hops:3})).reason,'BUDGET_OR_HOP_LIMIT');
  assert.equal(runSyntheticContract('governance',fixture('governance',{testedSha:'c'.repeat(40)})).reason,'EVIDENCE_NOT_BOUND_TO_REVISION');
  assert.equal(runSyntheticContract('quant',fixture('quant',{mode:'LIVE'})).reason,'LIVE_CAPITAL_FORBIDDEN');
  assert.equal(runSyntheticContract('__proto__',{}).reason,'UNKNOWN_SERVICE');
});
test('command produces deterministic synthetic evidence with no effects',()=> {
  const filename=new URL('../examples/service-pilots/run.mjs',import.meta.url);
  const run=()=>execFileSync(process.execPath,[filename.pathname],{encoding:'utf8'});
  const a=run(); assert.equal(run(),a);
  const report=JSON.parse(a);
  assert.equal(report.evidence,'OFFLINE_CONTRACT_ONLY');
  assert.equal(report.summary.length,10);
  assert.ok(report.summary.every(row=>row.externalActions===0 && row.productionAuthorized===false));
});

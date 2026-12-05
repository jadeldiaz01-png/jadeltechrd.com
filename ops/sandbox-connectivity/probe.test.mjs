import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { probe } from './probe.mjs';

const env = {
  JTD_SANDBOX_PAYPAL_CLIENT_ID: 'synthetic-client',
  JTD_SANDBOX_PAYPAL_CLIENT_SECRET: 'synthetic-secret',
  JTD_SANDBOX_D1_READ_TOKEN: 'synthetic-d1-token',
  JTD_SANDBOX_CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  JTD_SANDBOX_D1_DATABASE_ID: '12345678-1234-1234-1234-123456789abc'
};
const targetHash = createHash('sha256').update('0123456789abcdef0123456789abcdef/12345678-1234-1234-1234-123456789abc').digest('hex');
const argv = ['--sandbox-read-only'];
const json = (body, status = 200) => Response.json(body, {status});
const query = (ack = 1, rows_written = 0) =>
  json({success:true,result:[{success:true,results:[{sandbox_readonly_ok:ack}], meta:{rows_written}}]});

test('no network unless mode and all sandbox credentials are present', async () => {
  const request = async () => assert.fail('unexpected network');
  assert.equal((await probe({argv:[],env,request})).status,'HOLD_EXPLICIT_MODE_REQUIRED');
  assert.equal((await probe({argv,env:{PAYPAL_CLIENT_SECRET:'ignored-live-alias'},request})).missing.length,3);
});

test('CLI default rejects other D1 accounts and databases before networking', async () => {
  const request = async () => assert.fail('unexpected network');
  assert.equal((await probe({argv,env,request})).status,'HOLD_SANDBOX_D1_TARGET_UNVERIFIED');
  const changed = {...env, JTD_SANDBOX_D1_DATABASE_ID: '99999999-1111-2222-3333-123456789abc'};
  assert.equal((await probe({argv,env:changed,targetHash,request})).status,'HOLD_SANDBOX_D1_TARGET_UNVERIFIED');
});

test('only fixed Sandbox calls; no credentials or invoice contents in output', async () => {
  const calls = new Set();
  const request = async (url, options) => {
    assert.equal(options.redirect,'error');
    assert.equal(calls.has(url),false);
    calls.add(url);
    if (url.endsWith('/v1/oauth2/token')) {
      assert.equal(new URL(url).hostname,'api-m.sandbox.paypal.com');
      assert.equal(options.method,'POST');
      assert.equal(options.body,'grant_type=client_credentials');
      return json({access_token:'sensitive-fixture-token',token_type:'Bearer'});
    }
    if (url.includes('/v2/invoicing/invoices?')) {
      assert.equal(new URL(url).hostname,'api-m.sandbox.paypal.com');
      assert.equal(options.method,'GET');
      assert.equal(options.headers.Authorization,'Bearer sensitive-fixture-token');
      return json({items:[{id:'sensitive-fixture-invoice'}]});
    }
    assert.equal(new URL(url).hostname,'api.cloudflare.com');
    assert.match(url,/\/0123456789abcdef0123456789abcdef\/d1\/database\/12345678-1234-1234-1234-123456789abc\/query$/);
    assert.equal(options.method,'POST');
    assert.deepEqual(JSON.parse(options.body),{sql:'SELECT 1 AS sandbox_readonly_ok;'});
    return query();
  };
  const result = await probe({argv,env,targetHash,request});
  assert.equal(calls.size,3);
  assert.equal(result.status,'PASS_READ_ONLY');
  assert.doesNotMatch(JSON.stringify(result),/sensitive|synthetic/);
});

test('does not treat OAuth success as Invoicing access', async () => {
  const result = await probe({argv,env,targetHash,request:async url => url.includes('oauth2')
    ? json({access_token:'synthetic-oauth',token_type:'Bearer'})
    : url.includes('invoicing') ? json({message:'private-fixture'},403) : query()});
  assert.equal(result.status,'HOLD_CONNECTIVITY');
  assert.equal(result.paypalSandbox.http,403);
  assert.equal(result.isolatedD1.result,'PASS');
  assert.doesNotMatch(JSON.stringify(result),/private-fixture/);
});

test('does not follow redirects, retry, or accept bad D1 acknowledgments', async () => {
  const calls = [];
  const result = await probe({argv,env,targetHash,request:async (url,options) => {
    calls.push(url);
    assert.equal(options.redirect,'error');
    if (url.includes('oauth2')) throw new Error('private transport details');
    return query(1,1);
  }});
  assert.equal(calls.length,2);
  assert.equal(result.status,'HOLD_CONNECTIVITY');
  assert.equal(result.isolatedD1.result,'UNVERIFIED_RESPONSE');
  assert.doesNotMatch(JSON.stringify(result),/private transport details/);
});

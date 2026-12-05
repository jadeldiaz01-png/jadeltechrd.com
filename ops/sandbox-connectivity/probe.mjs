import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const PAYPAL = 'https://api-m.sandbox.paypal.com';
const SANDBOX_TARGET_SHA256 = 'c6992795944240fe54f975453364be2bac48f960e8c4e2ee5dfa6419eb60d9ec';
const ENV_KEYS = ['JTD_SANDBOX_PAYPAL_CLIENT_ID', 'JTD_SANDBOX_PAYPAL_CLIENT_SECRET', 'JTD_SANDBOX_D1_READ_TOKEN'];

export async function probe({ argv, env, request = fetch, targetHash = SANDBOX_TARGET_SHA256 }) {
  if (argv.length !== 1 || argv[0] !== '--sandbox-read-only') return { status: 'HOLD_EXPLICIT_MODE_REQUIRED' };
  const missing = ENV_KEYS.filter(key => typeof env[key] !== 'string' || !/^[!-~]{8,512}$/.test(env[key]));
  if (missing.length) return { status: 'HOLD_MISSING_SANDBOX_CREDENTIALS', missing };

  const account = env.JTD_SANDBOX_CF_ACCOUNT_ID;
  const database = env.JTD_SANDBOX_D1_DATABASE_ID;
  if (!/^[0-9a-f]{32}$/.test(account ?? '') ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(database ?? '') ||
      createHash('sha256').update(account + '/' + database).digest('hex') !== targetHash) {
    return { status: 'HOLD_SANDBOX_D1_TARGET_UNVERIFIED' };
  }
  const d1Url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/d1/database/' + database + '/query';

  const [id, secret, d1Token] = ENV_KEYS.map(key => env[key]);
  const call = (url, options) => request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(8000) });

  async function paypal() {
    let phase = 'OAUTH';
    try {
      const response = await call(PAYPAL + '/v1/oauth2/token', {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials'
      });
      if (response.status !== 200) return { phase, http: response.status };
      const auth = await response.json();
      if (typeof auth?.access_token !== 'string' || !/^[!-~]{8,8192}$/.test(auth.access_token) ||
          String(auth?.token_type).toLowerCase() !== 'bearer') return { phase, result: 'INVALID_RESPONSE' };
      phase = 'INVOICING_READ';
      const invoices = await call(PAYPAL + '/v2/invoicing/invoices?page=1&page_size=1&total_required=false', {
        method: 'GET', headers: { Authorization: 'Bearer ' + auth.access_token, Accept: 'application/json' }
      });
      // No invoice IDs, balances, or contents are read by this process or reported.
      await invoices.body?.cancel();
      if (invoices.status !== 200 || !invoices.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        return { phase, http: invoices.status, result: 'UNVERIFIED_RESPONSE' };
      }
      return { phase, http: 200, result: 'PASS' };
    } catch {
      return { phase, result: 'TRANSPORT_OR_RESPONSE_ERROR' };
    }
  }

  async function d1() {
    try {
      // The D1 API uses HTTP POST for this single, fixed read-only SELECT.
      const response = await call(d1Url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + d1Token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS sandbox_readonly_ok;' })
      });
      if (response.status !== 200) return { http: response.status };
      const envelope = await response.json();
      const statement = envelope?.result?.[0];
      if (envelope?.success !== true || envelope?.result?.length !== 1 ||
          statement?.success !== true || statement?.results?.length !== 1 ||
          statement.results[0]?.sandbox_readonly_ok !== 1 ||
          (statement.meta?.rows_written !== undefined && statement.meta.rows_written !== 0)) {
        return { http: 200, result: 'UNVERIFIED_RESPONSE' };
      }
      return { http: 200, result: 'PASS' };
    } catch {
      return { result: 'TRANSPORT_OR_RESPONSE_ERROR' };
    }
  }

  const [paypalSandbox, isolatedD1] = await Promise.all([paypal(), d1()]);
  return {
    status: paypalSandbox.result === 'PASS' && isolatedD1.result === 'PASS' ? 'PASS_READ_ONLY' : 'HOLD_CONNECTIVITY',
    paypalSandbox, isolatedD1
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await probe({ argv: process.argv.slice(2), env: process.env });
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'PASS_READ_ONLY' ? 0 : 1;
}

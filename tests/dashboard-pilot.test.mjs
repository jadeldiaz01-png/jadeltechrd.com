import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot } from '../examples/dashboard-pilot/dashboard.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const get = () => JSON.parse(readFileSync(new URL('../examples/dashboard-pilot/synthetic.json', import.meta.url)));
const opts = { tenant:'demo-a', from:'2026-12-01T00:00:00Z', until:'2026-12-04T00:00:00Z', asOf:'2026-12-04T12:00:00Z' };
test('five KPI totals, boundary exclusion and deduplication agree with independent fixture counts', () => {
  const s = buildSnapshot(get(), opts);
  assert.deepEqual(s.kpis, { leads:4, qualified:3, accepted:2, won:1, conversionPct:25 });
  assert.equal(s.duplicates, 1);
  assert.equal(s.stale,false);
});
test('mixed customer batches are rejected, even outside the reporting period', () => {
  const s = get(); s.rows.at(-1).tenant = 'demo-b';
  assert.throws(() => buildSnapshot(s, opts), /CROSS_TENANT_INPUT/);
});
test('conflicting duplicate fails closed', () => {
  const s = get(); s.rows[2].stage = 'WON';
  assert.throws(() => buildSnapshot(s, opts), /CONFLICTING_DUPLICATE/);
});
test('noncanonical dates, impossible dates and late provenance are rejected', () => {
  for (const [value, error] of [['2026-12-03','INVALID_UTC'], ['2026-11-31T00:00:00Z','INVALID_UTC'], ['2026-12-04T10:00:00Z','FUTURE_ROW']]) {
    const s = get(); s.rows[0].firstSeen = value;
    assert.throws(() => buildSnapshot(s, opts), new RegExp(error));
  }
});
test('batches with extra fields or null rows are rejected without emitting row contents', () => {
  const s = get(); s.rows[0].email = 'dummy@example.invalid';
  assert.throws(() => buildSnapshot(s, opts), {message:'INVALID_ROW_FIELDS'});
  s.rows[0] = null;
  assert.throws(() => buildSnapshot(s, opts), {message:'INVALID_ROW_FIELDS'});
});
test('old snapshot or incomplete reporting window explicitly goes stale', () => {
  assert.equal(buildSnapshot(get(), {...opts,asOf:'2026-12-05T12:00:00Z'}).stale,true);
  assert.equal(buildSnapshot(get(), {...opts,until:'2026-12-04T10:00:00Z'}).stale,true);
});
test('empty cohort yields no conversion percentage', () => {
  const s = get(); s.rows = [];
  assert.equal(buildSnapshot(s, opts).kpis.conversionPct,null);
});
test('CLI produces deterministic offline HTML with the synthetic warning and five readable metrics', () => {
  const main = new URL('../examples/dashboard-pilot/dashboard.mjs', import.meta.url);
  const html = execFileSync(process.execPath, [main.pathname], {encoding:'utf8'});
  assert.equal(html, execFileSync(process.execPath, [main.pathname], {encoding:'utf8'}));
  assert.match(html, /Datos sintéticos/);
  assert.equal([...html.matchAll(/<dt>/g)].length,5);
  assert.match(html, /<dd>25%<\/dd>/);
  assert.doesNotMatch(html, /<script|https?:|sample-1|demo-a/i);
});

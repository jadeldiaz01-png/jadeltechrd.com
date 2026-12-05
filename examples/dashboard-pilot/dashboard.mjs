import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const stages = ['RECEIVED', 'QUALIFIED', 'ACCEPTED', 'WON'];
const hour = 3_600_000;
const idPattern = /^[A-Za-z0-9_-]{1,32}$/;
const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function utc(value) {
  if (typeof value !== 'string' || !isoPattern.test(value)) throw Error('INVALID_UTC');
  const t = Date.parse(value);
  if (!Number.isFinite(t) || new Date(t).toISOString().replace('.000Z','Z') !== value) throw Error('INVALID_UTC');
  return t;
}

export function buildSnapshot(input, { tenant, from, until, asOf }) {
  if (typeof tenant !== 'string' || !idPattern.test(tenant)) throw Error('INVALID_TENANT');
  const start = utc(from), end = utc(until), now = utc(asOf);
  if (end <= start || end > now) throw Error('INVALID_WINDOW');
  if (!input || !Array.isArray(input.rows) || input.rows.length > 10000) throw Error('INVALID_ROWS');
  const refreshed = utc(input.refreshedAt);
  if (refreshed > now) throw Error('FUTURE_REFRESH');
  const seen = new Map();
  let duplicates = 0;
  for (const row of input.rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).sort().join(',') !== 'firstSeen,id,stage,tenant') throw Error('INVALID_ROW_FIELDS');
    if (row.tenant !== tenant) throw Error('CROSS_TENANT_INPUT');
    if (typeof row.id !== 'string' || !idPattern.test(row.id) || !stages.includes(row.stage)) throw Error('INVALID_ROW_VALUE');
    const first = utc(row.firstSeen);
    if (first > refreshed) throw Error('FUTURE_ROW');
    const checked = { first, stage: stages.indexOf(row.stage) };
    const other = seen.get(row.id);
    if (other) {
      if (other.first !== checked.first || other.stage !== checked.stage) throw Error('CONFLICTING_DUPLICATE');
      duplicates++;
    } else seen.set(row.id, checked);
  }
  const selected = [...seen.values()].filter(({ first }) => first >= start && first < end);
  const stale = now - refreshed > 24 * hour || refreshed < end;
  const leads = selected.length;
  const reached = (s) => selected.filter(r => r.stage >= s).length;
  const won = reached(3);
  return {
    window: { from, until }, refreshedAt: input.refreshedAt, stale, duplicates,
    kpis: { leads, qualified: reached(1), accepted: reached(2), won,
      conversionPct: leads ? Math.round(10000 * won / leads) / 100 : null }
  };
}

function render(report, digest) {
  const { refreshedAt, stale, kpis, window } = report;
  // All interpolated timestamps passed strict canonical UTC validation.
  const labels = ['Contactos', 'Calificados', 'Cotizaciones aceptadas', 'Ganados', 'Conversión'];
  const vals = [kpis.leads, kpis.qualified, kpis.accepted, kpis.won, kpis.conversionPct === null ? 'Sin muestra' : kpis.conversionPct + '%'];
  return '<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Jadel Tech RD | Muestra de Dashboard</title>' +
    '<style>body{font:1rem system-ui;color:#163046;background:#f5f8fb;margin:0}main{max-width:860px;padding:30px;margin:auto}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:12px}dl div{background:white;padding:16px;border:1px solid #c3d2de;border-radius:12px}dd{font-size:1.6rem;margin:8px 0 0}code{overflow-wrap:anywhere}</style>' +
    '<main><p>JADEL TECH RD · MUESTRA SIN CONEXIÓN</p><h1>Embudo de oportunidades</h1>' +
    '<p><strong>Datos sintéticos:</strong> esta muestra no representa clientes, pagos ni resultados reales.</p>' +
    '<p>Período UTC: <time>' + window.from + '</time> a <time>' + window.until + '</time> (fin excluido).</p>' +
    '<p>' + (stale ? '<strong>Actualización vencida o período incompleto.</strong> ' : 'Dentro del umbral de 24 h en esta simulación. ') +
    'Última actualización registrada: <time>' + refreshedAt + '</time></p><dl>' +
    labels.map((label,i) => '<div><dt>' + label + '</dt><dd>' + vals[i] + '</dd></div>').join('') +
    '</dl><p>Conversión = oportunidades ganadas / contactos del período. Las etapas son acumulativas.</p>' +
    '<p>Duplicados idénticos descartados: ' + report.duplicates + '. Huella SHA-256 del lote sintético: <code>' + digest + '</code>.</p></main></html>\n';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // The demo deliberately loads only its checked-in synthetic dataset.
  const data = readFileSync(new URL('./synthetic.json', import.meta.url));
  const input = JSON.parse(data);
  const snapshot = buildSnapshot(input, {
    tenant: 'demo-a', from: '2026-12-01T00:00:00Z', until: '2026-12-04T00:00:00Z', asOf: '2026-12-04T12:00:00Z'
  });
  process.stdout.write(render(snapshot, createHash('sha256').update(data).digest('hex')));
}

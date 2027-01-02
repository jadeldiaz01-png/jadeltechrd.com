import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const cfg = JSON.parse(fs.readFileSync('config/revenue-funnel-v1.json', 'utf8'));
const page = fs.readFileSync('whatsapp-ia-empresas-rd.html', 'utf8');

test('Revenue Funnel v1.1 models HOLD page outside active offer funnel', () => {
  assert.equal(cfg.schema_version, '1.1.0');
  assert.deepEqual(cfg.offers.map(x => x.id).sort(), ['automation_blueprint', 'sales_lead_intelligence']);
  assert.deepEqual(cfg.status_pages.map(x => [x.id, x.maturity, x.acquisition_tracking]),
    [['whatsapp_support', 'HOLD_NOT_OFFERED', 'NONE']]);
  assert.equal(cfg.offers.some(x => x.service_id === 'support'), false);
});

test('HOLD page is explicit and has no offer conversion event, offer ID CTA, or quote intake link', () => {
  assert.match(page, /Esta capacidad permanece en revisión y no se ofrece como un servicio activo\./);
  assert.match(page, /Estado comunicado: HOLD/);
  assert.doesNotMatch(page, /data-revenue-event="offer_cta_click"/);
  assert.doesNotMatch(page, /offer_id=whatsapp_support/);
  assert.doesNotMatch(page, /\/solicitar-proyecto\.html\?/);
});

test('remaining active landing pages still expose tracked offer CTAs', () => {
  for (const offer of cfg.offers) {
    const html = fs.readFileSync(offer.landing_path.slice(1), 'utf8');
    assert.match(html, /data-revenue-event="offer_cta_click"/);
    assert.ok(html.includes(`offer_id=${offer.id}`));
  }
});

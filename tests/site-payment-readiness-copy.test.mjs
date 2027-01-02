import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SERVICE_PRICING_CATALOG } from '../commercial-runtime/src/service-pricing.mjs';

const fallback = fs.readFileSync('index.html', 'utf8');
const app = fs.readFileSync('app.js', 'utf8');
const surfaces = [['static fallback', fallback], ['interactive app', app]];

for (const [name, source] of surfaces) {
  test(`${name} puts the customer Blueprint before internal payment operations`, () => {
    const consoleStart = source.indexOf("agent-console");
    const blueprintStart = source.indexOf("blueprint-alcance", consoleStart);
    const hero = source.slice(consoleStart, blueprintStart);
    const payments = source.slice(source.indexOf("payment-section"));
    assert.doesNotMatch(hero, /console-state[^>]*>\s*READY\s*</i);
    assert.match(hero, /aria-label="Ejemplo ilustrativo del alcance del Blueprint, no una automatización activa"/i);
    assert.match(hero, /console-title">Blueprint · un flujo</i);
    assert.match(hero, /class="console-state">EJEMPLO</i);
    assert.match(hero, /<b>Mapa \+ plan<\/b>/i);
    assert.match(hero, /<b>Construcción aparte<\/b>/i);
    assert.doesNotMatch(hero, /PayPal LIVE webhook|Evidence ledger|Payment evidence|Policy gate|ORCHESTRATOR/i);
    assert.match(payments, /un pago se confirma solo al cotejar la orden, la cotización, el importe y la moneda/i);
    assert.match(payments, /conciliación del primer pago real sigue pendiente de verificación/i);
    assert.doesNotMatch(source, /US\$14,800/);
    assert.match(payments, /Después de aceptar tu cotización, Jadel Tech RD te indicará las opciones de pago disponibles según el importe y el servicio/i);
    assert.doesNotMatch(payments, /hasta US\$250 por cotización aprobada|límite técnico actual del piloto/i);
    assert.equal([...hero.matchAll(/class="console-state"/g)].length, 1);
    assert.match(payments, /un pago se confirma solo al cotejar la orden, la cotización, el importe y la moneda/i);
    assert.doesNotMatch(source, /webhook firmado y ledger de pagos pendientes de validación|webhook and ledger reconciliation not yet verified/i);
  });
}
const discovery = JSON.parse(fs.readFileSync('agent-services.json', 'utf8'));
test("all 11 publicly listed services have a quote-gated PayPal path without a direct payment link", () => {
  const ids = Object.keys(SERVICE_PRICING_CATALOG).sort();
  assert.equal(ids.length, 11);
  const discoveredIds = discovery.services.map(service => service.id).sort();
  assert.deepEqual(discoveredIds, ids);
  assert.equal(discovery.currency, 'USD');
  assert.equal(discovery.authority.autonomous_financial_execution, false);
  assert.equal(discovery.authority.autonomous_contract_acceptance, false);
  assert.ok(discovery.services.every(service => JSON.stringify(service.pricing) ===
    JSON.stringify(SERVICE_PRICING_CATALOG[service.id])), 'price catalog remains authoritative');
  for (const offer of discovery.offers) {
    assert.equal(offer.checkout_authority, 'HUMAN_GATED');
  }

  const visible = [...fallback.matchAll(/data-cta-id="service_quote_([a-z]+)"/g)].map(match => match[1]).sort();
  assert.deepEqual(visible, ids, 'each static service has a governed intake CTA');
  assert.equal([...fallback.matchAll(/data-cta-id="service_quote_[^"]+"[^>]*>Solicitar cotización<\/a>/g)].length, 11);
  assert.match(fallback, /Los 11 servicios permiten solicitar una cotización/);
  assert.ok(fallback.includes("US$250"));
  assert.match(app, /Para los 11 servicios, primero solicita y acepta una cotización/);
  assert.ok(app.includes("US$250"));
  assert.match(app, /governedIntakeUrl\(\[service\.id\]\)/);
  assert.ok(new RegExp('data-cta-id="service_quote_\\$\\{service\\.id\\}"[^>]*>Solicitar cotización</a>').test(app));

  for (const id of ids) {
    const serviceCta = fallback.match(new RegExp(`<a class="mini-action service-quote"[^>]*data-cta-id="service_quote_${id}"[^>]*href="([^"]+)"`));
    assert.ok(serviceCta, `static intake path for ${id}`);
    assert.ok(serviceCta[1].startsWith(`/solicitar-proyecto.html?services=${id}`));
    assert.doesNotMatch(serviceCta[1], /utm_(?:source|medium|campaign)=/);
    assert.match(app, new RegExp(`id: "${id}"`));
  }
  assert.doesNotMatch(app, /utm_source=service_catalog|utm_medium=homepage|utm_campaign=service_intake/);
  for (const source of [fallback, app]) {
    assert.doesNotMatch(source, /https:\/\/www\.(?:sandbox\.)?paypal\.com\/checkoutnow/i);
    assert.doesNotMatch(source, /paypal\.com\/ncp\/payment\//i);
    assert.match(source, /cotización aprobada/i);
  }
});

test("monthly public prices require explicit PayPal subscription approval", () => {
  assert.equal(discovery.authority.autonomous_financial_execution, false);
  const recurring = Object.entries(SERVICE_PRICING_CATALOG)
    .filter(([, components]) => 'monthly' in components || 'monthly_pack' in components)
    .map(([serviceId]) => serviceId);
  assert.ok(recurring.length > 0);
  assert.ok(recurring.every(id => discovery.services.some(service => service.id === id)));
  assert.ok(recurring.every(id => ('monthly' in SERVICE_PRICING_CATALOG[id]) || ('monthly_pack' in SERVICE_PRICING_CATALOG[id])));
  assert.match(fallback, /No hay suscripciones automáticas/i);
  assert.match(app, /No hay suscripciones automáticas/i);
});

const paymentEs = /Después de aceptar tu cotización, Jadel Tech RD te indicará las opciones de pago disponibles según el importe y el servicio\. Enviar esta solicitud no genera cobros/i;
const paymentEn = /After you accept your quote, Jadel Tech RD will tell you which payment options are available for the amount and service\. Submitting (?:this|a) request does not create a charge/i;
for (const path of ['index.html', 'app.js', 'solicitar-proyecto.html', 'en/request-project.html', 'en/index.html']) {
  test(`${path} gives quote-specific payment guidance without publishing a pilot cap`, () => {
    const source = fs.readFileSync(path, 'utf8');
    assert.match(source, path.startsWith('en/') ? paymentEn : paymentEs);
    assert.doesNotMatch(source, /(?:pilot supports|piloto de PayPal LIVE admite).*?US\$250|technical limit|límite técnico actual|quotes above the limit|cotizaciones superiores/i);
    assert.doesNotMatch(source, /paypal\.me\/|paypal\.com\/(?:checkoutnow|ncp\/payment\/)/i);
    assert.doesNotMatch(source, /conciliación LIVE certificada|LIVE payment reconciliation is certified/i);
  });
}

test('US$250 remains the Blueprint starting price and is not stated as a universal payment cap', () => {
  assert.match(fallback, /Desde US\$250/);
  assert.match(app, /Desde US\$250/);
  for (const path of ['index.html', 'app.js', 'solicitar-proyecto.html', 'en/index.html', 'en/request-project.html']) {
    const source = fs.readFileSync(path, 'utf8');
    assert.doesNotMatch(source, /(?:up to|hasta) US\$250 per (?:approved )?quote|(?:hasta|up to) US\$250 por cotización/i, path);
  }
});

for (const [path, lang] of [
  ['solicitar-proyecto.html', 'es'],
  ['en/request-project.html', 'en'],
]) {
  test(`${path} keeps the same no-charge payment guidance in success and review panels`, () => {
    const source = fs.readFileSync(path, 'utf8');
    const copy = lang === 'en'
      ? 'Jadel Tech RD will tell you which payment options are available for the amount and service'
      : 'Jadel Tech RD te indicará las opciones de pago disponibles según el importe y el servicio';
    const success = source.slice(source.indexOf('id="request-confirmation"'), source.indexOf('id="request-assurance"'));
    const review = source.slice(source.indexOf('id="request-assurance"'));
    assert.ok(success.includes(copy));
    assert.ok(review.includes(copy));
    assert.match(success, lang === 'en' ? /does not create a charge/i : /no genera cobros/i);
    assert.match(review, lang === 'en' ? /does not create a charge/i : /no genera cobros/i);
    assert.match(success, lang === 'en' ? /has not yet been verified/i : /sigue pendiente de verificación/i);
    assert.match(review, lang === 'en' ? /has not yet been verified/i : /sigue pendiente de verificación/i);
  });
}

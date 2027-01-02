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
    assert.match(payments, /PayPal LIVE webhook|webhook (?:PayPal )?LIVE configurado/i);
    assert.match(payments, /primera conciliación positiva|primera captura real/i);
    assert.doesNotMatch(source, /US\$14,800/);
    assert.match(payments, /piloto de PayPal LIVE admite un pago único en USD de hasta US\$250 por cotización aprobada/i);
    assert.equal([...hero.matchAll(/class="console-state"/g)].length, 1);
    assert.match(payments, /no se marca PAID sin coincidencia exacta|solo se marca PAID después de validar/i);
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
  assert.match(fallback, /suscripciones PayPal no están habilitadas/i);
  assert.match(app, /suscripciones PayPal no están habilitadas/i);
});

const pilotEs = /piloto de PayPal LIVE admite un pago único en USD de hasta US\$250 por cotización aprobada\. No hay suscripciones automáticas/i;
const pilotEn = /PayPal LIVE pilot supports a one-time USD payment of up to US\$250 per approved quote\. Automatic subscriptions are not available/i;

function validateIntakePaymentCopy(source, en) {
  const prefix = en ? 'After you accept your quote,' : 'Una vez aceptada tu cotización,';
  const expected = en
    ? 'After you accept your quote, Jadel Tech RD will tell you which payment options are available for that amount and service. Submitting this request does not create a charge, accept a quote, or start a payment. Reconciliation of the first real payment has not yet been verified.'
    : 'Una vez aceptada tu cotización, Jadel Tech RD te indicará las opciones de pago que estén disponibles para ese importe y servicio. Enviar esta solicitud no genera un cobro, no acepta la cotización ni inicia un pago. La conciliación del primer pago real aún está pendiente de verificación.';
  const explanations = [...source.matchAll(/<(p|span)>([^<]+)<\/\1>/g)]
    .map(([, , copy]) => copy).filter(copy => copy.startsWith(prefix));
  assert.equal(explanations.length, 2);
  for (const copy of explanations) assert.equal(copy, expected);
  assert.doesNotMatch(source, en ? pilotEn : pilotEs);
  assert.doesNotMatch(source, /Nexus AI Automation|paypal\.me\/|paypal\.com\/(?:checkoutnow|ncp\/payment\/)/i);
}

test('intake copy rejects missing reconciliation, charge authority, generic pilot and a direct payment link', () => {
  const source = fs.readFileSync('en/request-project.html', 'utf8');
  validateIntakePaymentCopy(source, true);
  for (const variant of [
    source.replace('Reconciliation of the first real payment has not yet been verified.', 'Reconciliation is certified.'),
    source.replace('does not create a charge, accept a quote, or start a payment', 'can create a charge'),
    source + 'The PayPal LIVE pilot supports a one-time USD payment of up to US$250 per approved quote. Automatic subscriptions are not available.',
    source + '<a href="https://paypal.me/test">Pay</a>'
  ]) assert.throws(() => validateIntakePaymentCopy(variant, true));
});

for (const path of ['index.html', 'app.js', 'solicitar-proyecto.html', 'en/request-project.html', 'en/index.html']) {
  test(`${path} describes only the bounded quote-based pilot without implying a charge or certification`, () => {
    const source = fs.readFileSync(path, 'utf8');
    if (path === 'en/request-project.html' || path === 'solicitar-proyecto.html') {
      validateIntakePaymentCopy(source, path.startsWith('en/'));
    } else {
      assert.match(source, path.startsWith('en/') ? pilotEn : pilotEs);
    }
    assert.doesNotMatch(source, /14,800|checkout PayPal LIVE no está habilitado|PayPal LIVE checkout is not enabled|captura LIVE deshabilitada|cobro LIVE pendiente/i);
    assert.doesNotMatch(source, /paypal\.me\/|paypal\.com\/(?:checkoutnow|ncp\/payment\/)/i);
    assert.doesNotMatch(source, /conciliación LIVE certificada|LIVE payment reconciliation is certified/i);
    if (path.includes('request-project.html') || path.includes('solicitar-proyecto.html')) {
      assert.match(source, /no genera un cobro, no acepta la cotización ni inicia un pago|does not create a charge, accept a quote, or start a payment/i);
    }
  });
}

for (const [path, count, heading, pending] of [
  ['en/index.html', 1, 'The PayPal LIVE pilot', /Reconciliation of the first real payment is still pending\./],
  ['en/request-project.html', 2, 'After you accept your quote,', /Reconciliation of the first real payment has not yet been verified\./],
  ['solicitar-proyecto.html', 2, 'Una vez aceptada tu cotización,', /La conciliación del primer pago real aún está pendiente de verificación\./],
]) {
  test(`${path} discloses the pending first reconciliation in each pilot explanation`, () => {
    const source = fs.readFileSync(path, 'utf8');
    const explanations = [...source.matchAll(/<(p|span)>([^<]+)<\/\1>/g)]
      .map(([, , copy]) => copy)
      .filter(copy => copy.startsWith(heading));
    assert.equal(explanations.length, count);
    for (const copy of explanations) assert.match(copy, pending);
  });
}

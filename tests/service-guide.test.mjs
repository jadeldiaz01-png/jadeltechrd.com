import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { OFFER_CATALOG, resolveOfferSelection } from '../commercial-runtime/src/offer-catalog.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const catalog = JSON.parse(read('agent-services.json')).services;
const catalogById = new Map(catalog.map(service => [service.id, service]));
const guides = [
  ['es', 'orientador-servicios.html', 'index.html', '/en/service-guide.html', '/solicitar-proyecto.html', '/solicitar-proyecto.html'],
  ['en', 'en/service-guide.html', 'en/index.html', '/orientador-servicios.html', '/en/request-project.html', '/solicitar-proyecto.html'],
];

for (const [language, path, home, alternate, serviceForm, generalFallback] of guides) {
  test(`${language}: all catalog services have exactly one safe route and matching maturity`, () => {
    const html = read(path);
    const cards = [...html.matchAll(/<details\b[^>]*data-service-id="([^"]+)"[^>]*data-maturity="([^"]+)"[^>]*>([\s\S]*?)<\/details>/gu)];
    assert.equal(catalog.length, 11);
    assert.equal(cards.length, catalog.length);
    assert.equal(cards.filter(([, id]) => id !== 'architecture').length, 10);
    assert.deepEqual(cards.map(([,id]) => id).sort(), [...catalogById.keys()].sort());
    for (const [,id,maturity,content] of cards) {
      assert.equal(maturity, catalogById.get(id).maturity, id);
      assert.match(content, /^\s*<summary>[^<]+<\/summary>/u);
      assert.equal([...content.matchAll(/href="([^"]+)"/gu)].length, 1);
      const href = content.match(/href="([^"]+)"/u)[1].replaceAll('&amp;', '&');
      assert.match(href, /^\/(?!\/)/u);
      const target = new URL(href, 'https://jadeltechrd.com');
      const blueprint = id === 'architecture';
      assert.equal(target.pathname, serviceForm, id);
      assert.equal(target.searchParams.get('services'), id);
      assert.equal(target.hash, '');
      assert.deepEqual([...target.searchParams.keys()].sort(), blueprint ? ['offer_id','service_id','services'] : ['services']);
      if (blueprint) {
        assert.equal(target.searchParams.get('offer_id'), 'automation_blueprint');
        assert.equal(target.searchParams.get('service_id'), id);
      }
      if (language === 'en' && !blueprint) {
        assert.match(content, /hreflang="en"/u);
        assert.match(content, /English form/u);
        assert.doesNotMatch(content, /Spanish form/u);
      }
      assert.ok(existsSync(new URL(`..${target.pathname}`, import.meta.url)), id);
      assert.match(read(target.pathname.slice(1)), new RegExp(`name="service_ids" value="${id}"`, 'u'));
    }
  });

  test(`${language}: home entry, accessible controls and no-script fallback`, () => {
    const html = read(path);
    assert.ok(read(home).includes(`href="/${path}"`));
    if (language === 'es') assert.ok(read('app.js').includes(`href="/${path}"`));
    assert.match(html, new RegExp(`<html lang="${language}">`, 'u'));
    assert.equal([...html.matchAll(/<h1>/gu)].length, 1);
    assert.match(html, /class="skip-link" href="#main"/u);
    assert.match(html, /<main id="main"/u);
    assert.match(html, /<section aria-labelledby="guide-question">/u);
    assert.match(html, /aria-labelledby="guide-fallback"/u);
    const fallback = html.match(/<section\b[^>]*aria-labelledby="guide-fallback"[^>]*>([\s\S]*?)<\/section>/u);
    assert.ok(fallback, 'general fallback section');
    const fallbackLinks = [...fallback[1].matchAll(/href="([^"]+)"/gu)].map(([, href]) => href);
    assert.deepEqual(fallbackLinks, [generalFallback]);
    if (language === 'en') {
      assert.match(fallback[1], /hreflang="es"/u);
      assert.match(fallback[1], /Spanish/u);
    }
    assert.ok(html.includes(`href="${alternate}" lang="${language === 'en' ? 'es' : 'en'}"`));
    assert.match(html, /script-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'/u);
    assert.doesNotMatch(html, /<(?:script|form|input|iframe)\b|\son[a-z]+\s*=|javascript:|paypal\.com/iu);
    assert.ok(read('.github/workflows/pages.yml').includes(`            ${path}\n`));
  });
}

test('English intake lists the exact catalog without selecting a default or enabling unverified submission', () => {
  const html = read('en/request-project.html');
  const boxes = [...html.matchAll(/<input type="checkbox" name="service_ids" value="([^"]+)"([^>]*)>/gu)];
  assert.deepEqual(boxes.map(([, id]) => id).sort(), [...catalogById.keys()].sort());
  assert.equal(boxes.filter(([, , attributes]) => /\bchecked\b/u.test(attributes)).length, 0);
  assert.match(html, /<fieldset class="service-selector" aria-describedby="service-selection-help">/u);
  assert.match(html, /Choose 1 to 8 services/u);
  assert.match(html, /<noscript>[\s\S]*JavaScript is required[\s\S]*<\/noscript>/u);
  assert.match(html, /id="submit-project" type="submit" disabled/u);
  assert.match(html, /form-action 'none'/u);
});

test('English guide routes preselect only their service in the real intake script, without submitting', () => {
  const intake = read('en/request-project.html');
  const guide = read('en/service-guide.html').replaceAll('&amp;', '&');
  const script = read('project-request.js');
  const routes = [...guide.matchAll(/href="(\/en\/request-project\.html\?[^"]+)"/gu)].map(([, path]) => path);
  assert.equal(routes.length, catalog.length);

  const cases = [
    ...routes.map((path) => [path, new URL(path, 'https://jadeltechrd.com').searchParams.get('services')]),
    ['/en/request-project.html', null],
    ['/en/request-project.html?services=unknown', null],
  ];
  for (const [path, expected] of cases) {
    const location = new URL(path, 'https://jadeltechrd.com');
    const boxes = [...intake.matchAll(/<input type="checkbox" name="service_ids" value="([^"]+)"([^>]*)>/gu)]
      .map(([, value, attributes]) => ({ value, checked: /\bchecked\b/u.test(attributes) }));
    const submit = { disabled: true };
    const form = {
      querySelector: (selector) => boxes.find((box) => selector === `input[name="service_ids"][value="${box.value}"]`),
      querySelectorAll: (selector) => selector === 'input[name="service_ids"]:checked' ? boxes.filter((box) => box.checked) : boxes,
      addEventListener() {},
    };
    const elements = new Map([
      ['project-request-form', form],
      ['submit-project', submit],
      ['request-status', { dataset: {} }],
      ['turnstile-status', {}],
      ['privacy-consent', { checked: false }],
    ]);
    const calls = [];
    runInNewContext(script, {
      URLSearchParams,
      crypto: { randomUUID: () => 'local-test-uuid' },
      CSS: { escape: (value) => value },
      window: { location },
      document: {
        documentElement: { lang: 'en-US' },
        getElementById: (id) => elements.get(id) || null,
        querySelector: () => null,
      },
      fetch: (url, options) => {
        calls.push([url, options?.method ?? 'GET']);
        // Stop before handling configuration; this test never accesses a network.
        return new Promise(() => {});
      },
    });
    assert.deepEqual(boxes.filter((box) => box.checked).map((box) => box.value), expected ? [expected] : [], path);
    assert.equal(submit.disabled, true, path);
    assert.deepEqual(calls, [['https://intake.jadeltechrd.com/api/v1/public-config', 'GET']], path);
  }
});

test('English intake submits only offer attribution compatible with the final selected services', async () => {
  const script = read('project-request.js');
  const idByOffer = Object.values(OFFER_CATALOG);
  const cases = idByOffer.flatMap(({ offerId, serviceId }) => [
    { offerId, serviceId, final: [serviceId], expectedOffer: offerId },
    { offerId, serviceId, final: [serviceId, 'analytics'], expectedOffer: offerId },
    { offerId, serviceId, final: ['analytics'], expectedOffer: '' },
  ]);
  cases.push({ offerId: 'unknown_campaign_offer', serviceId: 'support', final: ['support'], expectedOffer: '' });
  cases.push({ offerId: '', serviceId: 'support', final: ['support'], expectedOffer: '' });
  const order = [...catalogById.keys()];

  for (const { offerId, serviceId, final, expectedOffer } of cases) {
    const location = new URL('/en/request-project.html', 'https://jadeltechrd.com');
    const fields = { services: serviceId, service_id: serviceId, utm_source: 'Google' };
    if (offerId) fields.offer_id = offerId;
    location.search = new URLSearchParams(fields).toString();
    const boxes = order.map((value) => ({ value, checked: false }));
    const listeners = new Map();
    const submit = { disabled: true };
    const form = {
      querySelector: (selector) => boxes.find((box) => selector === `input[name="service_ids"][value="${box.value}"]`),
      querySelectorAll: (selector) => selector === 'input[name="service_ids"]:checked' ? boxes.filter((box) => box.checked) : boxes,
      addEventListener: (name, cb) => listeners.set(name, cb),
      reportValidity: () => true,
    };
    const elements = new Map([
      ['project-request-form', form],
      ['submit-project', submit],
      ['request-status', { dataset: {} }],
      ['turnstile-status', {}],
      ['privacy-consent', { checked: true }],
    ]);
    let configured;
    const ready = new Promise((resolve) => { configured = resolve; });
    const bodies = [];
    const methods = [];
    runInNewContext(script, {
      URLSearchParams,
      CSS: { escape: (value) => value },
      FormData: class { get() { return 'synthetic'; } },
      crypto: { randomUUID: () => 'local-uuid-no-network' },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      document: {
        documentElement: { lang: 'en-US' },
        getElementById: (id) => elements.get(id) || null,
        querySelector: () => null,
      },
      window: {
        location,
        turnstile: {
          render(_target, options) { options.callback('fake-turnstile'); configured(); return 1; },
          reset() {},
        },
      },
      fetch: async (url, options) => {
        methods.push(options.method);
        if (options.method === 'GET') {
          assert.equal(url, 'https://intake.jadeltechrd.com/api/v1/public-config');
          return { ok: true, json: async () => ({ turnstile_sitekey: 'fake', turnstile_action: 'project_request' }) };
        }
        assert.equal(url, 'https://intake.jadeltechrd.com/api/v1/project-requests');
        const body = JSON.parse(options.body);
        bodies.push(body);
        // The real backend's offer contract decides whether the synthetic endpoint accepts it.
        resolveOfferSelection({ offerId: body.offer_id, serviceIds: body.service_ids });
        return { ok: true, json: async () => ({ project_id: 'local-test', replayed: true }) };
      },
    });
    await ready;
    assert.deepEqual(boxes.filter((b) => b.checked).map((b) => b.value), [serviceId]);
    for (const box of boxes) box.checked = final.includes(box.value);
    listeners.get('change')();
    assert.equal(submit.disabled, false);
    await listeners.get('submit')({ preventDefault() {} });
    assert.deepEqual(methods, ['GET', 'POST']);
    assert.equal(bodies[0].offer_id, expectedOffer, `${offerId}: ${final}`);
    assert.equal(bodies[0].utm_source, 'google');
    assert.deepEqual(bodies[0].service_ids, order.filter((id) => final.includes(id)));
    assert.equal(elements.get('request-status').dataset.kind, 'success');
  }
});

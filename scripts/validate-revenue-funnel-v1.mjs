import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync("config/revenue-funnel-v1.json", "utf8"));
const fail = (m) => { console.error("REVENUE_FUNNEL_V1=FAIL", m); process.exit(1); };

if (cfg.schema_version !== "1.1.0") fail("schema_version");
if (!Array.isArray(cfg.offers) || cfg.offers.length !== 2) fail("exactly two active funnel offers required");
const ids = new Set(cfg.offers.map((x) => x.id));
if (ids.size !== 2) fail("active funnel offer ids must be unique");
for (const offer of cfg.offers) {
  if (!offer.landing_path?.startsWith("/")) fail("landing path");
  if (!fs.existsSync(offer.landing_path.slice(1))) fail("missing landing " + offer.landing_path);
  if (!(offer.setup_price_usd > 0)) fail("setup price");
}
if (!Array.isArray(cfg.status_pages) || cfg.status_pages.length !== 1) fail("one explicit non-offer status page required");
const statusPage = cfg.status_pages[0];
if (statusPage.id !== "whatsapp_support" || statusPage.service_id !== "support" ||
    statusPage.landing_path !== "/whatsapp-ia-empresas-rd.html" ||
    statusPage.maturity !== "HOLD_NOT_OFFERED" || statusPage.acquisition_tracking !== "NONE") {
  fail("status page identity/maturity/tracking contract");
}
if (!fs.existsSync(statusPage.landing_path.slice(1))) fail("missing status page " + statusPage.landing_path);
if (cfg.offers.some(x => x.id === statusPage.id || x.service_id === statusPage.service_id)) fail("HOLD page cannot be an active funnel offer");
const statusHtml = fs.readFileSync(statusPage.landing_path.slice(1), "utf8");
for (const copy of statusPage.must_state || []) if (!statusHtml.includes(copy)) fail("status copy missing: " + copy);
for (const forbidden of statusPage.must_not_contain || []) if (statusHtml.includes(forbidden)) fail("HOLD page contains commercial tracking/CTA: " + forbidden);
const statusUrl = "https://jadeltechrd.com" + statusPage.landing_path;
if (!fs.readFileSync("sitemap.xml", "utf8").includes(statusUrl)) fail("sitemap missing status page " + statusUrl);
const allowedAnalyticsStates = new Set(["MEASUREMENT_ID_REQUIRED","MEASUREMENT_ID_CONFIRMED_PENDING_VALIDATION","CONTROLLED_VALIDATION_ACTIVE","TRANSPORT_VERIFIED_PENDING_GA_UI","ACTIVE"]);
if (!allowedAnalyticsStates.has(cfg.analytics.activation_state)) fail("invalid analytics activation state");
if (cfg.analytics.activation_state === "MEASUREMENT_ID_REQUIRED" && cfg.analytics.measurement_id !== null) fail("measurement id must be null when required");
if (cfg.analytics.activation_state !== "MEASUREMENT_ID_REQUIRED" && !/^G-[A-Z0-9]+$/.test(String(cfg.analytics.measurement_id || ""))) fail("verified GA4 measurement id required");
const requiredGa = ["generate_lead","qualify_lead","disqualify_lead","working_lead","close_convert_lead","close_unconvert_lead"];
const declared = new Set([...cfg.analytics.browser_events, ...cfg.analytics.server_or_crm_events]);
for (const event of requiredGa) if (!declared.has(event)) fail("missing GA4 lead event " + event);
if (cfg.principles.max_unapproved_ad_spend_usd !== 0) fail("unapproved spend must remain zero");
if (cfg.principles.no_pii_in_browser_analytics !== true) fail("PII browser policy");
if (cfg.principles.financial_and_trading_domains_independent !== true) fail("domain separation");
const sitemap = fs.readFileSync("sitemap.xml", "utf8");
for (const offer of cfg.offers) {
  const url = "https://jadeltechrd.com" + offer.landing_path;
  if (!sitemap.includes(url)) fail("sitemap missing " + url);
}
const analytics = fs.readFileSync("revenue-funnel.js", "utf8");
const ga4Loader = fs.readFileSync("ga4-loader.js", "utf8");
const intakeClient = fs.readFileSync("project-request.js", "utf8");
const intakeValidation = fs.readFileSync("commercial-runtime/src/validation.mjs", "utf8");
if (!intakeClient.includes('track("generate_lead", { lead_source: "project_request" })')) fail("project request lead attribution contract");
for (const source of [analytics, ga4Loader]) {
  if (!source.includes("allowedAttributionValues")) fail("fixed attribution allowlist missing");
  if (!source.includes('utm_source: new Set(["google"')) fail("source values must be enumerated");
  if (/utm_source: new Set\(\[[^\]]*\b(?:website|service_catalog|use_case_path|pricing)\b/.test(source)) fail("internal navigation labels cannot be acquisition sources");
  if (/utm_medium: new Set\(\[[^\]]*\bhomepage\b/.test(source)) fail("homepage cannot be an acquisition medium");
  if (/utm_campaign: new Set\(\[[^\]]*\bservice_intake\b/.test(source)) fail("generic service intake cannot be a campaign");
  if (/params\.get\(["']utm_term["']\)/.test(source)) fail("free-text utm_term must not be collected");
  if (!source.includes("prohibitedKeyPattern") && !source.includes("const forbidden =")) fail("analytics PII key guard missing");
}
for (const source of [intakeClient, intakeValidation]) {
  const attributionAllowlist = source.split("\n").filter((line) => /(?:utm_source|utm_campaign|source|campaign): new Set/.test(line)).join("\n");
  for (const label of ["use_case_path", "service_catalog", "service_intake", "blueprint_entry", "website", "homepage"]) {
    if (attributionAllowlist.includes(`"${label}"`)) fail(`internal attribution label accepted: ${label}`);
  }
}
for (const source of [analytics, ga4Loader]) {
  if (!source.includes('lead_source: new Set(["website", "project_request"])')) fail("project request lead_source must be allowlisted");
}

const homepage = fs.readFileSync("index.html", "utf8");
const app = fs.readFileSync("app.js", "utf8");
const quoteCtas = [...homepage.matchAll(/<a\b(?=[^>]*\bclass="[^"]*\bservice-quote\b)[^>]*>/g)].map((match) => match[0]);
if (quoteCtas.length !== 11) fail("homepage static quote CTA count");
const ctaIds = quoteCtas.map((anchor) => {
  if (!anchor.includes('data-revenue-event="offer_cta_click"')) fail("static quote CTA event");
  const match = anchor.match(/\bdata-cta-id="(service_quote_[a-z0-9]+)"/);
  if (!match) fail("static quote CTA id");
  return match[1];
});
if (new Set(ctaIds).size !== ctaIds.length) fail("static quote CTA ids must be unique");
if (!homepage.includes('src="/revenue-funnel.js"')) fail("homepage revenue funnel script missing");
if (homepage.indexOf('src="/revenue-funnel.js"') > homepage.indexOf('src="/app.js"')) fail("revenue funnel must load before app");
if (!app.includes('data-revenue-event="offer_cta_click"') || !app.includes('data-cta-id="service_quote_${service.id}"')) fail("dynamic quote CTA instrumentation");

console.log("REVENUE_FUNNEL_V1=PASS");

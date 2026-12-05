import { validateIdempotencyKey, validateProjectRequest } from "./validation.mjs";
import { buildRuntimeRevenueView } from "./revenue-intelligence.mjs";
import { loadApprovedOpportunityFeed } from "./revenue-agent-bridge.mjs";
import { buildRevenueRuntimeAuthorization } from "./revenue-agent-authorization.mjs";
import { buildCatalogPrimaryQuoteItems, buildCatalogQuoteItems, resolveCatalogPrice } from "./service-pricing.mjs";
import { createPayPalMonthlySubscription } from "./paypal-subscriptions.mjs";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_WEBHOOK_BYTES = 64 * 1024;
const TURNSTILE_SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const PAYPAL_API_BASES = new Map([
  ["live", "https://api-m.paypal.com"],
  ["sandbox", "https://api-m.sandbox.paypal.com"],
]);
const PAYPAL_CERT_HOSTS = new Map([
  ["live", new Set(["api-m.paypal.com", "api.paypal.com"])],
  ["sandbox", new Set(["api-m.sandbox.paypal.com", "api.sandbox.paypal.com"])],
]);
const PAYPAL_CHECKOUT_HOSTS = new Map([
  ["live", new Set(["www.paypal.com"])],
  ["sandbox", new Set(["www.sandbox.paypal.com"])],
]);

function paypalEnvironment(env) {
  const mode = String(env?.PAYPAL_ENVIRONMENT || "").trim().toLowerCase();
  if (!PAYPAL_API_BASES.has(mode)) throw new Error("PAYPAL_ENVIRONMENT_INVALID");
  return mode;
}

function paypalApiBase(env) {
  return PAYPAL_API_BASES.get(paypalEnvironment(env));
}
const PAYPAL_LEDGER_EVENT_STATES = new Map([
  ["PAYMENT.CAPTURE.COMPLETED", "REQUIRES_HUMAN"],
  ["PAYMENT.CAPTURE.PENDING", "RECONCILING"],
  ["PAYMENT.CAPTURE.DENIED", "REJECTED"],
  ["PAYMENT.CAPTURE.REFUNDED", "REJECTED"],
  ["PAYMENT.CAPTURE.REVERSED", "REJECTED"],
  ["PAYMENT.SALE.COMPLETED", "REQUIRES_HUMAN"],
  ["PAYMENT.SALE.REFUNDED", "REJECTED"],
  ["PAYMENT.SALE.REVERSED", "REJECTED"],
  ["PAYMENT.SALE.DENIED", "REJECTED"],
  ["BILLING.SUBSCRIPTION.CREATED", "REQUIRES_HUMAN"],
  ["BILLING.SUBSCRIPTION.ACTIVATED", "REQUIRES_HUMAN"],
  ["BILLING.SUBSCRIPTION.UPDATED", "REQUIRES_HUMAN"],
  ["BILLING.SUBSCRIPTION.CANCELLED", "REQUIRES_HUMAN"],
  ["BILLING.SUBSCRIPTION.SUSPENDED", "REQUIRES_HUMAN"],
  ["BILLING.SUBSCRIPTION.EXPIRED", "REQUIRES_HUMAN"],
  ["BILLING.SUBSCRIPTION.PAYMENT.FAILED", "REJECTED"],
]);
const PAYPAL_ORDER_APPROVED_EVENT = "CHECKOUT.ORDER.APPROVED";
const TURNSTILE_ACTION = "project_request";
const INSERT_REQUEST_SQL = `INSERT INTO project_requests
(project_id,idempotency_key,request_fingerprint,name,email,company,service_ids_json,offer_id,offer_landing_path,utm_source,utm_medium,utm_campaign,utm_content,notes,locale,state,policy_status,created_at,updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
const INSERT_EVIDENCE_SQL = `INSERT INTO evidence_events
(event_id,project_id,event_type,state,correlation_id,payload_json,created_at)
VALUES (?,?,?,?,?,?,?)`;
const INSERT_OUTBOX_SQL = `INSERT INTO dispatch_outbox
(outbox_id,project_id,workflow_instance_id,status,attempts,created_at,updated_at)
VALUES (?,?,?,?,?,?,?)`;
const INSERT_PAYMENT_EVENT_SQL = `INSERT INTO payment_events
(provider_event_id,provider,event_type,resource_id,resource_status,gross_amount,currency_code,raw_event_json,verification_status,received_at)
VALUES (?,?,?,?,?,?,?,?,?,?)`;
const INSERT_PAYMENT_LEDGER_SQL = `INSERT INTO payment_ledger
(ledger_id,provider_event_id,project_id,provider,ledger_state,amount_usd,currency_code,notes,created_at,updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?)`;
const INSERT_APPROVAL_SQL = `INSERT INTO approval_events
(approval_id,project_id,approval_type,decision,actor,reason,evidence_json,created_at)
VALUES (?,?,?,?,?,?,?,?)`;
const LEAD_LIFECYCLE_STAGES = new Set(["working_lead", "qualify_lead", "disqualify_lead"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function baseHeaders(extraHeaders = {}) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extraHeaders,
  };
}

function corsHeaders(origin, env) {
  if (!origin || origin !== env.PUBLIC_ORIGIN) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,idempotency-key",
    "access-control-max-age": "600",
    "vary": "Origin",
  };
}

function adminCorsHeaders(origin, env) {
  if (!origin || origin !== env.PUBLIC_ORIGIN) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    "access-control-max-age": "600",
    "vary": "Origin",
  };
}

function withAdminCors(response, origin, env) {
  const cors = adminCorsHeaders(origin, env);
  if (!Object.keys(cors).length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), { status, headers: baseHeaders(extraHeaders) });
}

function bearerToken(request) {
  const value = request.headers.get("authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function exactPublicOrigin(request, env) {
  return request.headers.get("origin") === env.PUBLIC_ORIGIN;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(a)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(b)),
  ]);
  const left = new Uint8Array(leftDigest);
  const right = new Uint8Array(rightDigest);
  let diff = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    diff |= (left[index] || 0) ^ (right[index] || 0);
  }
  return diff === 0;
}

async function stableRateKey(request) {
  const raw = `${request.headers.get("cf-connecting-ip") || "unknown"}|${request.headers.get("user-agent") || "unknown"}`;
  return sha256Hex(raw);
}

async function requestFingerprint(input) {
  return sha256Hex(JSON.stringify({
    name: input.name,
    email: input.email,
    company: input.company,
    service_ids: input.serviceIds,
    offer_id: input.offerId,
    offer_landing_path: input.offerLandingPath,
    utm_source: input.utmSource,
    utm_medium: input.utmMedium,
    utm_campaign: input.utmCampaign,
    utm_content: input.utmContent,
    notes: input.notes,
    locale: input.locale,
  }));
}

async function legacyRequestFingerprint(input) {
  return sha256Hex(JSON.stringify({
    name: input.name,
    email: input.email,
    company: input.company,
    service_ids: input.serviceIds,
    notes: input.notes,
    locale: input.locale,
  }));
}

function hasAttribution(input) {
  return Boolean(
    input.offerId ||
    input.offerLandingPath ||
    input.utmSource ||
    input.utmMedium ||
    input.utmCampaign ||
    input.utmContent
  );
}

export async function verifyTurnstile(token, env, remoteIp, fetchImpl = fetch) {
  const form = new FormData();
  form.set("secret", env.TURNSTILE_SECRET_KEY);
  form.set("response", token);
  form.set("idempotency_key", crypto.randomUUID());
  if (remoteIp) form.set("remoteip", remoteIp);

  let response;
  try {
    response = await fetchImpl(TURNSTILE_SITEVERIFY, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { ok: false, reason: "SITEVERIFY_UNAVAILABLE" };
  }
  if (!response.ok) return { ok: false, reason: "SITEVERIFY_HTTP_ERROR" };

  let result;
  try { result = await response.json(); } catch { return { ok: false, reason: "SITEVERIFY_INVALID_RESPONSE" }; }
  if (result.success !== true) return { ok: false, reason: "TURNSTILE_REJECTED" };
  if (result.hostname !== env.TURNSTILE_EXPECTED_HOSTNAME) return { ok: false, reason: "TURNSTILE_HOSTNAME_MISMATCH" };
  if (result.action !== TURNSTILE_ACTION) return { ok: false, reason: "TURNSTILE_ACTION_MISMATCH" };
  return { ok: true };
}

async function readJsonWithLimit(request) {
  const type = (request.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json") throw new Error("UNSUPPORTED_CONTENT_TYPE");
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new Error("REQUEST_TOO_LARGE");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) throw new Error("REQUEST_TOO_LARGE");
  try { return JSON.parse(text); } catch { throw new Error("INVALID_JSON"); }
}

async function readTextWithLimit(request, limit = MAX_WEBHOOK_BYTES) {
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > limit) throw new Error("REQUEST_TOO_LARGE");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > limit) throw new Error("REQUEST_TOO_LARGE");
  return text;
}

function runtimeConfigured(env) {
  return Boolean(
    env.DB && env.PROJECT_REQUEST_RATE_LIMITER && env.TURNSTILE_SECRET_KEY &&
    env.PUBLIC_ORIGIN && env.PUBLIC_TURNSTILE_SITEKEY && env.TURNSTILE_EXPECTED_HOSTNAME
  );
}

function paypalWebhookConfigured(env) {
  return Boolean(env.DB && env.PAYPAL_CLIENT_ID && env.PAYPAL_CLIENT_SECRET && env.PAYPAL_WEBHOOK_ID);
}

function adminConfigured(env) {
  return Boolean(env?.DB && env?.ADMIN_API_TOKEN);
}

function revenueAgentConfigured(env) {
  return Boolean(env?.DB && env?.REVENUE_AGENT_API_TOKEN);
}

async function lookupByIdempotency(env, key) {
  return env.DB.prepare(
    "SELECT project_id,state,policy_status,request_fingerprint FROM project_requests WHERE idempotency_key = ? LIMIT 1"
  ).bind(key).first();
}

export async function handleProjectRequest(request, env, deps = {}) {
  const origin = request.headers.get("origin");
  const cors = corsHeaders(origin, env);
  if (!exactPublicOrigin(request, env)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403, cors);
  if (!runtimeConfigured(env)) return json({ error: "RUNTIME_NOT_CONFIGURED" }, 503, cors);

  const rateKey = await stableRateKey(request);
  const limit = await env.PROJECT_REQUEST_RATE_LIMITER.limit({ key: `project:${rateKey}` });
  if (!limit.success) return json({ error: "RATE_LIMITED" }, 429, { ...cors, "retry-after": "60" });

  let idempotencyKey;
  let input;
  try {
    idempotencyKey = validateIdempotencyKey(request.headers.get("idempotency-key"));
    input = validateProjectRequest(await readJsonWithLimit(request));
  } catch (error) {
    const code = String(error?.message || "INVALID_REQUEST");
    const status = code === "REQUEST_TOO_LARGE" ? 413 : code === "UNSUPPORTED_CONTENT_TYPE" ? 415 : 400;
    return json({ error: code }, status, cors);
  }

  const fingerprint = await requestFingerprint(input);
  const existing = await lookupByIdempotency(env, idempotencyKey);
  if (existing) {
    let fingerprintMatches = Boolean(
      existing.request_fingerprint && existing.request_fingerprint === fingerprint
    );
    if (!fingerprintMatches && !hasAttribution(input)) {
      const legacyFingerprint = await legacyRequestFingerprint(input);
      fingerprintMatches = existing.request_fingerprint === legacyFingerprint;
    }
    if (!fingerprintMatches) {
      return json({ error: "IDEMPOTENCY_CONFLICT" }, 409, cors);
    }
    return json({ project_id: existing.project_id, state: existing.state, policy_status: existing.policy_status, replayed: true }, 200, cors);
  }

  const turnstile = await verifyTurnstile(
    input.turnstileToken,
    env,
    request.headers.get("cf-connecting-ip"),
    deps.fetchImpl,
  );
  if (!turnstile.ok) {
    console.warn("turnstile_rejected", { reason: turnstile.reason });
    return json({ error: "TURNSTILE_FAILED" }, 403, cors);
  }

  const now = new Date().toISOString();
  const projectId = crypto.randomUUID();
  const correlationId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const workflowInstanceId = `project-${projectId}`;
  const state = "VALIDATED";
  const policyStatus = "PENDING";

  try {
    await env.DB.batch([
      env.DB.prepare(INSERT_REQUEST_SQL).bind(
        projectId,idempotencyKey,fingerprint,input.name,input.email,input.company,
        JSON.stringify(input.serviceIds),input.offerId,input.offerLandingPath,
        input.utmSource,input.utmMedium,input.utmCampaign,input.utmContent,
        input.notes,input.locale,state,policyStatus,now,now,
      ),
      env.DB.prepare(INSERT_EVIDENCE_SQL).bind(
        eventId,projectId,"PROJECT_REQUEST_ACCEPTED",state,correlationId,
        JSON.stringify({
          service_ids: input.serviceIds,
          offer_id: input.offerId,
          offer_landing_path: input.offerLandingPath,
          utm_source: input.utmSource,
          utm_medium: input.utmMedium,
          utm_campaign: input.utmCampaign,
          utm_content: input.utmContent,
          locale: input.locale,
          request_fingerprint: fingerprint
        }),now,
      ),
      env.DB.prepare(INSERT_OUTBOX_SQL).bind(
        outboxId,projectId,workflowInstanceId,"PENDING",0,now,now,
      ),
    ]);
  } catch (error) {
    const replay = await lookupByIdempotency(env, idempotencyKey);
    if (replay && replay.request_fingerprint === fingerprint) {
      return json({ project_id: replay.project_id, state: replay.state, policy_status: replay.policy_status, replayed: true }, 200, cors);
    }
    console.error("project_request_write_failed", { correlationId, error: String(error) });
    return json({ error: "WRITE_FAILED", correlation_id: correlationId }, 503, cors);
  }

  return json({
    project_id: projectId,
    state,
    policy_status: policyStatus,
    correlation_id: correlationId,
    next: "POLICY_CHECK",
  }, 202, cors);
}

async function paypalAccessToken(env, fetchImpl = fetch) {
  const apiBase = paypalApiBase(env);
  const credentials = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`);
  const response = await fetchImpl(`${apiBase}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "authorization": `Basic ${credentials}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("PAYPAL_TOKEN_FAILED");
  const body = await response.json();
  if (!body?.access_token) throw new Error("PAYPAL_TOKEN_INVALID");
  return body.access_token;
}

function paypalOrderCreationEnabled(env) {
  return String(env?.PAYPAL_ORDER_CREATION_ENABLED || "").trim().toLowerCase() === "true";
}

function envFlagTrue(env, name) {
  return String(env?.[name] || "").trim().toLowerCase() === "true";
}

function paypalAutomaticCaptureEnabled(env) {
  return envFlagTrue(env, "PAYPAL_AUTOMATIC_CAPTURE_ENABLED");
}

function paypalAutomaticReconciliationEnabled(env) {
  return envFlagTrue(env, "PAYPAL_AUTOMATIC_RECONCILIATION_ENABLED");
}

function paypalAutomaticCaptureLimitMinor(env) {
  const value = String(env?.PAYPAL_AUTOMATIC_CAPTURE_MAX_MINOR || "").trim();
  if (!/^\d{1,10}$/.test(value)) return null;
  const amount = Number(value);
  const valid = Number.isSafeInteger(amount) && amount > 0;
  return valid && (paypalEnvironment(env) !== "live" || amount <= 25_000) ? amount : null;
}

function validatePayPalOrderCreation(env) {
  if (!paypalOrderCreationEnabled(env)) return { enabled: false, environment: null };
  const environment = paypalEnvironment(env);
  if (!env?.PAYPAL_CLIENT_ID || !env?.PAYPAL_CLIENT_SECRET) {
    throw new Error("PAYPAL_ORDER_CREATION_NOT_CONFIGURED");
  }
  if (environment === "live") {
    if (!envFlagTrue(env, "PAYPAL_LIVE_ORDER_CREATION_ENABLED")) {
      throw new Error("PAYPAL_LIVE_ORDER_CREATION_DISABLED");
    }
    if (!envFlagTrue(env, "PRODUCTION_AUTHORIZED")) {
      throw new Error("PAYPAL_PRODUCTION_NOT_AUTHORIZED");
    }
    const autonomousCapital = Number(String(env?.MAX_AUTONOMOUS_CAPITAL_USD ?? "0").trim());
    if (!Number.isFinite(autonomousCapital) || autonomousCapital !== 0) {
      throw new Error("PAYPAL_AUTONOMOUS_CAPITAL_NOT_ALLOWED");
    }
  }
  return { enabled: true, environment };
}

function paypalCheckoutRedirectUrl(value, fallbackPath) {
  const candidate = String(value || `https://jadeltechrd.com/${fallbackPath}`).trim();
  let parsed;
  try { parsed = new URL(candidate); }
  catch { throw new Error("PAYPAL_CHECKOUT_REDIRECT_INVALID"); }
  if (parsed.protocol !== "https:" || !new Set(["jadeltechrd.com", "www.jadeltechrd.com"]).has(parsed.hostname)) {
    throw new Error("PAYPAL_CHECKOUT_REDIRECT_INVALID");
  }
  return parsed.toString();
}

function minorToPayPalAmount(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_MINOR_AMOUNT) {
    throw new Error("PAYMENT_AMOUNT_INVALID");
  }
  return (value / 100).toFixed(2);
}

async function createPayPalOrder(env, paymentOrderId, quote, fetchImpl = fetch) {
  const authorization = validatePayPalOrderCreation(env);
  if (!authorization.enabled) throw new Error("PAYPAL_ORDER_CREATION_DISABLED");
  const apiBase = PAYPAL_API_BASES.get(authorization.environment);
  const token = await paypalAccessToken(env, fetchImpl);
  const returnUrl = paypalCheckoutRedirectUrl(env.PAYPAL_RETURN_URL, "?paypal=approved");
  const cancelUrl = paypalCheckoutRedirectUrl(env.PAYPAL_CANCEL_URL, "?paypal=cancelled");
  const response = await fetchImpl(`${apiBase}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      "authorization": `Bearer ${token}`,
      "content-type": "application/json",
      "paypal-request-id": paymentOrderId,
      "prefer": "return=representation",
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      payment_source: {
        paypal: {
          experience_context: {
            payment_method_preference: "IMMEDIATE_PAYMENT_REQUIRED",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
            return_url: returnUrl,
            cancel_url: cancelUrl,
          },
        },
      },
      purchase_units: [{
        reference_id: paymentOrderId,
        custom_id: paymentOrderId,
        invoice_id: quote.quote_id,
        description: "Jadel Tech RD service quote",
        amount: {
          currency_code: quote.currency_code,
          value: minorToPayPalAmount(quote.total_amount_minor),
        },
      }],
    }),
    signal: AbortSignal.timeout(8000),
  });
  let body = null;
  try { body = await response.json(); } catch {}
  if (!response.ok) throw new Error("PAYPAL_ORDER_CREATE_FAILED");
  const providerOrderId = String(body?.id || "").trim();
  if (!providerOrderId || providerOrderId.length > 128) throw new Error("PAYPAL_ORDER_RESPONSE_INVALID");
  const approvalUrl = String(
    body?.links?.find((link) => link?.rel === "payer-action" || link?.rel === "approve")?.href || ""
  ).trim();
  if (!approvalUrl) throw new Error("PAYPAL_APPROVAL_URL_MISSING");
  let approval;
  try { approval = new URL(approvalUrl); }
  catch { throw new Error("PAYPAL_APPROVAL_URL_INVALID"); }
  const allowedCheckoutHosts = PAYPAL_CHECKOUT_HOSTS.get(authorization.environment);
  if (approval.protocol !== "https:" || !allowedCheckoutHosts?.has(approval.hostname)) {
    throw new Error("PAYPAL_APPROVAL_URL_INVALID");
  }
  return {
    providerOrderId,
    approvalUrl: approval.toString(),
    providerStatus: String(body?.status || "").slice(0, 32),
    providerEnvironment: authorization.environment,
  };
}

function paypalOrderUnitMatches(order, paymentOrder) {
  const units = order?.purchase_units;
  if (!Array.isArray(units) || units.length !== 1) return false;
  const unit = units[0];
  let expectedAmount;
  try { expectedAmount = minorToPayPalAmount(Number(paymentOrder.amount_minor)); }
  catch { return false; }
  return unit?.custom_id === paymentOrder.payment_order_id &&
    unit?.invoice_id === paymentOrder.quote_id &&
    unit?.amount?.currency_code === paymentOrder.currency_code &&
    unit?.amount?.value === expectedAmount;
}

async function fetchPayPalOrder(env, providerOrderId, fetchImpl, accessToken = null) {
  const token = accessToken || await paypalAccessToken(env, fetchImpl);
  const response = await fetchImpl(
    `${paypalApiBase(env)}/v2/checkout/orders/${encodeURIComponent(providerOrderId)}`,
    { headers:{ authorization:`Bearer ${token}` }, signal:AbortSignal.timeout(8000) },
  );
  if (!response.ok) throw new Error("PAYPAL_ORDER_LOOKUP_FAILED");
  return response.json();
}

async function captureBuyerApprovedOrder(event, env, fetchImpl = fetch) {
  const providerOrderId = String(event?.resource?.id || "").trim();
  if (!providerOrderId || providerOrderId.length > 128) return { captured:false, reason:"ORDER_ID_INVALID" };
  let authorization;
  try { authorization = validatePayPalOrderCreation(env); }
  catch (error) { return { captured:false, reason:String(error?.message || "PAYPAL_ORDER_CREATION_NOT_CONFIGURED") }; }
  if (!authorization.enabled || !paypalAutomaticCaptureEnabled(env)) {
    return { captured:false, reason:"AUTOMATIC_CAPTURE_DISABLED" };
  }
  if (!envFlagTrue(env, "FINANCIAL_EXECUTION_AUTHORIZED")) {
    return { captured:false, reason:"FINANCIAL_EXECUTION_NOT_AUTHORIZED" };
  }
  const limitMinor = paypalAutomaticCaptureLimitMinor(env);
  if (limitMinor === null) return { captured:false, reason:"AUTOMATIC_CAPTURE_LIMIT_NOT_CONFIGURED" };

  const paymentOrder = await env.DB.prepare(
    "SELECT po.payment_order_id,po.quote_id,po.project_id,po.status,po.amount_minor,po.currency_code,po.provider_order_id,q.status AS quote_status,p.state AS project_state,p.policy_status FROM payment_orders po JOIN quotes q ON q.quote_id=po.quote_id JOIN project_requests p ON p.project_id=po.project_id WHERE po.provider='paypal' AND po.provider_order_id=? LIMIT 2"
  ).bind(providerOrderId).all();
  const matches = paymentOrder.results || [];
  if (matches.length !== 1) return { captured:false, reason:"PAYMENT_ORDER_NOT_UNIQUE" };
  const row = matches[0];
  if (row.status !== "PENDING" || row.quote_status !== "ACCEPTED" ||
      row.project_state !== "PAYMENT_PENDING" || row.policy_status !== "ALLOWED" ||
      row.currency_code !== "USD" || Number(row.amount_minor) <= 0 ||
      Number(row.amount_minor) > limitMinor) {
    return { captured:false, reason:"PAYMENT_ORDER_POLICY_REJECTED" };
  }

  const token = await paypalAccessToken(env, fetchImpl);
  const before = await fetchPayPalOrder(env, providerOrderId, fetchImpl, token);
  if (!paypalOrderUnitMatches(before, row)) return { captured:false, reason:"PAYPAL_ORDER_MISMATCH" };
  if (before.status === "COMPLETED") return { captured:true, alreadyCompleted:true };
  if (before.status !== "APPROVED") return { captured:false, reason:"PAYPAL_ORDER_NOT_APPROVED" };

  const response = await fetchImpl(
    `${paypalApiBase(env)}/v2/checkout/orders/${encodeURIComponent(providerOrderId)}/capture`,
    {
      method:"POST",
      headers:{
        authorization:`Bearer ${token}`,
        "content-type":"application/json",
        "paypal-request-id":`jadel-capture-${row.payment_order_id}`,
      },
      body:"{}",
      signal:AbortSignal.timeout(8000),
    },
  );
  let captured;
  try { captured = await response.json(); } catch {}
  if (!response.ok) {
    const latest = await fetchPayPalOrder(env, providerOrderId, fetchImpl);
    if (latest.status === "COMPLETED" && paypalOrderUnitMatches(latest, row)) {
      return { captured:true, alreadyCompleted:true };
    }
    throw new Error("PAYPAL_CAPTURE_FAILED");
  }
  const capture = captured?.purchase_units?.[0]?.payments?.captures?.[0];
  const expectedAmount = minorToPayPalAmount(Number(row.amount_minor));
  if (captured?.status !== "COMPLETED" || capture?.status !== "COMPLETED" ||
      capture?.amount?.currency_code !== row.currency_code || capture?.amount?.value !== expectedAmount) {
    throw new Error("PAYPAL_CAPTURE_NOT_COMPLETED");
  }
  return { captured:true, alreadyCompleted:false };
}

async function reconcileVerifiedPayPalCapture(event, facts, ledgerId, env, fetchImpl = fetch) {
  if (!paypalAutomaticReconciliationEnabled(env)) return false;
  const providerOrderId = String(event?.resource?.supplementary_data?.related_ids?.order_id || "").trim();
  if (!providerOrderId || !facts.resourceId || facts.resourceStatus !== "COMPLETED") return false;
  const result = await env.DB.prepare(
    "SELECT po.payment_order_id,po.quote_id,po.project_id,po.status,po.amount_minor,po.currency_code,po.provider_order_id,q.status AS quote_status,p.state AS project_state,p.policy_status FROM payment_orders po JOIN quotes q ON q.quote_id=po.quote_id JOIN project_requests p ON p.project_id=po.project_id WHERE po.provider='paypal' AND po.provider_order_id=? LIMIT 2"
  ).bind(providerOrderId).all();
  const rows = result.results || [];
  if (rows.length !== 1) return false;
  const row = rows[0];
  if (row.status !== "PENDING" || row.quote_status !== "ACCEPTED" ||
      row.project_state !== "PAYMENT_PENDING" || row.policy_status !== "ALLOWED" ||
      row.currency_code !== "USD") return false;
  let amountMinor;
  try { amountMinor = providerAmountToMinor(facts.grossAmount); }
  catch { return false; }
  if (amountMinor !== Number(row.amount_minor) || facts.currencyCode !== row.currency_code) return false;

  const providerOrder = await fetchPayPalOrder(env, providerOrderId, fetchImpl);
  if (providerOrder.status !== "COMPLETED" || !paypalOrderUnitMatches(providerOrder, row)) return false;
  const capture = providerOrder.purchase_units?.[0]?.payments?.captures?.find((item) => item?.id === facts.resourceId);
  if (capture?.status !== "COMPLETED" || capture?.amount?.currency_code !== row.currency_code ||
      capture?.amount?.value !== minorToPayPalAmount(Number(row.amount_minor))) return false;

  const existing = await env.DB.prepare(
    "SELECT settlement_id,payment_order_id,ledger_id FROM sales_settlements WHERE payment_order_id=? OR ledger_id=? LIMIT 2"
  ).bind(row.payment_order_id,ledgerId).all();
  const settlements = existing.results || [];
  if (settlements.length) {
    return settlements.length === 1 && settlements[0].payment_order_id === row.payment_order_id &&
      settlements[0].ledger_id === ledgerId;
  }

  const now = new Date().toISOString();
  const settlementId = crypto.randomUUID();
  const approvalId = crypto.randomUUID();
  const evidence = JSON.stringify({
    source:"verified_paypal_webhook",
    provider_event_id:facts.providerEventId,
    provider_order_id:providerOrderId,
    payment_order_id:row.payment_order_id,
    quote_id:row.quote_id,
    capture_id:facts.resourceId,
  });
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO approval_events (approval_id,project_id,approval_type,decision,actor,reason,evidence_json,created_at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM payment_orders po JOIN quotes q ON q.quote_id=po.quote_id JOIN project_requests p ON p.project_id=po.project_id JOIN payment_ledger l ON l.project_id=p.project_id WHERE po.payment_order_id=? AND po.quote_id=? AND po.project_id=? AND po.status='PENDING' AND q.status='ACCEPTED' AND p.state='PAYMENT_PENDING' AND p.policy_status='ALLOWED' AND l.ledger_id=? AND l.ledger_state='REQUIRES_HUMAN')"
      ).bind(
        approvalId,row.project_id,"automatic_payment_reconciliation","APPROVED","paypal_webhook_policy",
        "Verified completed capture matched the approved quote and payment order.",evidence,now,
        row.payment_order_id,row.quote_id,row.project_id,ledgerId,
      ),
      env.DB.prepare(
        "UPDATE payment_ledger SET project_id=?,ledger_state='MATCHED',notes=?,updated_at=? WHERE ledger_id=? AND ledger_state='REQUIRES_HUMAN'"
      ).bind(row.project_id,"Verified PayPal capture matched exact quote, order, amount and currency.",now,ledgerId),
      env.DB.prepare(
        "UPDATE payment_orders SET status='COMPLETED',updated_at=? WHERE payment_order_id=? AND status='PENDING'"
      ).bind(now,row.payment_order_id),
      env.DB.prepare(
        "UPDATE project_requests SET state='PAID',updated_at=? WHERE project_id=? AND state='PAYMENT_PENDING'"
      ).bind(now,row.project_id),
      env.DB.prepare(
        "INSERT INTO sales_settlements (settlement_id,payment_order_id,ledger_id,provider_event_id,amount_minor,currency_code,status,created_at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM payment_ledger l JOIN payment_orders po ON po.payment_order_id=? JOIN project_requests p ON p.project_id=po.project_id WHERE l.ledger_id=? AND l.project_id=po.project_id AND l.ledger_state='MATCHED' AND po.status='COMPLETED' AND p.state='PAID')"
      ).bind(settlementId,row.payment_order_id,ledgerId,facts.providerEventId,amountMinor,row.currency_code,"MATCHED",now,row.payment_order_id,ledgerId),
    ]);
    const committed = await env.DB.prepare(
      "SELECT payment_order_id,ledger_id FROM sales_settlements WHERE payment_order_id=? OR ledger_id=? LIMIT 2"
    ).bind(row.payment_order_id,ledgerId).all();
    const settled = committed.results || [];
    if (settled.length !== 1 || settled[0].payment_order_id !== row.payment_order_id || settled[0].ledger_id !== ledgerId) {
      throw new Error("PAYMENT_AUTO_RECONCILIATION_NOT_COMMITTED");
    }
  } catch {
    const raced = await env.DB.prepare(
      "SELECT payment_order_id,ledger_id FROM sales_settlements WHERE payment_order_id=? OR ledger_id=? LIMIT 2"
    ).bind(row.payment_order_id,ledgerId).all();
    const settled = raced.results || [];
    if (settled.length === 1 && settled[0].payment_order_id === row.payment_order_id && settled[0].ledger_id === ledgerId) return true;
    throw new Error("PAYMENT_AUTO_RECONCILIATION_FAILED");
  }
  return true;
}

async function verifyPayPalWebhook(headers, webhookEvent, env, fetchImpl = fetch) {
  const certUrl = headers.get("paypal-cert-url");
  const required = {
    auth_algo: headers.get("paypal-auth-algo"),
    cert_url: certUrl,
    transmission_id: headers.get("paypal-transmission-id"),
    transmission_sig: headers.get("paypal-transmission-sig"),
    transmission_time: headers.get("paypal-transmission-time"),
    webhook_id: env.PAYPAL_WEBHOOK_ID,
    webhook_event: webhookEvent,
  };
  if (Object.entries(required).some(([key, value]) => key !== "webhook_event" && !value)) {
    return { ok: false, reason: "PAYPAL_HEADERS_MISSING" };
  }
  const environment = paypalEnvironment(env);
  try {
    const parsedCertUrl = new URL(certUrl);
    const allowedCertHosts = PAYPAL_CERT_HOSTS.get(environment);
    if (parsedCertUrl.protocol !== "https:" || !allowedCertHosts?.has(parsedCertUrl.hostname)) {
      return { ok: false, reason: "PAYPAL_CERT_URL_REJECTED" };
    }
  } catch {
    return { ok: false, reason: "PAYPAL_CERT_URL_REJECTED" };
  }
  const apiBase = PAYPAL_API_BASES.get(environment);
  const token = await paypalAccessToken(env, fetchImpl);
  const response = await fetchImpl(`${apiBase}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: {
      "authorization": `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(required),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return { ok: false, reason: "PAYPAL_VERIFY_HTTP_ERROR" };
  const result = await response.json();
  return result?.verification_status === "SUCCESS"
    ? { ok: true }
    : { ok: false, reason: "PAYPAL_SIGNATURE_REJECTED" };
}

function paymentFacts(event) {
  const resource = event?.resource || {};
  const amount = resource?.amount || resource?.seller_receivable_breakdown?.gross_amount || {};
  return {
    providerEventId: String(event?.id || "").slice(0, 128),
    eventType: String(event?.event_type || "").slice(0, 128),
    resourceId: String(resource?.id || resource?.supplementary_data?.related_ids?.order_id || "").slice(0, 128),
    resourceStatus: String(resource?.status || "").slice(0, 64),
    grossAmount: String(amount?.value || "").slice(0, 32),
    currencyCode: String(amount?.currency_code || "").slice(0, 8),
  };
}

async function reconcilePayPalSubscriptionSale(event, facts, ledgerId, env) {
  const resource = event?.resource || {};
  const providerSubscriptionId = String(
    resource.billing_agreement_id ||
    resource.supplementary_data?.related_ids?.subscription_id || ""
  ).slice(0,128);
  if (!providerSubscriptionId) return false;

  const subscription = await env.DB.prepare(
    "SELECT subscription_id,project_id,amount_minor,currency_code FROM paypal_subscriptions WHERE provider_subscription_id=? LIMIT 1"
  ).bind(providerSubscriptionId).first();
  if (!subscription) return false;

  let paidMinor = null;
  try { paidMinor = providerAmountToMinor(facts.grossAmount); } catch {}
  if (paidMinor !== Number(subscription.amount_minor) ||
      String(facts.currencyCode || "").toUpperCase() !== String(subscription.currency_code || "").toUpperCase()) {
    console.error("paypal_subscription_payment_mismatch",{provider_event_id:facts.providerEventId});
    return false;
  }

  const ledger = await env.DB.prepare(
    "SELECT ledger_state,project_id FROM payment_ledger WHERE ledger_id=? AND provider_event_id=? LIMIT 1"
  ).bind(ledgerId,facts.providerEventId).first();
  if (!ledger) return false;
  if (ledger.ledger_state === "MATCHED") return ledger.project_id === subscription.project_id;
  if (ledger.ledger_state !== "REQUIRES_HUMAN") return false;

  const now = new Date().toISOString();
  const approvalId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(INSERT_APPROVAL_SQL).bind(
      approvalId,subscription.project_id,"subscription_payment_reconciliation","APPROVED","paypal_webhook",
      "Verified recurring PayPal sale exactly matched the quoted subscription amount and currency.",
      JSON.stringify({ledger_id:ledgerId,provider_event_id:facts.providerEventId,subscription_id:subscription.subscription_id}),now,
    ),
    env.DB.prepare(
      "UPDATE payment_ledger SET project_id=?,ledger_state='MATCHED',notes=?,updated_at=? WHERE ledger_id=? AND ledger_state='REQUIRES_HUMAN'"
    ).bind(subscription.project_id,"Verified recurring PayPal sale matched subscription amount and currency.",now,ledgerId),
    env.DB.prepare(
      "UPDATE paypal_subscriptions SET status='ACTIVE',last_payment_at=?,last_event_type=?,updated_at=? WHERE subscription_id=?"
    ).bind(now,facts.eventType,now,subscription.subscription_id),
  ]);
  return true;
}

export async function handlePayPalWebhook(request, env, deps = {}) {
  if (request.method !== "POST") return json({ error:"METHOD_NOT_ALLOWED" },405);
  if (!paypalWebhookConfigured(env)) return json({ error:"PAYPAL_WEBHOOK_NOT_CONFIGURED" },503);
  let raw;
  let event;
  try {
    raw = await readTextWithLimit(request);
    event = JSON.parse(raw);
  } catch (error) {
    const code = String(error?.message || "INVALID_WEBHOOK");
    return json({ error:code },code === "REQUEST_TOO_LARGE" ? 413 : 400);
  }

  let verified;
  try {
    verified = await verifyPayPalWebhook(request.headers,event,env,deps.fetchImpl);
  } catch (error) {
    console.warn("paypal_webhook_verify_unavailable",{error:String(error?.message || "PAYPAL_VERIFY_UNAVAILABLE")});
    return json({ error:"PAYPAL_VERIFY_UNAVAILABLE" },503);
  }
  if (!verified.ok) {
    console.warn("paypal_webhook_rejected",{reason:verified.reason});
    return json({ error:"PAYPAL_WEBHOOK_REJECTED" },403);
  }

  const facts = paymentFacts(event);
  if (!facts.providerEventId || !facts.eventType) return json({ error:"PAYPAL_EVENT_INVALID" },400);
  // The Sandbox verifier is a separate listener mode, not an automated payment flow.
  // It only receipts a signed repeat of an event already verified and matched.
  if (paypalEnvironment(env) === "sandbox" && envFlagTrue(env,"PAYPAL_SANDBOX_REPLAY_RECEIPTS")) {
    if (facts.eventType !== "PAYMENT.CAPTURE.COMPLETED" || facts.resourceStatus !== "COMPLETED" ||
        !facts.resourceId || !facts.grossAmount || !facts.currencyCode) {
      return json({received:true,ignored:true,capture_performed:false},202);
    }
    try {
      const prior = await env.DB.prepare(
        "SELECT l.ledger_id FROM payment_events e JOIN payment_ledger l ON l.provider_event_id=e.provider_event_id WHERE e.provider_event_id=? AND e.event_type='PAYMENT.CAPTURE.COMPLETED' AND e.resource_id=? AND e.resource_status='COMPLETED' AND e.gross_amount=? AND e.currency_code=? AND e.verification_status='VERIFIED' AND l.ledger_state='MATCHED'"
      ).bind(facts.providerEventId,facts.resourceId,facts.grossAmount,facts.currencyCode).first();
      if (!prior) return json({received:true,ignored:true,capture_performed:false},202);
      const digest = await sha256Hex(`${facts.providerEventId}\n${facts.resourceId}`);
      await env.DB.prepare(
        "INSERT INTO paypal_sandbox_replay_receipts (replay_digest,received_at) VALUES (?,?) ON CONFLICT(replay_digest) DO UPDATE SET received_at=MAX(received_at,excluded.received_at)"
      ).bind(digest,new Date().toISOString()).run();
      return json({received:true,replayed:true,ledger_state:"MATCHED"},200);
    } catch (error) {
      console.warn("paypal_sandbox_replay_unavailable",{error_code:String(error?.message || "PAYPAL_REPLAY_FAILED").slice(0,80)});
      return json({error:"PAYPAL_SANDBOX_REPLAY_UNAVAILABLE"},503);
    }
  }
  if (facts.eventType === PAYPAL_ORDER_APPROVED_EVENT) {
    if (!paypalAutomaticCaptureEnabled(env)) {
      return json({received:true,ignored:true,capture_performed:false,reason:"AUTOMATIC_CAPTURE_DISABLED"},202);
    }
    try {
      const result = await captureBuyerApprovedOrder(event,env,deps.fetchImpl);
      if (!result.captured) console.warn("paypal_autocapture_not_performed",{reason:result.reason || "POLICY_REJECTED"});
      return json({
        received:true,event_type:facts.eventType,capture_performed:Boolean(result.captured),
        already_completed:Boolean(result.alreadyCompleted),reason:result.reason || undefined,
      },202);
    } catch (error) {
      console.error("paypal_autocapture_retryable_failure",{error_code:String(error?.message || "PAYPAL_CAPTURE_FAILED").slice(0,80)});
      return json({error:"PAYPAL_AUTOCAPTURE_UNAVAILABLE"},503);
    }
  }

  const ledgerState = PAYPAL_LEDGER_EVENT_STATES.get(facts.eventType);
  if (!ledgerState) return json({received:true,ignored:true,event_type:facts.eventType},202);

  const now = new Date().toISOString();
  const ledgerId = crypto.randomUUID();
  try {
    await env.DB.batch([
      env.DB.prepare(INSERT_PAYMENT_EVENT_SQL).bind(
        facts.providerEventId,"paypal",facts.eventType,facts.resourceId,facts.resourceStatus,
        facts.grossAmount,facts.currencyCode,raw,"VERIFIED",now,
      ),
      env.DB.prepare(INSERT_PAYMENT_LEDGER_SQL).bind(
        ledgerId,facts.providerEventId,null,"paypal",ledgerState,facts.grossAmount,
        facts.currencyCode,"Webhook verified; project match and fulfillment require owner reconciliation.",now,now,
      ),
    ]);
  } catch (error) {
    const existing = await env.DB.prepare(
      "SELECT ledger_id,ledger_state FROM payment_ledger WHERE provider_event_id=? LIMIT 1"
    ).bind(facts.providerEventId).first();
    if (existing) {
      if (facts.eventType === "PAYMENT.CAPTURE.COMPLETED" &&
          paypalAutomaticReconciliationEnabled(env) && existing.ledger_id) {
        try {
          const matched = await reconcileVerifiedPayPalCapture(event,facts,existing.ledger_id,env,deps.fetchImpl);
          return json({received:true,replayed:true,ledger_state:matched ? "MATCHED" : "REQUIRES_HUMAN"},200);
        } catch (retryError) {
          console.error("paypal_auto_reconciliation_retryable_failure",{error_code:String(retryError?.message || "PAYMENT_AUTO_RECONCILIATION_FAILED").slice(0,80)});
          return json({error:"PAYMENT_AUTO_RECONCILIATION_UNAVAILABLE"},503);
        }
      }
      if (facts.eventType === "PAYMENT.SALE.COMPLETED" &&
          paypalAutomaticReconciliationEnabled(env) && existing.ledger_id) {
        try {
          const matched = await reconcilePayPalSubscriptionSale(event,facts,existing.ledger_id,env);
          return json({received:true,replayed:true,ledger_state:matched ? "MATCHED" : existing.ledger_state},200);
        } catch (retryError) {
          console.error("paypal_subscription_reconciliation_retryable_failure",{error_code:String(retryError?.message || "PAYMENT_SUBSCRIPTION_RECONCILIATION_FAILED").slice(0,80)});
          return json({error:"PAYMENT_SUBSCRIPTION_RECONCILIATION_UNAVAILABLE"},503);
        }
      }
      return json({received:true,replayed:true},200);
    }
    console.error("paypal_webhook_write_failed",{event_id:facts.providerEventId,error:String(error)});
    return json({error:"PAYMENT_WRITE_FAILED"},503);
  }

  const resource = event?.resource || {};
  const providerSubscriptionId = String(
    resource.id || resource.billing_agreement_id ||
    resource.supplementary_data?.related_ids?.subscription_id || ""
  ).slice(0,128);
  const subscriptionNextStatus = new Map([
    ["BILLING.SUBSCRIPTION.ACTIVATED","ACTIVE"],
    ["BILLING.SUBSCRIPTION.CANCELLED","CANCELLED"],
    ["BILLING.SUBSCRIPTION.SUSPENDED","SUSPENDED"],
    ["BILLING.SUBSCRIPTION.EXPIRED","EXPIRED"],
    ["BILLING.SUBSCRIPTION.PAYMENT.FAILED","PAST_DUE"],
    ["PAYMENT.SALE.DENIED","PAST_DUE"],
    ["PAYMENT.SALE.REFUNDED","PAST_DUE"],
    ["PAYMENT.SALE.REVERSED","PAST_DUE"],
  ]).get(facts.eventType);
  if (providerSubscriptionId && subscriptionNextStatus) {
    await env.DB.prepare(
      "UPDATE paypal_subscriptions SET status=?,last_event_type=?,updated_at=? WHERE provider_subscription_id=?"
    ).bind(subscriptionNextStatus,facts.eventType,now,providerSubscriptionId).run();
  }

  if (facts.eventType === "PAYMENT.SALE.COMPLETED" && paypalAutomaticReconciliationEnabled(env)) {
    try {
      const matched = await reconcilePayPalSubscriptionSale(event,facts,ledgerId,env);
      return json({received:true,provider_event_id:facts.providerEventId,ledger_state:matched ? "MATCHED" : ledgerState},202);
    } catch (error) {
      console.error("paypal_subscription_reconciliation_retryable_failure",{error_code:String(error?.message || "PAYMENT_SUBSCRIPTION_RECONCILIATION_FAILED").slice(0,80)});
      return json({error:"PAYMENT_SUBSCRIPTION_RECONCILIATION_UNAVAILABLE"},503);
    }
  }

  if (facts.eventType === "PAYMENT.CAPTURE.COMPLETED" && paypalAutomaticReconciliationEnabled(env)) {
    try {
      const matched = await reconcileVerifiedPayPalCapture(event,facts,ledgerId,env,deps.fetchImpl);
      return json({received:true,provider_event_id:facts.providerEventId,ledger_state:matched ? "MATCHED" : ledgerState},202);
    } catch (error) {
      console.error("paypal_auto_reconciliation_retryable_failure",{error_code:String(error?.message || "PAYMENT_AUTO_RECONCILIATION_FAILED").slice(0,80)});
      return json({error:"PAYMENT_AUTO_RECONCILIATION_UNAVAILABLE"},503);
    }
  }

  return json({received:true,provider_event_id:facts.providerEventId,ledger_state:ledgerState},202);
}

async function requireAdmin(request, env) {
  return adminConfigured(env) && await constantTimeEqual(bearerToken(request), env.ADMIN_API_TOKEN);
}

async function requireRevenueAgent(request, env) {
  return revenueAgentConfigured(env) && await constantTimeEqual(bearerToken(request), env.REVENUE_AGENT_API_TOKEN);
}

export async function handleAdminApprovals(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method === "GET") {
    const url = new URL(request.url);
    const captureId = url.searchParams.get("capture_id");
    const paymentOrderId = url.searchParams.get("payment_order_id");
    if (captureId || paymentOrderId) {
      if (!captureId || !/^[A-Z0-9]{1,128}$/i.test(captureId) ||
          !paymentOrderId || !/^[0-9a-f-]{36}$/i.test(paymentOrderId)) {
        return json({ error: "INVALID_PAYMENT_LOOKUP" }, 400);
      }
      const payments = await env.DB.prepare(
        "SELECT l.ledger_id,l.provider_event_id,l.ledger_state,l.amount_usd,l.currency_code,l.created_at,e.resource_id,e.event_type,e.resource_status FROM payment_ledger l JOIN payment_events e ON e.provider_event_id=l.provider_event_id WHERE e.resource_id=? AND e.event_type='PAYMENT.CAPTURE.COMPLETED' ORDER BY l.created_at DESC LIMIT 2"
      ).bind(captureId).all();
      const paymentOrders = await env.DB.prepare(
        "SELECT payment_order_id,quote_id,project_id,status,amount_minor,currency_code,provider_order_id,provider_approval_url,created_at FROM payment_orders WHERE payment_order_id=? LIMIT 2"
      ).bind(paymentOrderId).all();
      return json({
        projects: [],
        payments: payments.results || [],
        payment_orders: paymentOrders.results || [],
      });
    }

    const pending = await env.DB.prepare(
      "SELECT p.project_id,p.name,p.email,p.company,p.service_ids_json,p.offer_id,p.offer_landing_path,p.utm_source,p.utm_medium,p.utm_campaign,p.utm_content,p.state,p.policy_status,p.created_at,p.updated_at,(SELECT l.stage FROM lead_lifecycle_events l WHERE l.project_id=p.project_id ORDER BY l.created_at DESC,l.event_id DESC LIMIT 1) AS lead_stage FROM project_requests p WHERE p.policy_status IN ('PENDING','REQUIRES_HUMAN') ORDER BY p.created_at DESC LIMIT 50"
    ).all();
    const quotable = await env.DB.prepare(
      "SELECT p.project_id,p.name,p.email,p.company,p.service_ids_json,p.offer_id,p.offer_landing_path,p.utm_source,p.utm_medium,p.utm_campaign,p.utm_content,p.state,p.policy_status,p.created_at,p.updated_at,(SELECT l.stage FROM lead_lifecycle_events l WHERE l.project_id=p.project_id ORDER BY l.created_at DESC,l.event_id DESC LIMIT 1) AS lead_stage FROM project_requests p WHERE p.policy_status='ALLOWED' AND p.state='POLICY_ALLOWED' ORDER BY p.updated_at DESC LIMIT 50"
    ).all();
    const quotes = await env.DB.prepare(
      "SELECT q.quote_id,q.project_id,q.version,q.status,q.currency_code,q.total_amount_minor,q.expires_at,q.created_at,p.name,p.email,p.state AS project_state,COALESCE((SELECT SUM(qi.line_amount_minor) FROM quote_items qi WHERE qi.quote_id=q.quote_id AND qi.price_component IN ('monthly','monthly_pack')),0) AS recurring_amount_minor,(q.total_amount_minor-COALESCE((SELECT SUM(qi.line_amount_minor) FROM quote_items qi WHERE qi.quote_id=q.quote_id AND qi.price_component IN ('monthly','monthly_pack')),0)) AS upfront_amount_minor FROM quotes q JOIN project_requests p ON p.project_id=q.project_id WHERE q.status IN ('ISSUED','ACCEPTED') ORDER BY q.created_at DESC LIMIT 50"
    ).all();
    const payments = await env.DB.prepare(
      "SELECT l.ledger_id,l.provider_event_id,l.ledger_state,l.amount_usd,l.currency_code,l.created_at,e.resource_id,e.event_type,e.resource_status FROM payment_ledger l JOIN payment_events e ON e.provider_event_id=l.provider_event_id WHERE l.ledger_state IN ('RECEIVED','RECONCILING','REQUIRES_HUMAN') ORDER BY l.created_at DESC LIMIT 50"
    ).all();
    const paymentOrders = await env.DB.prepare(
      "SELECT payment_order_id,quote_id,project_id,status,amount_minor,currency_code,provider_order_id,provider_approval_url,created_at FROM payment_orders WHERE status='PENDING' ORDER BY created_at DESC LIMIT 50"
    ).all();
    const subscriptions = await env.DB.prepare(
      "SELECT subscription_id,quote_id,project_id,status,amount_minor,currency_code,provider_subscription_id,provider_approval_url,last_payment_at,created_at FROM paypal_subscriptions ORDER BY created_at DESC LIMIT 50"
    ).all();
    return json({
      projects: pending.results || [],
      quotable_projects: quotable.results || [],
      quotes: quotes.results || [],
      payments: payments.results || [],
      payment_orders: paymentOrders.results || [],
      subscriptions: subscriptions.results || [],
    });
  }
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); } catch { return json({ error: "INVALID_APPROVAL_REQUEST" }, 400); }
  const projectId = typeof input.project_id === "string" && /^[0-9a-f-]{36}$/i.test(input.project_id) ? input.project_id : null;
  const ledgerId = typeof input.ledger_id === "string" && /^[0-9a-f-]{36}$/i.test(input.ledger_id) ? input.ledger_id : null;
  const decision = typeof input.decision === "string" ? input.decision.toUpperCase() : "";
  const approvalType = typeof input.approval_type === "string" ? input.approval_type.slice(0, 80) : "policy";
  const reason = typeof input.reason === "string" ? input.reason.slice(0, 500) : "";
  if ((!projectId && !ledgerId) || !new Set(["APPROVED","DENIED","NEEDS_INFO"]).has(decision)) {
    return json({ error: "INVALID_APPROVAL_REQUEST" }, 400);
  }
  if (ledgerId) {
    if (decision === "APPROVED" && !projectId) return json({ error: "PROJECT_REQUIRED_FOR_PAYMENT_MATCH" }, 400);
    if (decision === "APPROVED") return json({ error: "USE_PAYMENT_RECONCILIATION_CONTRACT" }, 409);
    const ledger = await env.DB.prepare(
      "SELECT ledger_id,provider_event_id,ledger_state FROM payment_ledger WHERE ledger_id=? LIMIT 1"
    ).bind(ledgerId).first();
    if (!ledger) return json({ error: "LEDGER_NOT_FOUND" }, 404);
    if (!new Set(["RECEIVED","RECONCILING","REQUIRES_HUMAN"]).has(ledger.ledger_state)) {
      return json({ error: "LEDGER_STATE_NOT_RECONCILABLE" }, 409);
    }
    if (decision === "APPROVED" && ledger.ledger_state !== "REQUIRES_HUMAN") {
      return json({ error: "LEDGER_STATE_NOT_MATCHABLE" }, 409);
    }
    if (projectId) {
      const project = await env.DB.prepare(
        "SELECT project_id FROM project_requests WHERE project_id=? LIMIT 1"
      ).bind(projectId).first();
      if (!project) return json({ error: "PROJECT_NOT_FOUND" }, 404);
    }

    const now = new Date().toISOString();
    const approvalId = crypto.randomUUID();
    const nextLedgerState = decision === "APPROVED" ? "MATCHED" : decision === "DENIED" ? "REJECTED" : "REQUIRES_HUMAN";
    const ledgerNote = decision === "APPROVED"
      ? "Owner reconciled PayPal payment with project. Fulfillment still requires delivery controls."
      : decision === "DENIED"
        ? "Owner rejected PayPal payment reconciliation."
        : "Owner requested more payment reconciliation evidence.";
    const ledgerApprovalType = approvalType === "policy" ? "payment_reconciliation" : approvalType;
    await env.DB.batch([
      env.DB.prepare(INSERT_APPROVAL_SQL).bind(
        approvalId,projectId,ledgerApprovalType,decision,"admin",reason,
        JSON.stringify({ source: "approval_console", ledger_id: ledgerId, provider_event_id: ledger.provider_event_id }),now,
      ),
      env.DB.prepare("UPDATE payment_ledger SET project_id=?,ledger_state=?,notes=?,updated_at=? WHERE ledger_id=?").bind(
        projectId,nextLedgerState,ledgerNote,now,ledgerId,
      ),
    ]);
    return json({ approval_id: approvalId, project_id: projectId, ledger_id: ledgerId, ledger_state: nextLedgerState });
  }

  const existingProject = await env.DB.prepare(
    "SELECT project_id,state,policy_status FROM project_requests WHERE project_id=? LIMIT 1"
  ).bind(projectId).first();
  if (!existingProject) return json({ error: "PROJECT_NOT_FOUND" }, 404);

  if (decision === "APPROVED" && approvalType === "policy") {
    if (!env.PROJECT_WORKFLOW) return json({ error: "PROJECT_WORKFLOW_NOT_CONFIGURED" }, 503);

    const outboxResult = await env.DB.prepare(
      "SELECT workflow_instance_id,status FROM dispatch_outbox WHERE project_id=? ORDER BY created_at"
    ).bind(projectId).all();
    const outboxRows = outboxResult.results || [];
    if (outboxRows.length !== 1) {
      return json({ error: "POLICY_APPROVAL_OUTBOX_CARDINALITY_MISMATCH" }, 409);
    }
    const outbox = outboxRows[0];
    if (outbox.status !== "DISPATCHED" || !outbox.workflow_instance_id) {
      return json({ error: "POLICY_APPROVAL_OUTBOX_NOT_DISPATCHED" }, 409);
    }

    const priorApproval = await env.DB.prepare(
      "SELECT approval_id FROM approval_events WHERE project_id=? AND approval_type='policy' AND decision='APPROVED' ORDER BY created_at DESC LIMIT 1"
    ).bind(projectId).first();

    if (existingProject.state === "POLICY_ALLOWED" && existingProject.policy_status === "ALLOWED") {
      if (!priorApproval?.approval_id) {
        return json({ error: "POLICY_APPROVAL_EVIDENCE_MISSING" }, 409);
      }
      return json({
        approval_id: priorApproval.approval_id,
        project_id: projectId,
        state: "POLICY_ALLOWED",
        policy_status: "ALLOWED",
        workflow_instance_id: outbox.workflow_instance_id,
        replayed: true,
      });
    }

    if (existingProject.state !== "POLICY_CHECK" || existingProject.policy_status !== "REQUIRES_HUMAN") {
      return json({ error: "PROJECT_NOT_AWAITING_POLICY_APPROVAL" }, 409);
    }

    let instance;
    let instanceStatus;
    try {
      instance = await env.PROJECT_WORKFLOW.get(outbox.workflow_instance_id);
      instanceStatus = await instance.status();
    } catch (error) {
      console.error("policy_approval_workflow_lookup_failed", {
        project_id: projectId,
        workflow_instance_id: outbox.workflow_instance_id,
        error: String(error?.name || "Error"),
      });
      return json({ error: "POLICY_APPROVAL_WORKFLOW_UNAVAILABLE" }, 503);
    }
    if (!new Set(["queued","running","waiting"]).has(instanceStatus?.status)) {
      return json({ error: "POLICY_APPROVAL_WORKFLOW_NOT_ACTIVE" }, 409);
    }

    const now = new Date().toISOString();
    let approvalId = priorApproval?.approval_id || null;
    if (!approvalId) {
      approvalId = crypto.randomUUID();
      try {
        await env.DB.batch([
          env.DB.prepare(INSERT_APPROVAL_SQL).bind(
            approvalId,projectId,"policy","APPROVED","admin",reason,
            JSON.stringify({
              source: "approval_console",
              workflow_instance_id: outbox.workflow_instance_id,
              workflow_event_type: "policy-approval",
            }),now,
          ),
        ]);
      } catch (error) {
        console.error("policy_approval_evidence_write_failed", {
          project_id: projectId,
          workflow_instance_id: outbox.workflow_instance_id,
          error: String(error?.name || "Error"),
        });
        return json({ error: "POLICY_APPROVAL_EVIDENCE_WRITE_FAILED" }, 503);
      }
    }

    try {
      await instance.sendEvent({
        type: "policy-approval",
        payload: { approved: true, project_id: projectId },
      });
    } catch (error) {
      console.error("policy_approval_event_delivery_failed", {
        project_id: projectId,
        workflow_instance_id: outbox.workflow_instance_id,
        error: String(error?.name || "Error"),
      });
      return json({
        error: "POLICY_APPROVAL_EVENT_DELIVERY_FAILED",
        approval_id: approvalId,
        replayable: true,
      }, 503);
    }

    return json({
      approval_id: approvalId,
      project_id: projectId,
      state: "POLICY_CHECK",
      policy_status: "REQUIRES_HUMAN",
      workflow_instance_id: outbox.workflow_instance_id,
      workflow_event: "policy-approval",
      replayed: Boolean(priorApproval),
    }, 202);
  }

  const now = new Date().toISOString();
  const approvalId = crypto.randomUUID();
  const nextPolicy = decision === "DENIED" ? "DENIED" : "REQUIRES_HUMAN";
  const nextState = "POLICY_CHECK";
  await env.DB.batch([
    env.DB.prepare(INSERT_APPROVAL_SQL).bind(
      approvalId,projectId,approvalType,decision,"admin",reason,JSON.stringify({ source: "approval_console" }),now,
    ),
    env.DB.prepare("UPDATE project_requests SET state=?,policy_status=?,updated_at=? WHERE project_id=?").bind(
      nextState,nextPolicy,now,projectId,
    ),
  ]);
  return json({ approval_id: approvalId, project_id: projectId, state: nextState, policy_status: nextPolicy });
}

async function findHumanLeadEvent(env, sourceEventId) {
  return env.DB.prepare(
    "SELECT event_id,project_id,stage,created_at FROM lead_lifecycle_events WHERE source='human' AND source_event_id=? LIMIT 1"
  ).bind(sourceEventId).first();
}

function leadEventMatches(event, projectId, stage) {
  return event?.project_id === projectId && event?.stage === stage;
}

export async function handleAdminLeadLifecycle(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); }
  catch { return json({ error: "INVALID_LEAD_LIFECYCLE_REQUEST" }, 400); }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return json({ error: "INVALID_LEAD_LIFECYCLE_REQUEST" }, 400);
  }

  const projectId = typeof input.project_id === "string" && UUID_RE.test(input.project_id)
    ? input.project_id.toLowerCase() : null;
  const sourceEventId = typeof input.source_event_id === "string" && UUID_RE.test(input.source_event_id)
    ? input.source_event_id.toLowerCase() : null;
  const stage = typeof input.stage === "string" ? input.stage : "";
  if (!projectId || !sourceEventId || !LEAD_LIFECYCLE_STAGES.has(stage)) {
    return json({ error: "INVALID_LEAD_LIFECYCLE_REQUEST" }, 400);
  }

  let priorEvent;
  try { priorEvent = await findHumanLeadEvent(env, sourceEventId); }
  catch { return json({ error: "LEAD_LIFECYCLE_UNAVAILABLE" }, 503); }
  if (priorEvent) {
    if (!leadEventMatches(priorEvent, projectId, stage)) {
      return json({ error: "IDEMPOTENCY_KEY_REUSED" }, 409);
    }
    return json({
      event_id: priorEvent.event_id,
      project_id: projectId,
      stage,
      source_event_id: sourceEventId,
      recorded_at: priorEvent.created_at,
      replayed: true,
    });
  }

  let project;
  let currentEvent;
  try {
    project = await env.DB.prepare(
      "SELECT project_id,state,policy_status FROM project_requests WHERE project_id=? LIMIT 1"
    ).bind(projectId).first();
    if (!project) return json({ error: "PROJECT_NOT_FOUND" }, 404);
    if (project.policy_status !== "ALLOWED" || project.state !== "POLICY_ALLOWED") {
      return json({ error: "PROJECT_NOT_COMMERCIALLY_READY" }, 409);
    }
    currentEvent = await env.DB.prepare(
      "SELECT event_id,stage,created_at FROM lead_lifecycle_events WHERE project_id=? ORDER BY created_at DESC,event_id DESC LIMIT 1"
    ).bind(projectId).first();
  } catch {
    return json({ error: "LEAD_LIFECYCLE_UNAVAILABLE" }, 503);
  }

  if (currentEvent?.stage === stage) {
    return json({
      event_id: currentEvent.event_id,
      project_id: projectId,
      stage,
      recorded_at: currentEvent.created_at,
      unchanged: true,
    });
  }

  const eventId = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    const result = await env.DB.prepare(
      "INSERT INTO lead_lifecycle_events (event_id,project_id,stage,source,source_event_id,evidence_json,created_at) VALUES (?,?,?,?,?,?,?)"
    ).bind(
      eventId,projectId,stage,"human",sourceEventId,
      JSON.stringify({ source: "approval_console", actor: "admin" }),now,
    ).run();
    if (result?.success === false) throw new Error("LEAD_EVENT_INSERT_FAILED");
  } catch {
    try { priorEvent = await findHumanLeadEvent(env, sourceEventId); }
    catch { return json({ error: "LEAD_LIFECYCLE_UNAVAILABLE" }, 503); }
    if (priorEvent && leadEventMatches(priorEvent, projectId, stage)) {
      return json({
        event_id: priorEvent.event_id,
        project_id: projectId,
        stage,
        source_event_id: sourceEventId,
        recorded_at: priorEvent.created_at,
        replayed: true,
      });
    }
    if (priorEvent) return json({ error: "IDEMPOTENCY_KEY_REUSED" }, 409);
    return json({ error: "LEAD_LIFECYCLE_UNAVAILABLE" }, 503);
  }

  return json({
    event_id: eventId,
    project_id: projectId,
    stage,
    source_event_id: sourceEventId,
    recorded_at: now,
    replayed: false,
  }, 201);
}


const QUOTE_ID_RE = /^[0-9a-f-]{36}$/i;
const SALES_SERVICE_ID_RE = /^[a-z0-9-]{1,64}$/;
const MAX_QUOTE_ITEMS = 20;
const MAX_MINOR_AMOUNT = 100_000_000;

function normalizeCurrency(value) {
  const currency = String(value || "USD").trim().toUpperCase();
  if (currency !== "USD") throw new Error("UNSUPPORTED_CURRENCY");
  return currency;
}

function normalizeQuoteItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_QUOTE_ITEMS) {
    throw new Error("INVALID_QUOTE_ITEMS");
  }
  let total = 0;
  const normalized = items.map((item) => {
    const serviceId = String(item?.service_id || "").trim();
    const description = String(item?.description || serviceId).trim().slice(0, 160);
    const quantity = Number(item?.quantity ?? 1);
    const unitAmountMinor = Number(item?.unit_amount_minor);
    if (!SALES_SERVICE_ID_RE.test(serviceId) || !description) throw new Error("INVALID_QUOTE_ITEM");
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) throw new Error("INVALID_QUOTE_ITEM_QUANTITY");
    if (!Number.isSafeInteger(unitAmountMinor) || unitAmountMinor < 0 || unitAmountMinor > MAX_MINOR_AMOUNT) {
      throw new Error("INVALID_QUOTE_ITEM_AMOUNT");
    }
    const pricing = resolveCatalogPrice({
      serviceId,
      priceComponent: item?.price_component,
      unitAmountMinor,
    });
    const lineAmountMinor = quantity * unitAmountMinor;
    if (!Number.isSafeInteger(lineAmountMinor) || lineAmountMinor > MAX_MINOR_AMOUNT) {
      throw new Error("INVALID_QUOTE_TOTAL");
    }
    total += lineAmountMinor;
    if (!Number.isSafeInteger(total) || total > MAX_MINOR_AMOUNT) throw new Error("INVALID_QUOTE_TOTAL");
    return {
      serviceId,
      priceComponent: pricing.priceComponent,
      catalogVersion: pricing.catalogVersion,
      description,
      quantity,
      unitAmountMinor,
      lineAmountMinor,
    };
  });
  return { items: normalized, totalAmountMinor: total };
}

function providerAmountToMinor(value) {
  const text = String(value || "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error("PAYMENT_AMOUNT_INVALID");
  const [whole, fraction = ""] = text.split(".");
  const minor = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  if (!Number.isSafeInteger(minor) || minor < 0 || minor > MAX_MINOR_AMOUNT) {
    throw new Error("PAYMENT_AMOUNT_INVALID");
  }
  return minor;
}


async function persistIssuedQuote(env, { projectId, currency, normalized, expiresAt = null }) {
  const versionRow = await env.DB.prepare(
    "SELECT COALESCE(MAX(version),0) AS version FROM quotes WHERE project_id=?"
  ).bind(projectId).first();
  const version = Number(versionRow?.version || 0) + 1;
  const quoteId = crypto.randomUUID();
  const now = new Date().toISOString();

  const statements = [
    env.DB.prepare(
      "INSERT INTO quotes (quote_id,project_id,version,status,currency_code,total_amount_minor,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(quoteId,projectId,version,"ISSUED",currency,normalized.totalAmountMinor,expiresAt,now,now),
    ...normalized.items.map((item) => env.DB.prepare(
      "INSERT INTO quote_items (quote_item_id,quote_id,service_id,price_component,catalog_version,description,quantity,unit_amount_minor,line_amount_minor,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
    ).bind(
      crypto.randomUUID(),quoteId,item.serviceId,item.priceComponent,item.catalogVersion,
      item.description,item.quantity,item.unitAmountMinor,item.lineAmountMinor,now,
    )),
    env.DB.prepare(
      "UPDATE project_requests SET state='QUOTED',updated_at=? WHERE project_id=? AND policy_status='ALLOWED'"
    ).bind(now,projectId),
  ];
  await env.DB.batch(statements);
  return {
    quote_id:quoteId,
    project_id:projectId,
    version,
    status:"ISSUED",
    currency_code:currency,
    total_amount_minor:normalized.totalAmountMinor,
    external_side_effect:false,
  };
}

export async function handleAdminQuoteCreate(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  let normalized;
  try {
    input = await readJsonWithLimit(request);
    normalized = normalizeQuoteItems(input.items);
  } catch (error) {
    return json({ error: String(error?.message || "INVALID_QUOTE_REQUEST") }, 400);
  }

  const projectId = typeof input.project_id === "string" && QUOTE_ID_RE.test(input.project_id) ? input.project_id : null;
  if (!projectId) return json({ error: "INVALID_PROJECT_ID" }, 400);

  let currency;
  try { currency = normalizeCurrency(input.currency_code); }
  catch (error) { return json({ error: String(error.message) }, 400); }

  const project = await env.DB.prepare(
    "SELECT project_id,state,policy_status FROM project_requests WHERE project_id=? LIMIT 1"
  ).bind(projectId).first();
  if (!project) return json({ error: "PROJECT_NOT_FOUND" }, 404);
  if (project.policy_status !== "ALLOWED" || !new Set(["POLICY_ALLOWED","QUOTED"]).has(project.state)) {
    return json({ error: "PROJECT_NOT_QUOTABLE" }, 409);
  }

  const expiresAt = typeof input.expires_at === "string" && !Number.isNaN(Date.parse(input.expires_at))
    ? new Date(input.expires_at).toISOString()
    : null;
  return json(await persistIssuedQuote(env, {
    projectId,
    currency,
    normalized,
    expiresAt,
  }), 201);
}

export async function handleAdminCatalogQuoteCreate(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); }
  catch { return json({ error: "INVALID_CATALOG_QUOTE_REQUEST" }, 400); }

  const projectId = typeof input.project_id === "string" && QUOTE_ID_RE.test(input.project_id) ? input.project_id : null;
  if (!projectId) return json({ error: "INVALID_PROJECT_ID" }, 400);

  const project = await env.DB.prepare(
    "SELECT project_id,service_ids_json,state,policy_status FROM project_requests WHERE project_id=? LIMIT 1"
  ).bind(projectId).first();
  if (!project) return json({ error: "PROJECT_NOT_FOUND" }, 404);
  if (project.policy_status !== "ALLOWED" || project.state !== "POLICY_ALLOWED") {
    return json({ error: "PROJECT_NOT_READY_FOR_CATALOG_QUOTE" }, 409);
  }

  let serviceIds;
  let normalized;
  try {
    serviceIds = JSON.parse(project.service_ids_json);
    normalized = normalizeQuoteItems(buildCatalogQuoteItems(serviceIds));
  } catch (error) {
    return json({ error: String(error?.message || "INVALID_PROJECT_SERVICE_IDS") }, 400);
  }

  const result = await persistIssuedQuote(env, {
    projectId,
    currency:"USD",
    normalized,
    expiresAt:null,
  });
  return json({
    ...result,
    quote_source:"CANONICAL_SERVICE_CATALOG",
  }, 201);
}

const ACCEPTABLE_QUOTE_PROJECT_STATES = new Set(["QUOTED","POLICY_ALLOWED"]);

function quoteAcceptanceReadiness(quote, nowIso = new Date().toISOString()) {
  if (!quote) return { ready:false, code:"QUOTE_NOT_FOUND" };
  if (quote.status !== "ISSUED") return { ready:false, code:"QUOTE_NOT_ISSUED" };
  if (quote.policy_status !== "ALLOWED") return { ready:false, code:"POLICY_NOT_ALLOWED" };
  if (!ACCEPTABLE_QUOTE_PROJECT_STATES.has(quote.project_state)) {
    return { ready:false, code:"PROJECT_STATE_NOT_ACCEPTABLE" };
  }
  if (quote.expires_at && Date.parse(quote.expires_at) <= Date.parse(nowIso)) {
    return { ready:false, code:"QUOTE_EXPIRED" };
  }
  return { ready:true, code:"QUOTE_ACCEPTANCE_READY" };
}

export async function handleAdminQuoteAcceptanceReadiness(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  const url = new URL(request.url);
  const quoteId = typeof url.searchParams.get("quote_id") === "string" && QUOTE_ID_RE.test(url.searchParams.get("quote_id"))
    ? url.searchParams.get("quote_id")
    : null;
  if (!quoteId) return json({ error: "INVALID_QUOTE_ID" }, 400);

  const quote = await env.DB.prepare(
    "SELECT q.quote_id,q.project_id,q.status,q.expires_at,p.state AS project_state,p.policy_status FROM quotes q JOIN project_requests p ON p.project_id=q.project_id WHERE q.quote_id=? LIMIT 1"
  ).bind(quoteId).first();
  const readiness = quoteAcceptanceReadiness(quote);
  if (!quote) return json({ ready:false, code:readiness.code, quote_id:quoteId }, 404);

  return json({
    ready:readiness.ready,
    code:readiness.code,
    quote_id:quote.quote_id,
    quote_status:quote.status,
    project_state:quote.project_state,
    policy_status:quote.policy_status,
    expired:readiness.code === "QUOTE_EXPIRED",
  }, 200);
}

export async function handleAdminQuoteAcceptance(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); }
  catch { return json({ error: "INVALID_QUOTE_ACCEPTANCE" }, 400); }
  const quoteId = typeof input.quote_id === "string" && QUOTE_ID_RE.test(input.quote_id) ? input.quote_id : null;
  const evidence = typeof input.acceptance_evidence === "string" ? input.acceptance_evidence.trim().slice(0, 500) : "";
  if (!quoteId || !evidence) return json({ error: "QUOTE_ACCEPTANCE_EVIDENCE_REQUIRED" }, 400);

  const quote = await env.DB.prepare(
    "SELECT q.quote_id,q.project_id,q.status,q.expires_at,p.state AS project_state,p.policy_status FROM quotes q JOIN project_requests p ON p.project_id=q.project_id WHERE q.quote_id=? LIMIT 1"
  ).bind(quoteId).first();
  const now = new Date().toISOString();
  const readiness = quoteAcceptanceReadiness(quote, now);
  if (!quote) return json({ error: "QUOTE_NOT_FOUND" }, 404);
  if (!readiness.ready && readiness.code !== "QUOTE_EXPIRED") {
    return json({ error: "QUOTE_NOT_ACCEPTABLE" }, 409);
  }
  if (readiness.code === "QUOTE_EXPIRED") {
    await env.DB.prepare(
      "UPDATE quotes SET status='EXPIRED',updated_at=? WHERE quote_id=? AND status='ISSUED'"
    ).bind(now,quoteId).run();
    return json({ error: "QUOTE_EXPIRED" }, 409);
  }

  const approvalId = crypto.randomUUID();
  try {
    await env.DB.batch([
      env.DB.prepare(INSERT_APPROVAL_SQL).bind(
        approvalId,quote.project_id,"quote_acceptance","APPROVED","admin",
        "Operator recorded customer quote acceptance.",
        JSON.stringify({ quote_id:quoteId, acceptance_evidence:evidence }),now,
      ),
      env.DB.prepare("UPDATE quotes SET status='ACCEPTED',accepted_at=?,updated_at=? WHERE quote_id=? AND status='ISSUED'")
        .bind(now,now,quoteId),
      env.DB.prepare("UPDATE project_requests SET state='CUSTOMER_APPROVED',updated_at=? WHERE project_id=?")
        .bind(now,quote.project_id),
    ]);
  } catch (error) {
    console.error("quote_acceptance_persistence_failed", {
      quote_id:quoteId,
      project_id:quote.project_id,
      error_name:String(error?.name || error?.constructor?.name || "Error").slice(0, 80),
    });
    return json({ error: "QUOTE_ACCEPTANCE_PERSISTENCE_FAILED" }, 503);
  }

  return json({
    quote_id:quoteId,
    project_id:quote.project_id,
    quote_status:"ACCEPTED",
    project_state:"CUSTOMER_APPROVED",
    approval_id:approvalId,
  }, 200);
}

export async function handleAdminSubscriptionCreate(request, env, deps = {}) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); }
  catch { return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400); }
  const quoteId = typeof input.quote_id === "string" && QUOTE_ID_RE.test(input.quote_id) ? input.quote_id : null;
  if (!quoteId) return json({ error: "INVALID_QUOTE_ID" }, 400);

  const quote = await env.DB.prepare(
    "SELECT q.quote_id,q.project_id,q.status,q.currency_code,p.state AS project_state,p.policy_status FROM quotes q JOIN project_requests p ON p.project_id=q.project_id WHERE q.quote_id=? LIMIT 1"
  ).bind(quoteId).first();
  if (!quote) return json({ error: "QUOTE_NOT_FOUND" }, 404);
  if (quote.status !== "ACCEPTED" || quote.policy_status !== "ALLOWED" || quote.project_state !== "PAID") {
    return json({ error:"INITIAL_PAYMENT_REQUIRED" },409);
  }

  const monthly = await env.DB.prepare(
    "SELECT service_id,description,line_amount_minor FROM quote_items WHERE quote_id=? AND price_component IN ('monthly','monthly_pack') ORDER BY created_at"
  ).bind(quoteId).all();
  const items = monthly.results || [];
  const amountMinor = items.reduce((sum,item) => sum + Number(item.line_amount_minor),0);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 1_000_000) {
    return json({ error: amountMinor <= 0 ? "QUOTE_HAS_NO_MONTHLY_SERVICES" : "PAYPAL_SUBSCRIPTION_AMOUNT_OUT_OF_RANGE" }, 409);
  }
  if (!envFlagTrue(env, "PAYPAL_SUBSCRIPTIONS_ENABLED")) return json({ error:"PAYPAL_SUBSCRIPTIONS_DISABLED" }, 409);

  let providerGate;
  try { providerGate = validatePayPalOrderCreation(env); }
  catch (error) { return json({ error:String(error?.message || "PAYPAL_SUBSCRIPTION_NOT_CONFIGURED") }, 503); }
  if (!providerGate.enabled) return json({ error:"PAYPAL_SUBSCRIPTION_PROVIDER_DISABLED" }, 409);

  let existing = await env.DB.prepare(
    "SELECT subscription_id,status,amount_minor,currency_code,provider_subscription_id,provider_approval_url FROM paypal_subscriptions WHERE quote_id=? LIMIT 1"
  ).bind(quoteId).first();
  if (existing?.provider_subscription_id) {
    return json({
      subscription_id:existing.subscription_id,quote_id:quoteId,project_id:quote.project_id,
      status:existing.status,amount_minor:existing.amount_minor,currency_code:existing.currency_code,
      provider_subscription_id:existing.provider_subscription_id,
      approval_url:existing.provider_approval_url || null,replayed:true,
    },200);
  }

  let subscriptionId = existing?.subscription_id || crypto.randomUUID();
  const now = new Date().toISOString();
  if (!existing) {
    try {
      await env.DB.prepare(
        "INSERT INTO paypal_subscriptions (subscription_id,quote_id,project_id,provider,status,amount_minor,currency_code,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
      ).bind(subscriptionId,quoteId,quote.project_id,"paypal","PENDING",amountMinor,quote.currency_code,now,now).run();
    } catch {
      existing = await env.DB.prepare(
        "SELECT subscription_id,status,amount_minor,currency_code,provider_subscription_id,provider_approval_url FROM paypal_subscriptions WHERE quote_id=? LIMIT 1"
      ).bind(quoteId).first();
      if (!existing) return json({ error:"SUBSCRIPTION_RECORD_CREATE_FAILED" },503);
      subscriptionId = existing.subscription_id;
      if (existing.provider_subscription_id) {
        return json({ subscription_id:existing.subscription_id,quote_id:quoteId,project_id:quote.project_id,status:existing.status,amount_minor:existing.amount_minor,currency_code:existing.currency_code,provider_subscription_id:existing.provider_subscription_id,approval_url:existing.provider_approval_url || null,replayed:true },200);
      }
    }
  }

  let provider;
  try {
    provider = await createPayPalMonthlySubscription(env,{
      subscriptionId,quoteId,amountMinor,
      serviceNames:items.map(item=>item.description || item.service_id).join(", "),
    },deps.fetchImpl);
  } catch (error) {
    console.error("paypal_subscription_create_failed",{error_code:String(error?.message || "PAYPAL_SUBSCRIPTION_CREATE_FAILED").slice(0,80)});
    return json({ error:String(error?.message || "PAYPAL_SUBSCRIPTION_CREATE_FAILED"),subscription_id:subscriptionId,retryable:true },502);
  }
  const updatedAt = new Date().toISOString();
  await env.DB.prepare(
    "UPDATE paypal_subscriptions SET provider_product_id=?,provider_plan_id=?,provider_subscription_id=?,provider_approval_url=?,status='APPROVAL_PENDING',last_event_type=?,updated_at=? WHERE subscription_id=? AND provider_subscription_id=''"
  ).bind(provider.productId,provider.planId,provider.providerSubscriptionId,provider.approvalUrl,"CREATED_BY_JADEL",updatedAt,subscriptionId).run();
  return json({
    subscription_id:subscriptionId,quote_id:quoteId,project_id:quote.project_id,
    status:"APPROVAL_PENDING",amount_minor:amountMinor,currency_code:quote.currency_code,
    provider_subscription_id:provider.providerSubscriptionId,approval_url:provider.approvalUrl,
    provider_environment:providerGate.environment,buyer_approval_required:true,
    provider_call_performed:true,replayed:false,
  },201);
}

export async function handleAdminPaymentOrderCreate(request, env, deps = {}) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); }
  catch { return json({ error: "INVALID_PAYMENT_ORDER_REQUEST" }, 400); }
  const quoteId = typeof input.quote_id === "string" && QUOTE_ID_RE.test(input.quote_id) ? input.quote_id : null;
  if (!quoteId) return json({ error: "INVALID_QUOTE_ID" }, 400);

  const quote = await env.DB.prepare(
    "SELECT q.quote_id,q.project_id,q.status,q.currency_code,q.total_amount_minor,p.state AS project_state,p.policy_status FROM quotes q JOIN project_requests p ON p.project_id=q.project_id WHERE q.quote_id=? LIMIT 1"
  ).bind(quoteId).first();
  if (!quote) return json({ error: "QUOTE_NOT_FOUND" }, 404);
  if (quote.status !== "ACCEPTED" || quote.policy_status !== "ALLOWED" || quote.project_state !== "CUSTOMER_APPROVED") {
    return json({ error: "QUOTE_NOT_READY_FOR_PAYMENT" }, 409);
  }
  const recurringRow = await env.DB.prepare(
    "SELECT COALESCE(SUM(line_amount_minor),0) AS amount_minor FROM quote_items WHERE quote_id=? AND price_component IN ('monthly','monthly_pack')"
  ).bind(quoteId).first();
  const recurringAmountMinor = Number(recurringRow?.amount_minor || 0);
  const upfrontAmountMinor = Number(quote.total_amount_minor) - recurringAmountMinor;
  if (!Number.isSafeInteger(recurringAmountMinor) || recurringAmountMinor < 0 ||
      !Number.isSafeInteger(upfrontAmountMinor) || upfrontAmountMinor <= 0) {
    return json({ error:"UPFRONT_PAYMENT_AMOUNT_INVALID" },409);
  }
  const payableQuote = { ...quote, total_amount_minor:upfrontAmountMinor };

  let providerGate = { enabled: false, environment: null };
  try {
    providerGate = validatePayPalOrderCreation(env);
  } catch (error) {
    const code = String(error?.message || "PAYPAL_ORDER_CREATION_NOT_CONFIGURED");
    const policyDenied = new Set([
      "PAYPAL_LIVE_ORDER_CREATION_DISABLED",
      "PAYPAL_PRODUCTION_NOT_AUTHORIZED",
      "PAYPAL_AUTONOMOUS_CAPITAL_NOT_ALLOWED",
    ]);
    return json({ error: code }, policyDenied.has(code) ? 409 : 503);
  }
  const providerEnabled = providerGate.enabled;
  const providerEnvironment = providerGate.environment;
  if (providerEnabled && providerEnvironment === "live") {
    const captureLimit = paypalAutomaticCaptureLimitMinor(env);
    const quoteAmount = Number(upfrontAmountMinor);
    if (captureLimit === null || !Number.isSafeInteger(quoteAmount) || quoteAmount <= 0 || quoteAmount > captureLimit) {
      return json({ error:"PAYPAL_LIVE_CAPTURE_LIMIT_EXCEEDED", max_amount_minor:captureLimit }, 409);
    }
  }

  let existing = await env.DB.prepare(
    "SELECT payment_order_id,status,provider_order_id,provider_approval_url,amount_minor,currency_code,project_id FROM payment_orders WHERE quote_id=? AND status IN ('PENDING','COMPLETED') ORDER BY created_at DESC LIMIT 1"
  ).bind(quoteId).first();

  if (existing?.status === "COMPLETED") {
    return json({ error:"PAYMENT_ORDER_ALREADY_COMPLETED", payment_order_id:existing.payment_order_id }, 409);
  }
  if (existing && !providerEnabled) {
    return json({ error:"PAYMENT_ORDER_ALREADY_EXISTS", payment_order_id:existing.payment_order_id }, 409);
  }
  if (existing?.provider_order_id) {
    return json({
      payment_order_id:existing.payment_order_id,
      quote_id:quoteId,
      project_id:quote.project_id,
      status:"PENDING",
      amount_minor:existing.amount_minor,
      currency_code:existing.currency_code,
      provider:"paypal",
      provider_order_id:existing.provider_order_id,
      approval_url:existing.provider_approval_url || null,
      provider_environment:providerEnvironment,
      provider_call_performed:false,
      capture_performed:false,
      financial_execution_authorized:false,
      replayed:true,
    }, 200);
  }

  let paymentOrderId = existing?.payment_order_id || crypto.randomUUID();
  let replayedInternal = Boolean(existing);
  const now = new Date().toISOString();

  if (!existing) {
    try {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO payment_orders (payment_order_id,quote_id,project_id,provider,provider_order_id,status,amount_minor,currency_code,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
        ).bind(paymentOrderId,quoteId,quote.project_id,"paypal","", "PENDING",upfrontAmountMinor,quote.currency_code,now,now),
        env.DB.prepare("UPDATE project_requests SET state='PAYMENT_PENDING',updated_at=? WHERE project_id=?")
          .bind(now,quote.project_id),
      ]);
    } catch (error) {
      const raced = await env.DB.prepare(
        "SELECT payment_order_id,status,provider_order_id,provider_approval_url,amount_minor,currency_code,project_id FROM payment_orders WHERE quote_id=? LIMIT 1"
      ).bind(quoteId).first();
      if (!raced) throw error;
      if (!providerEnabled || raced.status !== "PENDING") {
        return json({ error:"PAYMENT_ORDER_ALREADY_EXISTS", payment_order_id:raced.payment_order_id }, 409);
      }
      if (raced.provider_order_id) {
        return json({
          payment_order_id:raced.payment_order_id,
          quote_id:quoteId,
          project_id:quote.project_id,
          status:"PENDING",
          amount_minor:raced.amount_minor,
          currency_code:raced.currency_code,
          provider:"paypal",
          provider_order_id:raced.provider_order_id,
          approval_url:raced.provider_approval_url || null,
          provider_environment:providerEnvironment,
          provider_call_performed:false,
          capture_performed:false,
          financial_execution_authorized:false,
          replayed:true,
        }, 200);
      }
      paymentOrderId = raced.payment_order_id;
      existing = raced;
      replayedInternal = true;
    }
  }

  if (!providerEnabled) {
    return json({
      payment_order_id:paymentOrderId,
      quote_id:quoteId,
      project_id:quote.project_id,
      status:"PENDING",
      amount_minor:upfrontAmountMinor,
      currency_code:quote.currency_code,
      provider:"paypal",
      provider_call_performed:false,
      capture_performed:false,
      financial_execution_authorized:false,
    }, 201);
  }

  let provider;
  try {
    provider = await createPayPalOrder(env, paymentOrderId, payableQuote, deps.fetchImpl);
  } catch (error) {
    return json({
      error:String(error?.message || "PAYPAL_ORDER_CREATE_FAILED"),
      payment_order_id:paymentOrderId,
      retryable:true,
      provider_environment:providerEnvironment,
      capture_performed:false,
      financial_execution_authorized:false,
    }, 502);
  }

  try {
    await env.DB.prepare(
      "UPDATE payment_orders SET provider_order_id=?,provider_approval_url=?,updated_at=? WHERE payment_order_id=? AND provider_order_id=''"
    ).bind(provider.providerOrderId,provider.approvalUrl,new Date().toISOString(),paymentOrderId).run();
  } catch {
    return json({
      error:"PAYPAL_ORDER_PERSIST_FAILED",
      payment_order_id:paymentOrderId,
      provider_order_id:provider.providerOrderId,
      retryable:true,
      provider_environment:providerEnvironment,
      capture_performed:false,
      financial_execution_authorized:false,
    }, 503);
  }

  return json({
    payment_order_id:paymentOrderId,
    quote_id:quoteId,
    project_id:quote.project_id,
    status:"PENDING",
    amount_minor:upfrontAmountMinor,
    currency_code:quote.currency_code,
    provider:"paypal",
    provider_order_id:provider.providerOrderId,
    approval_url:provider.approvalUrl,
    provider_status:provider.providerStatus,
    provider_environment:providerEnvironment,
    provider_call_performed:true,
    capture_performed:false,
    financial_execution_authorized:false,
    replayed:replayedInternal,
  }, replayedInternal ? 200 : 201);
}

export async function handleAdminPaymentReconciliation(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  let input;
  try { input = await readJsonWithLimit(request); } catch { return json({ error: "INVALID_RECONCILIATION_REQUEST" }, 400); }
  const projectId = typeof input.project_id === "string" && QUOTE_ID_RE.test(input.project_id) ? input.project_id : null;
  const ledgerId = typeof input.ledger_id === "string" && QUOTE_ID_RE.test(input.ledger_id) ? input.ledger_id : null;
  const paymentOrderId = typeof input.payment_order_id === "string" && QUOTE_ID_RE.test(input.payment_order_id) ? input.payment_order_id : null;
  const decision = typeof input.decision === "string" ? input.decision.toUpperCase() : "";
  const reason = typeof input.reason === "string" ? input.reason.slice(0, 500) : "";
  if (!projectId || !ledgerId || !new Set(["MATCHED","REJECTED"]).has(decision)) {
    return json({ error: "INVALID_RECONCILIATION_REQUEST" }, 400);
  }
  if (decision === "MATCHED" && !paymentOrderId) {
    return json({ error: "PAYMENT_ORDER_REQUIRED_FOR_SETTLEMENT" }, 400);
  }

  const project = await env.DB.prepare(
    "SELECT project_id,state,policy_status FROM project_requests WHERE project_id=? LIMIT 1"
  ).bind(projectId).first();
  if (!project) return json({ error: "PROJECT_NOT_FOUND" }, 404);

  const ledger = await env.DB.prepare(
    "SELECT l.ledger_id,l.project_id,l.ledger_state,l.provider_event_id,l.amount_usd,l.currency_code,e.verification_status,e.event_type FROM payment_ledger l JOIN payment_events e ON e.provider_event_id=l.provider_event_id WHERE l.ledger_id=? LIMIT 1"
  ).bind(ledgerId).first();
  if (!ledger) return json({ error: "PAYMENT_LEDGER_NOT_FOUND" }, 404);
  if (ledger.verification_status !== "VERIFIED") return json({ error: "PAYMENT_EVENT_NOT_VERIFIED" }, 409);

  if (ledger.ledger_state === "MATCHED") {
    if (decision === "MATCHED" && ledger.project_id === projectId) {
      const settlement = await env.DB.prepare(
        "SELECT settlement_id,payment_order_id FROM sales_settlements WHERE ledger_id=? LIMIT 1"
      ).bind(ledgerId).first();
      if (settlement?.payment_order_id === paymentOrderId) {
        return json({
          settlement_id:settlement.settlement_id,
          ledger_id:ledgerId,
          payment_order_id:paymentOrderId,
          project_id:projectId,
          ledger_state:"MATCHED",
          project_state:"PAID",
          replayed:true,
        }, 200);
      }
    }
    return json({ error: "PAYMENT_LEDGER_ALREADY_MATCHED" }, 409);
  }
  if (ledger.ledger_state === "REJECTED") {
    return json({ error: "PAYMENT_LEDGER_TERMINAL" }, 409);
  }

  if (decision === "REJECTED") {
    const now = new Date().toISOString();
    const approvalId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(INSERT_APPROVAL_SQL).bind(
        approvalId,projectId,"payment_reconciliation","DENIED","admin",reason,
        JSON.stringify({ ledger_id:ledgerId, provider_event_id:ledger.provider_event_id, source:"approval_console" }),now,
      ),
      env.DB.prepare(
        "UPDATE payment_ledger SET project_id=?,ledger_state='REJECTED',notes=?,updated_at=? WHERE ledger_id=?"
      ).bind(projectId,reason,now,ledgerId),
    ]);
    return json({
      reconciliation_approval_id:approvalId,
      ledger_id:ledgerId,
      project_id:projectId,
      ledger_state:"REJECTED",
      replayed:false,
    }, 200);
  }

  if (ledger.ledger_state !== "REQUIRES_HUMAN") {
    return json({ error: "PAYMENT_LEDGER_NOT_SETTLEABLE" }, 409);
  }
  if (!new Set(["PAYMENT.CAPTURE.COMPLETED","PAYMENT.SALE.COMPLETED"]).has(ledger.event_type)) {
    return json({ error: "PAYMENT_EVENT_NOT_COMPLETED" }, 409);
  }

  const paymentOrder = await env.DB.prepare(
    "SELECT po.payment_order_id,po.quote_id,po.project_id,po.status,po.amount_minor,po.currency_code,q.status AS quote_status FROM payment_orders po JOIN quotes q ON q.quote_id=po.quote_id WHERE po.payment_order_id=? LIMIT 1"
  ).bind(paymentOrderId).first();
  if (!paymentOrder) return json({ error: "PAYMENT_ORDER_NOT_FOUND" }, 404);
  if (paymentOrder.project_id !== projectId) return json({ error: "PAYMENT_ORDER_PROJECT_MISMATCH" }, 409);
  if (paymentOrder.status !== "PENDING" || paymentOrder.quote_status !== "ACCEPTED") {
    return json({ error: "PAYMENT_ORDER_NOT_SETTLEABLE" }, 409);
  }
  if (project.policy_status !== "ALLOWED" || project.state !== "PAYMENT_PENDING") {
    return json({ error: "PROJECT_NOT_READY_FOR_SETTLEMENT" }, 409);
  }

  let providerAmountMinor;
  try { providerAmountMinor = providerAmountToMinor(ledger.amount_usd); }
  catch (error) { return json({ error: String(error.message) }, 409); }
  const ledgerCurrency = String(ledger.currency_code || "").toUpperCase();
  if (providerAmountMinor !== Number(paymentOrder.amount_minor) || ledgerCurrency !== paymentOrder.currency_code) {
    return json({ error: "PAYMENT_ORDER_AMOUNT_OR_CURRENCY_MISMATCH" }, 409);
  }

  const now = new Date().toISOString();
  const approvalId = crypto.randomUUID();
  const settlementId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(INSERT_APPROVAL_SQL).bind(
      approvalId,projectId,"payment_reconciliation","APPROVED","admin",reason,
      JSON.stringify({
        ledger_id:ledgerId,
        payment_order_id:paymentOrderId,
        quote_id:paymentOrder.quote_id,
        provider_event_id:ledger.provider_event_id,
        source:"approval_console"
      }),now,
    ),
    env.DB.prepare(
      "UPDATE payment_ledger SET project_id=?,ledger_state='MATCHED',notes=?,updated_at=? WHERE ledger_id=? AND ledger_state='REQUIRES_HUMAN'"
    ).bind(projectId,reason,now,ledgerId),
    env.DB.prepare(
      "UPDATE payment_orders SET status='COMPLETED',updated_at=? WHERE payment_order_id=? AND status='PENDING'"
    ).bind(now,paymentOrderId),
    env.DB.prepare(
      "INSERT INTO sales_settlements (settlement_id,payment_order_id,ledger_id,provider_event_id,amount_minor,currency_code,status,created_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind(settlementId,paymentOrderId,ledgerId,ledger.provider_event_id,providerAmountMinor,ledgerCurrency,"MATCHED",now),
    env.DB.prepare(
      "UPDATE project_requests SET state='PAID',updated_at=? WHERE project_id=? AND state='PAYMENT_PENDING'"
    ).bind(now,projectId),
  ]);
  return json({
    reconciliation_approval_id:approvalId,
    settlement_id:settlementId,
    ledger_id:ledgerId,
    payment_order_id:paymentOrderId,
    quote_id:paymentOrder.quote_id,
    project_id:projectId,
    ledger_state:"MATCHED",
    project_state:"PAID",
    replayed:false,
  }, 200);
}

export async function handleRevenueAgentOpportunities(request, env) {
  if (!revenueAgentConfigured(env)) return json({ error: "REVENUE_AGENT_NOT_CONFIGURED" }, 503);
  if (!await requireRevenueAgent(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  try {
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") || "50");
    const feed = await loadApprovedOpportunityFeed(env.DB, limit);
    return json({
      ...feed,
      generated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("revenue_agent_opportunity_feed_failed", { error: String(error?.name || "Error") });
    return json({ error: "REVENUE_AGENT_FEED_UNAVAILABLE" }, 503);
  }
}

export async function handleRevenueRuntimeAuthorization(request, env) {
  if (!revenueAgentConfigured(env)) return json({ error: "REVENUE_AGENT_NOT_CONFIGURED" }, 503);
  if (!await requireRevenueAgent(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  if (!env.REVENUE_RUNTIME_HMAC_KEY) return json({ error: "REVENUE_RUNTIME_SIGNING_NOT_CONFIGURED" }, 503);

  let input;
  try {
    input = await readJsonWithLimit(request);
    const envelope = await buildRevenueRuntimeAuthorization(
      env.DB,
      input,
      env.REVENUE_RUNTIME_HMAC_KEY,
    );
    return json({
      authorization: envelope,
      authority: "PREPARE_ONLY",
      generated_at: new Date().toISOString(),
    }, 201);
  } catch (error) {
    const code = String(error?.message || "REVENUE_AUTHORIZATION_FAILED");
    const denied = new Set([
      "PROJECT_POLICY_NOT_ALLOWED",
      "APPROVAL_EVIDENCE_MISSING",
      "MATCHED_PAYMENT_OR_ESCROW_REQUIRED",
    ]);
    const invalid = code.startsWith("INVALID_");
    const status = denied.has(code) ? 409 : invalid ? 400 : code === "REVENUE_RUNTIME_HMAC_KEY_NOT_CONFIGURED" ? 503 : 400;
    return json({ error: code }, status);
  }
}

export async function handleAdminRevenueIntelligence(request, env) {
  if (!adminConfigured(env)) return json({ error: "ADMIN_NOT_CONFIGURED" }, 503);
  if (!await requireAdmin(request, env)) return json({ error: "UNAUTHORIZED" }, 401, { "www-authenticate": "Bearer" });
  if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  try {
    const view = await buildRuntimeRevenueView(env.DB);
    return json({
      ...view,
      generated_at: new Date().toISOString(),
      authority: "RECOMMEND_ONLY",
      production_authorized: false,
    });
  } catch (error) {
    console.error("revenue_intelligence_read_failed", { error: String(error?.name || "Error") });
    return json({ error: "REVENUE_INTELLIGENCE_UNAVAILABLE" }, 503);
  }
}

async function dispatchOutbox(env) {
  if (!env.DB || !env.PROJECT_WORKFLOW) return;
  const pending = await env.DB.prepare(
    "SELECT outbox_id,project_id,workflow_instance_id,attempts FROM dispatch_outbox WHERE status='PENDING' ORDER BY created_at LIMIT 20"
  ).all();
  for (const row of pending.results || []) {
    const now = new Date().toISOString();
    try {
      await env.PROJECT_WORKFLOW.create({ id: row.workflow_instance_id, params: { project_id: row.project_id } });
      await env.DB.batch([
        env.DB.prepare("UPDATE dispatch_outbox SET status='DISPATCHED',attempts=attempts+1,updated_at=? WHERE outbox_id=? AND status='PENDING'").bind(now,row.outbox_id),
        env.DB.prepare("UPDATE project_requests SET state='POLICY_CHECK',updated_at=? WHERE project_id=? AND state='VALIDATED'").bind(now,row.project_id),
      ]);
    } catch (error) {
      try {
        const instance = await env.PROJECT_WORKFLOW.get(row.workflow_instance_id);
        await instance.status();
        await env.DB.batch([
          env.DB.prepare("UPDATE dispatch_outbox SET status='DISPATCHED',attempts=attempts+1,updated_at=? WHERE outbox_id=?").bind(now,row.outbox_id),
          env.DB.prepare("UPDATE project_requests SET state='POLICY_CHECK',updated_at=? WHERE project_id=? AND state='VALIDATED'").bind(now,row.project_id),
        ]);
      } catch {
        await env.DB.prepare("UPDATE dispatch_outbox SET attempts=attempts+1,last_error=?,updated_at=? WHERE outbox_id=?").bind(String(error).slice(0,500),now,row.outbox_id).run();
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/v1/admin/")) {
      if (!exactPublicOrigin(request, env)) return new Response(null, { status: 403, headers: baseHeaders() });
      return new Response(null, { status: 204, headers: baseHeaders(adminCorsHeaders(origin, env)) });
    }
    if (request.method === "OPTIONS" && url.pathname === "/api/v1/project-requests") {
      if (!exactPublicOrigin(request, env)) return new Response(null, { status: 403, headers: baseHeaders() });
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok", service: "jadel-commercial-runtime", write_mode: "fail-closed" });
    }
    if (request.method === "GET" && url.pathname === "/api/v1/public-config") {
      if (!exactPublicOrigin(request, env)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
      if (!runtimeConfigured(env)) return json({ error: "RUNTIME_NOT_CONFIGURED" }, 503, corsHeaders(origin, env));
      return json({ turnstile_sitekey: env.PUBLIC_TURNSTILE_SITEKEY, turnstile_action: TURNSTILE_ACTION }, 200, corsHeaders(origin, env));
    }
    if (request.method === "POST" && url.pathname === "/api/v1/project-requests") {
      return handleProjectRequest(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/paypal/webhooks") {
      return handlePayPalWebhook(request, env);
    }
    if (url.pathname === "/api/v1/admin/approvals") {
      return withAdminCors(await handleAdminApprovals(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/lead-lifecycle") {
      return withAdminCors(await handleAdminLeadLifecycle(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/quotes") {
      return withAdminCors(await handleAdminQuoteCreate(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/quotes/from-catalog") {
      return withAdminCors(await handleAdminCatalogQuoteCreate(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/quotes/acceptance-readiness") {
      return withAdminCors(await handleAdminQuoteAcceptanceReadiness(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/quotes/accept") {
      return withAdminCors(await handleAdminQuoteAcceptance(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/subscriptions") {
      return withAdminCors(await handleAdminSubscriptionCreate(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/payment-orders") {
      return withAdminCors(await handleAdminPaymentOrderCreate(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/admin/payments/reconcile") {
      return withAdminCors(await handleAdminPaymentReconciliation(request, env), origin, env);
    }
    if (url.pathname === "/api/v1/revenue-agent/opportunities") {
      return handleRevenueAgentOpportunities(request, env);
    }
    if (url.pathname === "/api/v1/revenue-agent/authorization") {
      return handleRevenueRuntimeAuthorization(request, env);
    }
    if (url.pathname === "/api/v1/admin/revenue-intelligence") {
      return withAdminCors(await handleAdminRevenueIntelligence(request, env), origin, env);
    }
    return json({ error: "NOT_FOUND" }, 404);
  },
  async scheduled(_controller, env) {
    await dispatchOutbox(env);
  },
};

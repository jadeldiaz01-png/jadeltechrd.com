import { resolveCatalogPrice, SERVICE_PRICING_CATALOG, SERVICE_PRICING_CATALOG_VERSION } from "../../commercial-runtime/src/service-pricing.mjs";

// Reference contract only. Never imports a network client, DB, credentials or runtime.
const CAP = 25_000, MAX_MINOR = 100_000_000, MAX_LINES = 20;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REF = /^[A-Za-z0-9-]{6,120}$/;
const RECURRENCE = new Set(["monthly","monthly_pack"]);
const keys = (object, expected) => object !== null && typeof object === "object" &&
  Object.getPrototypeOf(object) === Object.prototype && Object.keys(object).length === expected.length &&
  expected.every((key) => Object.hasOwn(object,key));
const minor = (n) => Number.isSafeInteger(n) && n > 0 && n <= MAX_MINOR;
const ref = (value, format = REF) => typeof value === "string" && format.test(value);
const out = (status, details = {}) => ({status, mode:"PREPARE_ONLY", authorized:false, write_ledger:false, ...details});
const deny = (reason) => out("HOLD",{reason});

function quoteProjection(quote, now) {
  if (!keys(quote,["quote_id","version","status","policy_status","accepted_at","expires_at","currency","total_amount_minor","lines"]) ||
      !ref(quote.quote_id,UUID) || !Number.isInteger(quote.version) || quote.version < 1 ||
      quote.status !== "ACCEPTED" || quote.policy_status !== "ALLOWED" ||
      typeof quote.accepted_at !== "string" || !Number.isFinite(Date.parse(quote.accepted_at)) ||
      Date.parse(quote.accepted_at) > now || (quote.expires_at !== null &&
        (typeof quote.expires_at !== "string" || !Number.isFinite(Date.parse(quote.expires_at)) || Date.parse(quote.expires_at) <= now))) return null;
  if (quote.currency !== "USD" || !minor(quote.total_amount_minor) ||
      !Array.isArray(quote.lines) || quote.lines.length < 1 || quote.lines.length > MAX_LINES) return null;
  const ids = new Set(), oneTime = [];
  let total = 0, upfront = 0;
  for (const line of quote.lines) {
    if (!keys(line,["line_id","service_id","price_component","catalog_version","quantity","unit_amount_minor","line_amount_minor"]) ||
        !ref(line.line_id,UUID) || ids.has(line.line_id.toLowerCase()) ||
        typeof line.service_id !== "string" || !Object.hasOwn(SERVICE_PRICING_CATALOG,line.service_id) ||
        typeof line.price_component !== "string" || !Object.hasOwn(SERVICE_PRICING_CATALOG[line.service_id],line.price_component) ||
        line.catalog_version !== SERVICE_PRICING_CATALOG_VERSION ||
        !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 100 ||
        !minor(line.unit_amount_minor) || !minor(line.line_amount_minor) ||
        line.quantity*line.unit_amount_minor !== line.line_amount_minor) return null;
    try {
      resolveCatalogPrice({serviceId:line.service_id,priceComponent:line.price_component,unitAmountMinor:line.unit_amount_minor});
    } catch {return null;}
    ids.add(line.line_id.toLowerCase());
    total += line.line_amount_minor;
    if (!RECURRENCE.has(line.price_component)) {
      upfront += line.line_amount_minor;
      oneTime.push({...line});
    }
  }
  if (total !== quote.total_amount_minor || !minor(upfront)) return null;
  return {upfront, recurring:total-upfront, oneTime};
}

function invoiceAmountsMatch(quote, calc, binding, invoice, payment, event) {
  return keys(binding,["provider","invoice_id","quote_id","quote_version","merchant_ref"]) &&
    binding.provider === "paypal-invoicing-v2" && ref(binding.invoice_id) &&
    binding.quote_id === quote.quote_id && binding.quote_version === quote.version && ref(binding.merchant_ref) &&
    keys(invoice,["id","reference","state","currency","amount_minor","lines","payment_ids","outstanding_minor","refund_minor"]) &&
    invoice.id === binding.invoice_id && invoice.reference === quote.quote_id && invoice.state === "PAID" &&
    invoice.currency === "USD" && invoice.amount_minor === calc.upfront &&
    invoice.outstanding_minor === 0 && invoice.refund_minor === 0 &&
    Array.isArray(invoice.payment_ids) && invoice.payment_ids.length === 1 &&
    keys(payment,["provider","id","invoice_id","merchant_ref","type","state","currency","gross_minor"]) &&
    payment.provider === binding.provider && ref(payment.id) && invoice.payment_ids[0] === payment.id &&
    payment.invoice_id === binding.invoice_id && payment.merchant_ref === binding.merchant_ref &&
    payment.type === "PAYPAL" && payment.state === "COMPLETED" &&
    payment.currency === "USD" && payment.gross_minor === calc.upfront &&
    keys(event,["id","type","verification","invoice_id"]) && ref(event.id) &&
    event.type === "INVOICING.INVOICE.PAID" && event.verification === "VERIFIED" && event.invoice_id === binding.invoice_id;
}

function matchedLines(expected, actual) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return null;
  const remaining = new Map(expected.map((x)=>[x.line_id,x]));
  const matches=[];
  for (const x of actual) {
    if (!keys(x,["line_ref","quantity","currency","unit_amount_minor","line_amount_minor"])) return null;
    const line = remaining.get(x.line_ref);
    if (!line || x.quantity !== line.quantity || x.currency !== "USD" ||
        x.unit_amount_minor !== line.unit_amount_minor || x.line_amount_minor !== line.line_amount_minor) return null;
    matches.push({line_id:line.line_id,service_id:line.service_id,currency:"USD",amount_minor:line.line_amount_minor});
    remaining.delete(x.line_ref);
  }
  return matches.sort((a,b) => a.line_id.localeCompare(b.line_id));
}

function settlementCandidate(quote, calc, evidence, settled) {
  if (!keys(evidence,["binding","invoice","payment","event"]) || !Array.isArray(settled)) return deny("EVIDENCE_REQUIRED");
  const {binding,invoice,payment,event} = evidence;
  if (!invoiceAmountsMatch(quote,calc,binding,invoice,payment,event)) return deny("INVOICE_PAYMENT_OR_EVENT_NOT_MATCHED");
  const allocations = matchedLines(calc.oneTime,invoice.lines);
  if (!allocations) return deny("INVOICE_LINE_MISMATCH");
  const receipt = {provider:binding.provider,quote_id:quote.quote_id,quote_version:quote.version,
    invoice_id:binding.invoice_id,transaction_id:payment.id,event_id:event.id,currency:"USD",amount_minor:calc.upfront};
  const receiptKeys = Object.keys(receipt);
  if (settled.some((r)=>!keys(r,receiptKeys))) return deny("LEDGER_PROJECTION_INVALID");
  const duplicates = settled.filter((r)=>r.quote_id === receipt.quote_id ||
    (r.provider === receipt.provider && (r.invoice_id === receipt.invoice_id || r.transaction_id === receipt.transaction_id || r.event_id === receipt.event_id)));
  if (duplicates.length === 1 && receiptKeys.filter((k)=>k!=="event_id").every((k)=>duplicates[0][k]===receipt[k])) {
    return out("DUPLICATE_NOOP");
  }
  if (duplicates.length !== 0) return deny("LEDGER_KEY_CONFLICT");
  return out("MATCHED_CANDIDATE",{receipt,allocations});
}

// The only callable entrypoint is offline; now and all records are explicit injected inputs.
export function evaluateCatalogPayment({quote, now, evidence, settled} = {}) {
  if (!Number.isFinite(now)) return deny("CLOCK_REQUIRED");
  const calc = quoteProjection(quote,now);
  if (!calc) return deny("APPROVED_QUOTE_OR_LINES_INVALID");
  const amounts = {currency:"USD",upfront_minor:calc.upfront,excluded_recurring_minor:calc.recurring,pilot_cap_minor:CAP};
  if (calc.upfront <= CAP) return out("PILOT_CHECKOUT_CANDIDATE",amounts);
  if (evidence === undefined) return out("INVOICE_CANDIDATE_REQUIRES_SEPARATE_APPROVAL",amounts);
  return settlementCandidate(quote,calc,evidence,settled);
}

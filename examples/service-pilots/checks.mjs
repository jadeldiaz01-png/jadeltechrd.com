// Deterministic synthetic contracts. This module has no network, credentials, or effect executor.
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const count = (value, max = 1000000) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const id = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,48}$/.test(value);
const literal = (value, pattern) => typeof value === 'string' && pattern.test(value);
const enumOf = (value, values) => values.includes(value);
const pass = (output) => ({ status: 'PASS_OFFLINE', output });
const block = (reason) => ({ status: 'BLOCKED', reason });

function stamp(value) {
  if (!literal(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)) return NaN;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString().replace('.000Z','Z') === value ? t : NaN;
}

const actions = new Map([
  ['inspect', { worker:'read-only-inspector', maxUnits:3 }],
  ['summarize', { worker:'local-summary', maxUnits:2 }],
  ['classify', { worker:'local-classifier', maxUnits:1 }]
]);

const stages = {
  architecture(p) {
    if (!id(p.workflow) || !count(p.processMinutes, 1440) || p.processMinutes === 0 ||
        !count(p.runsPerMonth, 10000) || !count(p.reviewMinutes, p.processMinutes)) return block('DISCOVERY_INCOMPLETE');
    return pass({ workflow:p.workflow, manualMinutes:p.processMinutes * p.runsPerMonth,
      estimatedMinutesAfterReview:p.reviewMinutes * p.runsPerMonth, decision:'PLAN_ONLY' });
  },
  support(p) {
    if (!id(p.expectedTenant) || p.ticketTenant !== p.expectedTenant) return block('TENANT_MISMATCH');
    if (!enumOf(p.impact, ['outage','degraded','question'])) return block('UNKNOWN_IMPACT');
    const routes = {outage:['P1','HUMAN_ESCALATION'],degraded:['P2','OPERATOR_QUEUE'],question:['P3','SUPPORT_QUEUE']};
    const [priority, route] = routes[p.impact];
    return pass({priority,route,outboundMessages:0});
  },
  sales(p) {
    if (p.crmAuthorized !== true || p.contactPolicyApproved !== true || p.contactPermission !== true) return block('CONTACT_OR_CRM_POLICY');
    if (!count(p.fit,5) || !count(p.need,5) || !count(p.timing,5)) return block('SCORE_INPUT');
    const score = p.fit * 10 + p.need * 6 + p.timing * 4;
    return pass({ score, readyForDraft: score >= 70, send:'HUMAN_REVIEW_ONLY' });
  },
  social(p) {
    if (p.sourceAllowed !== true || p.rightsReviewed !== true) return block('SOURCE_OR_RIGHTS');
    const captured = stamp(p.capturedAt), asOf = stamp(p.asOf);
    if (!Number.isFinite(captured) || !Number.isFinite(asOf) || captured > asOf || asOf - captured > 86400000) return block('STALE_OR_INVALID_SIGNAL');
    if (!count(p.viewsEarlier,1e9) || !count(p.viewsNow,1e9) || p.viewsNow < p.viewsEarlier ||
        !count(p.minutesElapsed,1440) || p.minutesElapsed === 0) return block('INCONSISTENT_VIEWS');
    return pass({ viewsPerHour: Math.round((p.viewsNow - p.viewsEarlier) * 60 / p.minutesElapsed), post:'DISABLED' });
  },
  cineforge(p) {
    if (!literal(p.sha256,digest) || p.container !== 'mp4' || p.video !== 'h264' || p.audio !== 'aac' ||
        p.width !== 1080 || p.height !== 1920 || !count(p.seconds,60) || p.seconds < 15) return block('DELIVERY_QC_METADATA');
    if (p.rightsApproved !== true || p.humanQcApproved !== true) return block('RIGHTS_OR_QC_REVIEW');
    return pass({ delivery:'REVIEWABLE_SYNTHETIC_MP4_METADATA', publish:'DISABLED' });
  },
  meta(p) {
    if (!id(p.expectedPage) || p.page !== p.expectedPage) return block('UNAPPROVED_PAGE');
    if (!Array.isArray(p.scopes) || p.scopes.length !== 1 || p.scopes[0] !== 'pages_read_engagement') return block('SCOPE_NOT_READ_ONLY');
    return pass({ check:'PAGE_SCOPE_CONTRACT_ONLY', appReview:'NOT_VERIFIED', publish:'DISABLED' });
  },
  revenue(p) {
    if (p.providerStatus !== 'COMPLETED' || p.ledgerStatus !== 'MATCHED' ||
        p.referenceMatches !== true || p.currency !== 'USD') return block('SETTLEMENT_NOT_MATCHED');
    if (![p.grossMinor,p.feeMinor,p.directCostMinor].every(x => count(x,1e8)) ||
        p.grossMinor === 0 || p.feeMinor > p.grossMinor) return block('COST_OR_AMOUNT_UNKNOWN');
    return pass({ netMinor:p.grossMinor-p.feeMinor, contributionMinor:p.grossMinor-p.feeMinor-p.directCostMinor,
      realRevenue:false });
  },
  quant(p) {
    if (p.mode !== 'RESEARCH_ONLY') return block('LIVE_CAPITAL_FORBIDDEN');
    const points = [p.trainStart,p.trainEnd,p.testStart,p.testEnd].map(stamp);
    if (!points.every(Number.isFinite) || !(points[0] < points[1] && points[1] < points[2] && points[2] < points[3]))
      return block('OVERLAP_OR_INVALID_SPLIT');
    return pass({ split:'TEMPORAL_NO_OVERLAP', inference:'NOT_PROFITABILITY_EVIDENCE', orderExecution:'DISABLED' });
  },
  governance(p) {
    if (!literal(p.expectedSha,sha) || p.testedSha !== p.expectedSha ||
        !literal(p.testDigest,digest) || !literal(p.restoreDigest,digest) || p.testDigest === p.restoreDigest)
      return block('EVIDENCE_NOT_BOUND_TO_REVISION');
    if (!id(p.author) || !id(p.reviewer) || p.author === p.reviewer) return block('NO_INDEPENDENT_REVIEW');
    return pass({ checklist:'SYNTHETIC_EVIDENCE_LINKAGE', productionApproved:false });
  },
  multiagent(p) {
    if (!id(p.expectedTenant) || p.tenant !== p.expectedTenant) return block('TENANT_MISMATCH');
    const picked = actions.get(p.action);
    if (!picked || p.externalEffect !== false) return block('ACTION_NOT_ALLOWLISTED');
    if (!count(p.units, picked.maxUnits) || p.units === 0 || !count(p.hops, 2) || p.hops === 0) return block('BUDGET_OR_HOP_LIMIT');
    return pass({ worker:picked.worker, maxUnits:p.units, execution:'PLAN_ONLY' });
  }
};

export const serviceIds = Object.freeze(Object.keys(stages).sort());
export function runSyntheticContract(service, fixture) {
  if (!Object.hasOwn(stages,service)) return block('UNKNOWN_SERVICE');
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture) || fixture.scope !== 'SYNTHETIC_ONLY')
    return block('SYNTHETIC_FIXTURE_REQUIRED');
  const result = stages[service](fixture);
  return { service, scope:'SYNTHETIC_ONLY', productionAuthorized:false, externalActions:0, ...result };
}

export const examples = {
  architecture:{workflow:'lead-followup',processMinutes:12,runsPerMonth:30,reviewMinutes:4},
  support:{expectedTenant:'demo-a',ticketTenant:'demo-a',impact:'outage'},
  sales:{crmAuthorized:true,contactPolicyApproved:true,contactPermission:true,fit:5,need:4,timing:3},
  social:{sourceAllowed:true,rightsReviewed:true,capturedAt:'2026-12-05T10:00:00Z',asOf:'2026-12-05T11:00:00Z',viewsEarlier:100,viewsNow:250,minutesElapsed:30},
  cineforge:{sha256:'a'.repeat(64),container:'mp4',video:'h264',audio:'aac',width:1080,height:1920,seconds:30,rightsApproved:true,humanQcApproved:true},
  meta:{expectedPage:'demo-page',page:'demo-page',scopes:['pages_read_engagement']},
  revenue:{providerStatus:'COMPLETED',ledgerStatus:'MATCHED',referenceMatches:true,currency:'USD',grossMinor:25000,feeMinor:1380,directCostMinor:2500},
  quant:{mode:'RESEARCH_ONLY',trainStart:'2026-10-01T00:00:00Z',trainEnd:'2026-10-31T00:00:00Z',testStart:'2026-11-01T00:00:00Z',testEnd:'2026-11-30T00:00:00Z'},
  governance:{expectedSha:'b'.repeat(40),testedSha:'b'.repeat(40),testDigest:'c'.repeat(64),restoreDigest:'d'.repeat(64),author:'demo-author',reviewer:'demo-reviewer'},
  multiagent:{expectedTenant:'demo-a',tenant:'demo-a',action:'inspect',externalEffect:false,units:2,hops:1}
};

// Isolated D1-only authority. No public initialization, release or retry.
export function makeStageAuthority(DB) {
  if (!DB || typeof DB.withSession!=="function") throw Error("isolated binding required");
  const session=()=>DB.withSession("first-primary");
  const join=` FROM sandbox_stage_case c JOIN instrument_reservations r
    ON r.reservation_id=c.reservation_id AND r.quote_id=c.quote_id AND r.quote_version=c.quote_version
      AND r.amount_minor=c.upfront_minor AND r.currency=c.currency AND r.instrument='INVOICE'
    JOIN prototype_quotes q ON q.quote_id=c.quote_id AND q.version=c.quote_version AND q.status='ACCEPTED'
      AND q.amount_minor=c.upfront_minor AND q.currency=c.currency `;
  const one=(r)=>Array.isArray(r)&&r.length===1&&r[0].success===true&&r[0].meta?.changes===1;
  return Object.freeze({
    async inspect(caseId,namespace,sha) {
      const s=session();
      const row=await s.prepare("SELECT c.*"+join+" WHERE c.singleton=1 AND c.case_id=? AND c.namespace=? AND c.expected_sha=?")
        .bind(caseId,namespace,sha).first();
      if (!row) return null;
      const items=await s.prepare(`SELECT quote_item_id,amount_minor,currency FROM prototype_quote_items
        WHERE quote_id=? AND quote_version=? ORDER BY quote_item_id`).bind(row.quote_id,row.quote_version).all();
      return {row,items:items.success===true ? items.results : null};
    },
    async claim(row,nonce,stamp) {
      const s=session();
      const j=await s.batch([s.prepare(`INSERT INTO sandbox_stage_attempts(case_id,nonce,invoked_at)
        SELECT c.case_id,?,? `+join+` WHERE c.singleton=1 AND c.case_id=? AND c.namespace=? AND c.expected_sha=?
        AND c.quote_digest=? AND c.reservation_id=? AND c.approval_ref=? AND c.upfront_minor=?
        AND c.buyer_sha256=? AND c.seller_sha256=? AND c.client_sha256=? AND c.expires_at>?
        AND NOT EXISTS(SELECT 1 FROM sandbox_stage_attempts a WHERE a.case_id=c.case_id OR a.nonce=?)`)
        .bind(nonce,stamp,row.case_id,row.namespace,row.expected_sha,row.quote_digest,row.reservation_id,row.approval_ref,
          row.upfront_minor,row.buyer_sha256,row.seller_sha256,row.client_sha256,stamp,nonce)]);
      return one(j);
    },
    async bind(caseId,nonce,invoiceId) {
      const s=session();
      return one(await s.batch([s.prepare(`INSERT INTO sandbox_stage_invoice_links(case_id,invoice_id)
        SELECT a.case_id,? FROM sandbox_stage_attempts a
        WHERE a.case_id=? AND a.nonce=? AND NOT EXISTS(
          SELECT 1 FROM sandbox_stage_invoice_links l WHERE l.case_id=a.case_id OR l.invoice_id=?)`)
        .bind(invoiceId,caseId,nonce,invoiceId)]));
    },
    async finish(caseId,nonce,invoiceId,invoiceHash,amount,lineCount) {
      const s=session();
      return one(await s.batch([s.prepare(`INSERT INTO sandbox_stage_readbacks(case_id,invoice_sha256,amount_minor,currency,line_count)
        SELECT a.case_id,?,c.upfront_minor,c.currency,? FROM sandbox_stage_case c
        JOIN sandbox_stage_attempts a ON a.case_id=c.case_id JOIN sandbox_stage_invoice_links l ON l.case_id=a.case_id
        WHERE a.case_id=? AND a.nonce=? AND l.invoice_id=? AND c.upfront_minor=? AND c.currency='USD'
        AND NOT EXISTS(SELECT 1 FROM sandbox_stage_readbacks f WHERE f.case_id=a.case_id)`)
        .bind(invoiceHash,lineCount,caseId,nonce,invoiceId,amount)]));
    }
  });
}

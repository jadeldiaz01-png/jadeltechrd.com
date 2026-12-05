-- SQLite fixture extension, never D1 or production schema.
CREATE TABLE IF NOT EXISTS invoice_fixture_quote_snapshots (
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest)=64),
  PRIMARY KEY(quote_id,quote_version),
  FOREIGN KEY(quote_id,quote_version) REFERENCES prototype_quotes(quote_id,version)
) STRICT;
CREATE TABLE IF NOT EXISTS invoice_fixture_approvals (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  approval_ref TEXT UNIQUE NOT NULL,
  approved_sha TEXT NOT NULL CHECK(length(approved_sha)=40),
  expires_at TEXT NOT NULL,
  FOREIGN KEY(reservation_id) REFERENCES instrument_reservations(reservation_id)
) STRICT;
CREATE TABLE IF NOT EXISTS invoice_fixture_attempts (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest)=64),
  approved_sha TEXT NOT NULL CHECK(length(approved_sha)=40),
  FOREIGN KEY(reservation_id) REFERENCES invoice_fixture_approvals(reservation_id)
) STRICT;
CREATE TABLE IF NOT EXISTS invoice_fixture_outcomes (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('DRAFT_OBSERVED','AMBIGUOUS')),
  sandbox_invoice_id TEXT UNIQUE,
  CHECK((state='DRAFT_OBSERVED' AND sandbox_invoice_id IS NOT NULL) OR
        (state='AMBIGUOUS' AND sandbox_invoice_id IS NULL)),
  FOREIGN KEY(reservation_id) REFERENCES invoice_fixture_attempts(reservation_id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS fixture_quote_snapshot_no_update BEFORE UPDATE ON invoice_fixture_quote_snapshots
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_quote_snapshot_no_delete BEFORE DELETE ON invoice_fixture_quote_snapshots
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_approval_no_update BEFORE UPDATE ON invoice_fixture_approvals
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_approval_no_delete BEFORE DELETE ON invoice_fixture_approvals
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_attempt_no_update BEFORE UPDATE ON invoice_fixture_attempts
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_attempt_no_delete BEFORE DELETE ON invoice_fixture_attempts
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_outcome_no_update BEFORE UPDATE ON invoice_fixture_outcomes
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS fixture_outcome_no_delete BEFORE DELETE ON invoice_fixture_outcomes
BEGIN SELECT RAISE(ABORT,'FIXTURE_IMMUTABLE'); END;

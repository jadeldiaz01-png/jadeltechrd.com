-- This additive schema is for a separately approved isolated staging D1 only.
-- First apply examples/catalog-payment-reservation/schema.sql to that isolated D1.
CREATE TABLE sandbox_stage_case (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  namespace TEXT NOT NULL,
  case_id TEXT NOT NULL UNIQUE,
  expected_sha TEXT NOT NULL CHECK(length(expected_sha)=40),
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest)=64),
  reservation_id TEXT NOT NULL UNIQUE REFERENCES instrument_reservations(reservation_id),
  approval_ref TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  upfront_minor INTEGER NOT NULL CHECK(upfront_minor>25000 AND upfront_minor<=100000000),
  currency TEXT NOT NULL CHECK(currency='USD'),
  buyer_sha256 TEXT NOT NULL CHECK(length(buyer_sha256)=64),
  seller_sha256 TEXT NOT NULL CHECK(length(seller_sha256)=64),
  client_sha256 TEXT NOT NULL CHECK(length(client_sha256)=64),
  FOREIGN KEY(quote_id,quote_version) REFERENCES prototype_quotes(quote_id,version)
) STRICT;

CREATE TRIGGER stage_case_one_insert BEFORE INSERT ON sandbox_stage_case
WHEN EXISTS(SELECT 1 FROM sandbox_stage_case)
BEGIN SELECT RAISE(ABORT,'STAGE_CASE_EXISTS'); END;
CREATE TRIGGER stage_case_no_update BEFORE UPDATE ON sandbox_stage_case
BEGIN SELECT RAISE(ABORT,'STAGE_CASE_IMMUTABLE'); END;
CREATE TRIGGER stage_case_no_delete BEFORE DELETE ON sandbox_stage_case
BEGIN SELECT RAISE(ABORT,'STAGE_CASE_IMMUTABLE'); END;

CREATE TABLE sandbox_stage_attempts (
  case_id TEXT PRIMARY KEY NOT NULL REFERENCES sandbox_stage_case(case_id),
  nonce TEXT NOT NULL UNIQUE,
  invoked_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER stage_attempt_no_replace BEFORE INSERT ON sandbox_stage_attempts
WHEN EXISTS(SELECT 1 FROM sandbox_stage_attempts WHERE case_id=NEW.case_id OR nonce=NEW.nonce)
BEGIN SELECT RAISE(ABORT,'STAGE_ATTEMPT_EXISTS'); END;
CREATE TRIGGER stage_attempt_no_update BEFORE UPDATE ON sandbox_stage_attempts
BEGIN SELECT RAISE(ABORT,'STAGE_ATTEMPT_IMMUTABLE'); END;
CREATE TRIGGER stage_attempt_no_delete BEFORE DELETE ON sandbox_stage_attempts
BEGIN SELECT RAISE(ABORT,'STAGE_ATTEMPT_IMMUTABLE'); END;

CREATE TABLE sandbox_stage_invoice_links (
  case_id TEXT PRIMARY KEY NOT NULL REFERENCES sandbox_stage_attempts(case_id),
  invoice_id TEXT NOT NULL UNIQUE
) STRICT;
CREATE TRIGGER stage_link_no_replace BEFORE INSERT ON sandbox_stage_invoice_links
WHEN EXISTS(SELECT 1 FROM sandbox_stage_invoice_links WHERE case_id=NEW.case_id OR invoice_id=NEW.invoice_id)
BEGIN SELECT RAISE(ABORT,'STAGE_LINK_EXISTS'); END;
CREATE TRIGGER stage_link_no_update BEFORE UPDATE ON sandbox_stage_invoice_links
BEGIN SELECT RAISE(ABORT,'STAGE_LINK_IMMUTABLE'); END;
CREATE TRIGGER stage_link_no_delete BEFORE DELETE ON sandbox_stage_invoice_links
BEGIN SELECT RAISE(ABORT,'STAGE_LINK_IMMUTABLE'); END;

CREATE TABLE sandbox_stage_readbacks (
  case_id TEXT PRIMARY KEY NOT NULL REFERENCES sandbox_stage_invoice_links(case_id),
  invoice_sha256 TEXT NOT NULL CHECK(length(invoice_sha256)=64),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>25000),
  currency TEXT NOT NULL CHECK(currency='USD'),
  line_count INTEGER NOT NULL CHECK(line_count BETWEEN 1 AND 20)
) STRICT;
CREATE TRIGGER stage_readback_no_replace BEFORE INSERT ON sandbox_stage_readbacks
WHEN EXISTS(SELECT 1 FROM sandbox_stage_readbacks WHERE case_id=NEW.case_id)
BEGIN SELECT RAISE(ABORT,'STAGE_READBACK_EXISTS'); END;
CREATE TRIGGER stage_readback_no_update BEFORE UPDATE ON sandbox_stage_readbacks
BEGIN SELECT RAISE(ABORT,'STAGE_READBACK_IMMUTABLE'); END;
CREATE TRIGGER stage_readback_no_delete BEFORE DELETE ON sandbox_stage_readbacks
BEGIN SELECT RAISE(ABORT,'STAGE_READBACK_IMMUTABLE'); END;

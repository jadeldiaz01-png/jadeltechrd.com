-- Extension to ../schema.sql for local D1 emulation ONLY. Not a migration.
CREATE TABLE d1_fixture_snapshots (
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest) = 64),
  PRIMARY KEY(quote_id, quote_version),
  UNIQUE(quote_id, quote_version, quote_digest),
  FOREIGN KEY(quote_id, quote_version) REFERENCES prototype_quotes(quote_id,version)
) STRICT;

CREATE TABLE d1_fixture_authority (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest) = 64),
  approved_sha TEXT NOT NULL CHECK(length(approved_sha) = 40),
  recipient_sha256 TEXT NOT NULL CHECK(length(recipient_sha256) = 64),
  approval_ref TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL CHECK(length(expires_at) = 24),
  UNIQUE(reservation_id, quote_digest, approved_sha, recipient_sha256),
  FOREIGN KEY(reservation_id) REFERENCES instrument_reservations(reservation_id),
  FOREIGN KEY(quote_id, quote_version, quote_digest)
    REFERENCES d1_fixture_snapshots(quote_id, quote_version, quote_digest)
) STRICT;

CREATE TABLE d1_fixture_attempts (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  quote_digest TEXT NOT NULL,
  approved_sha TEXT NOT NULL,
  recipient_sha256 TEXT NOT NULL,
  claimed_at TEXT NOT NULL CHECK(length(claimed_at) = 24),
  FOREIGN KEY(reservation_id, quote_digest, approved_sha, recipient_sha256)
    REFERENCES d1_fixture_authority(reservation_id, quote_digest, approved_sha, recipient_sha256)
) STRICT;

CREATE TABLE d1_fixture_invoice_links (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  invoice_id TEXT UNIQUE NOT NULL CHECK(length(invoice_id) = 24),
  UNIQUE(reservation_id, invoice_id),
  FOREIGN KEY(reservation_id) REFERENCES d1_fixture_attempts(reservation_id)
) STRICT;

CREATE TABLE d1_fixture_readbacks (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  invoice_id TEXT NOT NULL,
  upfront_minor INTEGER NOT NULL CHECK(upfront_minor BETWEEN 1 AND 100000000),
  currency TEXT NOT NULL CHECK(currency = 'USD'),
  FOREIGN KEY(reservation_id, invoice_id) REFERENCES d1_fixture_invoice_links(reservation_id, invoice_id)
) STRICT;

CREATE TRIGGER d1_snapshots_no_replace BEFORE INSERT ON d1_fixture_snapshots
WHEN EXISTS (SELECT 1 FROM d1_fixture_snapshots p WHERE p.quote_id=NEW.quote_id AND p.quote_version=NEW.quote_version)
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_ALREADY_EXISTS'); END;
CREATE TRIGGER d1_snapshots_no_update BEFORE UPDATE ON d1_fixture_snapshots
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;
CREATE TRIGGER d1_snapshots_no_delete BEFORE DELETE ON d1_fixture_snapshots
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;

CREATE TRIGGER d1_authority_no_replace BEFORE INSERT ON d1_fixture_authority
WHEN EXISTS (SELECT 1 FROM d1_fixture_authority p WHERE p.reservation_id=NEW.reservation_id OR p.approval_ref=NEW.approval_ref)
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_ALREADY_EXISTS'); END;
CREATE TRIGGER d1_authority_no_update BEFORE UPDATE ON d1_fixture_authority
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;
CREATE TRIGGER d1_authority_no_delete BEFORE DELETE ON d1_fixture_authority
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;

CREATE TRIGGER d1_attempts_no_replace BEFORE INSERT ON d1_fixture_attempts
WHEN EXISTS (SELECT 1 FROM d1_fixture_attempts p WHERE p.reservation_id=NEW.reservation_id)
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_ALREADY_EXISTS'); END;
CREATE TRIGGER d1_attempts_no_update BEFORE UPDATE ON d1_fixture_attempts
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;
CREATE TRIGGER d1_attempts_no_delete BEFORE DELETE ON d1_fixture_attempts
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;

CREATE TRIGGER d1_invoice_links_no_replace BEFORE INSERT ON d1_fixture_invoice_links
WHEN EXISTS (SELECT 1 FROM d1_fixture_invoice_links p WHERE p.reservation_id=NEW.reservation_id OR p.invoice_id=NEW.invoice_id)
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_ALREADY_EXISTS'); END;
CREATE TRIGGER d1_invoice_links_no_update BEFORE UPDATE ON d1_fixture_invoice_links
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;
CREATE TRIGGER d1_invoice_links_no_delete BEFORE DELETE ON d1_fixture_invoice_links
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;

CREATE TRIGGER d1_readbacks_no_replace BEFORE INSERT ON d1_fixture_readbacks
WHEN EXISTS (SELECT 1 FROM d1_fixture_readbacks p WHERE p.reservation_id=NEW.reservation_id)
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_ALREADY_EXISTS'); END;
CREATE TRIGGER d1_readbacks_no_update BEFORE UPDATE ON d1_fixture_readbacks
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;
CREATE TRIGGER d1_readbacks_no_delete BEFORE DELETE ON d1_fixture_readbacks
BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECORD_IMMUTABLE'); END;

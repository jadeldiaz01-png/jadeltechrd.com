PRAGMA foreign_keys = ON;

-- Stand-alone fixture schema only. These are not commercial-runtime migrations.
CREATE TABLE prototype_quotes (
  quote_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  project_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('DRAFT','ACCEPTED')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 1 AND 1000000000),
  currency TEXT NOT NULL CHECK(currency IN ('USD','EUR')),
  PRIMARY KEY(quote_id, version),
  UNIQUE(project_id, version),
  UNIQUE(quote_id, version, project_id, amount_minor, currency)
) STRICT;

CREATE TABLE prototype_quote_items (
  quote_item_id TEXT PRIMARY KEY NOT NULL,
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 1 AND 1000000000),
  currency TEXT NOT NULL CHECK(currency IN ('USD','EUR')),
  FOREIGN KEY(quote_id, quote_version) REFERENCES prototype_quotes(quote_id, version),
  UNIQUE(quote_item_id, quote_id, quote_version, amount_minor, currency)
) STRICT;

CREATE INDEX prototype_items_by_quote ON prototype_quote_items(quote_id, quote_version);

CREATE TABLE instrument_reservations (
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  project_id TEXT NOT NULL UNIQUE,
  reservation_id TEXT NOT NULL UNIQUE,
  instrument TEXT NOT NULL CHECK(instrument IN ('CHECKOUT','INVOICE')),
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  PRIMARY KEY(quote_id, quote_version),
  FOREIGN KEY(quote_id, quote_version, project_id, amount_minor, currency)
    REFERENCES prototype_quotes(quote_id, version, project_id, amount_minor, currency),
  UNIQUE(quote_id, quote_version, instrument, amount_minor, currency)
) STRICT;

CREATE TRIGGER require_accepted_complete_quote BEFORE INSERT ON instrument_reservations
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM prototype_quotes q WHERE q.quote_id = NEW.quote_id
      AND q.version = NEW.quote_version AND q.status = 'ACCEPTED'
      AND q.project_id = NEW.project_id
      AND q.amount_minor = NEW.amount_minor AND q.currency = NEW.currency
  ) THEN RAISE(ABORT, 'ACCEPTED_QUOTE_MISMATCH') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM prototype_quote_items i WHERE i.quote_id = NEW.quote_id
      AND i.quote_version = NEW.quote_version
    GROUP BY i.quote_id, i.quote_version
    HAVING sum(i.amount_minor) = NEW.amount_minor
      AND min(i.currency) = NEW.currency AND max(i.currency) = NEW.currency
  ) THEN RAISE(ABORT, 'QUOTE_ITEM_TOTAL_MISMATCH') END;
END;

CREATE TRIGGER prevent_held_quote_changes BEFORE UPDATE ON prototype_quotes
WHEN EXISTS (SELECT 1 FROM instrument_reservations r
  WHERE r.quote_id = OLD.quote_id AND r.quote_version = OLD.version)
BEGIN SELECT RAISE(ABORT, 'QUOTE_VERSION_HELD'); END;

-- A same-key replacement is a new insert and an implicit delete, not an update.
CREATE TRIGGER prevent_held_quote_insert BEFORE INSERT ON prototype_quotes
WHEN EXISTS (SELECT 1 FROM instrument_reservations r
  WHERE r.quote_version = NEW.version AND (r.quote_id = NEW.quote_id OR r.project_id = NEW.project_id))
BEGIN SELECT RAISE(ABORT, 'QUOTE_VERSION_HELD'); END;

CREATE TRIGGER prevent_held_quote_delete BEFORE DELETE ON prototype_quotes
WHEN EXISTS (SELECT 1 FROM instrument_reservations r
  WHERE r.quote_id = OLD.quote_id AND r.quote_version = OLD.version)
BEGIN SELECT RAISE(ABORT, 'QUOTE_VERSION_HELD'); END;

CREATE TRIGGER prevent_held_item_insert BEFORE INSERT ON prototype_quote_items
WHEN EXISTS (SELECT 1 FROM instrument_reservations r
  WHERE r.quote_id = NEW.quote_id AND r.quote_version = NEW.quote_version)
BEGIN SELECT RAISE(ABORT, 'QUOTE_VERSION_HELD'); END;

CREATE TRIGGER prevent_held_item_update BEFORE UPDATE ON prototype_quote_items
WHEN EXISTS (SELECT 1 FROM instrument_reservations r
  WHERE (r.quote_id = OLD.quote_id AND r.quote_version = OLD.quote_version)
     OR (r.quote_id = NEW.quote_id AND r.quote_version = NEW.quote_version))
BEGIN SELECT RAISE(ABORT, 'QUOTE_VERSION_HELD'); END;

CREATE TRIGGER prevent_held_item_delete BEFORE DELETE ON prototype_quote_items
WHEN EXISTS (SELECT 1 FROM instrument_reservations r
  WHERE r.quote_id = OLD.quote_id AND r.quote_version = OLD.quote_version)
BEGIN SELECT RAISE(ABORT, 'QUOTE_VERSION_HELD'); END;

CREATE TRIGGER prevent_reservation_updates BEFORE UPDATE ON instrument_reservations
BEGIN SELECT RAISE(ABORT, 'RESERVATION_IMMUTABLE'); END;

CREATE TRIGGER prevent_reservation_release BEFORE DELETE ON instrument_reservations
BEGIN SELECT RAISE(ABORT, 'RESERVATION_CANNOT_BE_RELEASED'); END;

CREATE TABLE observed_transactions (
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  instrument TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider = 'PAYPAL'),
  canonical_transaction_id TEXT NOT NULL CHECK(length(canonical_transaction_id) BETWEEN 1 AND 128),
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  PRIMARY KEY(quote_id, quote_version),
  UNIQUE(provider, canonical_transaction_id),
  UNIQUE(quote_id, quote_version, currency),
  FOREIGN KEY(quote_id, quote_version, instrument, amount_minor, currency)
    REFERENCES instrument_reservations(quote_id, quote_version, instrument, amount_minor, currency)
) STRICT;

CREATE TABLE payment_allocations (
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  quote_item_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  PRIMARY KEY(quote_id, quote_version, quote_item_id),
  FOREIGN KEY(quote_id, quote_version, currency)
    REFERENCES observed_transactions(quote_id, quote_version, currency),
  FOREIGN KEY(quote_item_id, quote_id, quote_version, amount_minor, currency)
    REFERENCES prototype_quote_items(quote_item_id, quote_id, quote_version, amount_minor, currency)
) STRICT;

CREATE TABLE payment_matches (
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  PRIMARY KEY(quote_id, quote_version),
  FOREIGN KEY(quote_id, quote_version)
    REFERENCES observed_transactions(quote_id, quote_version)
) STRICT;

-- An externally consumed MATCHED result must have a sealed match row. An
-- incomplete journal cannot be sealed even if ad-hoc SQL bypasses the fixture adapter.
CREATE TRIGGER require_all_quote_lines_before_match BEFORE INSERT ON payment_matches
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM observed_transactions p JOIN payment_allocations a
      ON a.quote_id = p.quote_id AND a.quote_version = p.quote_version
    WHERE p.quote_id = NEW.quote_id AND p.quote_version = NEW.quote_version
    GROUP BY p.quote_id, p.quote_version
    HAVING sum(a.amount_minor) = p.amount_minor AND count(*) = (
      SELECT count(*) FROM prototype_quote_items i
      WHERE i.quote_id = NEW.quote_id AND i.quote_version = NEW.quote_version
    )
  ) THEN RAISE(ABORT, 'INCOMPLETE_ALLOCATION') END;
END;

CREATE TRIGGER prevent_transaction_updates BEFORE UPDATE ON observed_transactions
BEGIN SELECT RAISE(ABORT, 'TRANSACTION_IMMUTABLE'); END;

CREATE TRIGGER prevent_transaction_delete BEFORE DELETE ON observed_transactions
BEGIN SELECT RAISE(ABORT, 'TRANSACTION_IMMUTABLE'); END;

CREATE TRIGGER prevent_allocation_updates BEFORE UPDATE ON payment_allocations
BEGIN SELECT RAISE(ABORT, 'ALLOCATION_IMMUTABLE'); END;

CREATE TRIGGER prevent_allocation_delete BEFORE DELETE ON payment_allocations
BEGIN SELECT RAISE(ABORT, 'ALLOCATION_IMMUTABLE'); END;

CREATE TRIGGER prevent_match_updates BEFORE UPDATE ON payment_matches
BEGIN SELECT RAISE(ABORT, 'MATCH_IMMUTABLE'); END;

CREATE TRIGGER prevent_match_delete BEFORE DELETE ON payment_matches
BEGIN SELECT RAISE(ABORT, 'MATCH_IMMUTABLE'); END;

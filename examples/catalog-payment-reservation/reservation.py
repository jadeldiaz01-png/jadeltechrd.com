"""SQLite-only fixture for one durable instrument and one matched payment per quote."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import json
from pathlib import Path
import re
import sqlite3
from uuid import uuid4

SCHEMA = Path(__file__).with_name("schema.sql")
FIXTURE_ID = re.compile(r"fixture-[a-z0-9-]{1,110}", re.ASCII)


class Rejected(Exception):
    """Fixture or persistence contract rejected. No external operation occurred."""


@dataclass(frozen=True)
class Terms:
    quote_id: str
    version: int
    instrument: str
    amount_minor: int
    currency: str

    def validate(self):
        if not (
            isinstance(self.quote_id, str) and FIXTURE_ID.fullmatch(self.quote_id)
            and type(self.version) is int and 1 <= self.version <= 1_000_000_000
            and self.instrument in ("CHECKOUT", "INVOICE")
            and type(self.amount_minor) is int and 1 <= self.amount_minor <= 1_000_000_000
            and self.currency in ("USD", "EUR")
        ):
            raise Rejected("INVALID_FIXTURE_TERMS")

    def quote(self):
        return self.quote_id, self.version

    def instrument_terms(self):
        return self.instrument, self.amount_minor, self.currency


def connect(db=":memory:"):
    conn = sqlite3.connect(db, timeout=5.0, isolation_level=None)
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA recursive_triggers=ON")
    if conn.execute("PRAGMA foreign_keys").fetchone() != (1,) or conn.execute("PRAGMA recursive_triggers").fetchone() != (1,):
        conn.close()
        raise Rejected("SQLITE_SAFETY_PRAGMA_NOT_ACTIVE")
    return conn


@contextmanager
def write_transaction(conn):
    # Local SQLite writer reservation; do NOT send BEGIN/COMMIT via a D1 binding.
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


def setup(conn):
    conn.executescript(SCHEMA.read_text())


def _reservation(conn, terms):
    return conn.execute(
        "SELECT reservation_id, instrument, amount_minor, currency FROM instrument_reservations "
        "WHERE quote_id = ? AND quote_version = ?", terms.quote(),
    ).fetchone()


def reserve(conn, terms):
    """Same quote/version, instrument and money returns its existing reservation."""
    terms.validate()
    try:
        with write_transaction(conn):
            prior = _reservation(conn, terms)
            if prior:
                if prior[1:] != terms.instrument_terms():
                    raise Rejected("RESERVATION_CONFLICT")
                return prior[0], "REUSED"

            id_ = str(uuid4())
            changed = conn.execute(
                "INSERT INTO instrument_reservations "
                "(quote_id, quote_version, project_id, reservation_id, instrument, amount_minor, currency) "
                "SELECT quote_id, version, project_id, ?, ?, ?, ? FROM prototype_quotes "
                "WHERE quote_id = ? AND version = ?",
                (id_, *terms.instrument_terms(), *terms.quote()),
            ).rowcount
            if changed != 1:
                raise Rejected("QUOTE_VERSION_NOT_FOUND")
            return id_, "RESERVED"
    except sqlite3.IntegrityError:
        raise Rejected("RESERVATION_CONFLICT") from None


def observe_synthetic_match(conn, terms, canonical_fixture_id):
    """Simulate an already-verified transaction. Never verifies or requests a payment."""
    terms.validate()
    if not isinstance(canonical_fixture_id, str) or not FIXTURE_ID.fullmatch(canonical_fixture_id):
        raise Rejected("INVALID_FIXTURE_TRANSACTION")
    try:
        with write_transaction(conn):
            r = _reservation(conn, terms)
            if not r or r[1:] != terms.instrument_terms():
                raise Rejected("RESERVATION_MISMATCH")
            prior = conn.execute(
                "SELECT p.canonical_transaction_id, m.quote_id IS NOT NULL "
                "FROM observed_transactions p LEFT JOIN payment_matches m USING (quote_id, quote_version) "
                "WHERE p.quote_id = ? AND p.quote_version = ?", terms.quote(),
            ).fetchone()
            if prior:
                if prior != (canonical_fixture_id, 1):
                    raise Rejected("TRANSACTION_CONFLICT")
                return "REUSED"

            conn.execute(
                "INSERT INTO observed_transactions (quote_id, quote_version, instrument, provider, "
                "canonical_transaction_id, amount_minor, currency) VALUES (?, ?, ?, 'PAYPAL', ?, ?, ?)",
                (*terms.quote(), terms.instrument, canonical_fixture_id, terms.amount_minor, terms.currency),
            )
            conn.execute(
                "INSERT INTO payment_allocations (quote_id, quote_version, quote_item_id, amount_minor, currency) "
                "SELECT quote_id, quote_version, quote_item_id, amount_minor, currency "
                "FROM prototype_quote_items WHERE quote_id = ? AND quote_version = ?", terms.quote(),
            )
            conn.execute("INSERT INTO payment_matches VALUES (?, ?)", terms.quote())
            return "MATCHED"
    except sqlite3.IntegrityError:
        raise Rejected("TRANSACTION_CONFLICT") from None


def seed(conn, quote="fixture-quote-a", project="fixture-project-a", version=1, status="ACCEPTED"):
    """Known local rows; no live record can be loaded through this fixture helper."""
    if not FIXTURE_ID.fullmatch(quote) or not FIXTURE_ID.fullmatch(project):
        raise Rejected("INVALID_FIXTURE_TERMS")
    with write_transaction(conn):
        conn.execute("INSERT INTO prototype_quotes VALUES (?, ?, ?, ?, 25000, 'USD')", (quote, version, project, status))
        conn.executemany(
            "INSERT INTO prototype_quote_items VALUES (?, ?, ?, ?, 'USD')",
            ((f"{quote}-v{version}-item-{n}", quote, version, minor) for n, minor in enumerate((14000, 11000), 1)),
        )


def demo():
    conn = connect()
    try:
        setup(conn)
        seed(conn)
        terms = Terms("fixture-quote-a", 1, "CHECKOUT", 25000, "USD")
        rid, result = reserve(conn, terms)
        same_rid, replay = reserve(conn, terms)
        outcome = observe_synthetic_match(conn, terms, "fixture-capture-a")
        if not (rid == same_rid and result == "RESERVED" and replay == "REUSED" and outcome == "MATCHED"):
            raise Rejected("DEMO_INVARIANT_FAILED")
        counts = conn.execute(
            "SELECT (SELECT count(*) FROM instrument_reservations), "
            "(SELECT count(*) FROM observed_transactions), "
            "(SELECT count(*) FROM payment_allocations), "
            "(SELECT count(*) FROM payment_matches)"
        ).fetchone()
        if counts != (1, 1, 2, 1):
            raise Rejected("DEMO_INVARIANT_FAILED")
        return dict(zip(("reservations", "transactions", "allocations", "matches"), counts), scope="SQLITE_SYNTHETIC", real_payments=0)
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true", required=True, help="Run a built-in in-memory synthetic example")
    parser.parse_args()
    print(json.dumps(demo(), sort_keys=True))


if __name__ == "__main__":
    main()

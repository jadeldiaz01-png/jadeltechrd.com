from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest

from reservation import Rejected, Terms, connect, demo, observe_synthetic_match, reserve, seed, setup


A = Terms("fixture-quote-a", 1, "CHECKOUT", 25000, "USD")
B = Terms("fixture-quote-b", 1, "INVOICE", 25000, "USD")
CAPTURE = "fixture-one-canonical-capture"


class ReservationTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.db = Path(self.directory.name) / "synthetic.db"
        with closing(connect(self.db)) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            setup(conn)
            seed(conn)
            seed(conn, B.quote_id, "fixture-project-b")

    def counts(self, conn):
        return tuple(conn.execute(f"SELECT count(*) FROM {name}").fetchone()[0] for name in (
            "instrument_reservations", "observed_transactions", "payment_allocations", "payment_matches"
        ))

    def competing(self, fn, arguments):
        gate = Barrier(len(arguments), timeout=5)

        def run(args):
            with closing(connect(self.db)) as conn:
                gate.wait()
                try:
                    return fn(conn, *args)
                except Rejected:
                    return "REJECTED"

        with ThreadPoolExecutor(max_workers=len(arguments)) as pool:
            return list(pool.map(run, arguments))

    def test_cli_example_is_synthetic_only(self):
        self.assertEqual(demo(), {
            "scope": "SQLITE_SYNTHETIC", "reservations": 1, "transactions": 1,
            "allocations": 2, "matches": 1, "real_payments": 0,
        })

    def test_same_reservation_id_after_reopen_and_timeout_does_not_unlock(self):
        with closing(connect(self.db)) as conn:
            original, result = reserve(conn, A)
            self.assertEqual(result, "RESERVED")
        # No call, result, or provider evidence has arrived. Unknown remains held.
        with closing(connect(self.db)) as conn:
            self.assertEqual(reserve(conn, A), (original, "REUSED"))
            with self.assertRaises(Rejected):
                reserve(conn, replace(A, instrument="INVOICE"))
            self.assertEqual(self.counts(conn), (1, 0, 0, 0))

    def test_concurrent_checkout_and_invoice_exactly_one_wins(self):
        outcomes = self.competing(reserve, [(A,), (replace(A, instrument="INVOICE"),)])
        self.assertEqual(outcomes.count("REJECTED"), 1)
        self.assertEqual(sum(isinstance(out, tuple) and out[1] == "RESERVED" for out in outcomes), 1)
        with closing(connect(self.db)) as conn:
            self.assertEqual(self.counts(conn), (1, 0, 0, 0))

    def test_concurrent_same_command_reuses_same_lock(self):
        winner, retry = self.competing(reserve, [(A,), (A,)])
        self.assertEqual(winner[0], retry[0])
        self.assertEqual({winner[1], retry[1]}, {"RESERVED", "REUSED"})

    def test_concurrent_conflicting_amount_and_currency_rejected(self):
        outcomes = self.competing(reserve, [
            (A,), (replace(A, amount_minor=24999),), (replace(A, currency="EUR"),),
        ])
        self.assertEqual(outcomes[0][1], "RESERVED")
        self.assertEqual(outcomes[1:], ["REJECTED", "REJECTED"])
        with closing(connect(self.db)) as conn:
            self.assertEqual(conn.execute("SELECT amount_minor, currency FROM instrument_reservations").fetchall(), [(25000, "USD")])

    def test_new_quote_version_cannot_open_second_instrument_for_same_project(self):
        with closing(connect(self.db)) as conn:
            seed(conn, A.quote_id, "fixture-project-a", 2)
            reserve(conn, A)
            with self.assertRaises(Rejected):
                reserve(conn, replace(A, version=2))
            self.assertEqual(self.counts(conn), (1, 0, 0, 0))

    def test_rejects_unapproved_or_incomplete_quote_snapshot(self):
        with closing(connect(self.db)) as conn:
            seed(conn, "fixture-draft-a", "fixture-draft-project", status="DRAFT")
            with self.assertRaises(Rejected):
                reserve(conn, replace(A, quote_id="fixture-draft-a"))
            conn.execute("UPDATE prototype_quote_items SET amount_minor=12000 WHERE amount_minor=11000")
            with self.assertRaises(Rejected):
                reserve(conn, A)
            self.assertEqual(self.counts(conn), (0, 0, 0, 0))

    def test_wrong_channel_amount_or_currency_cannot_settle(self):
        with closing(connect(self.db)) as conn:
            reserve(conn, A)
            for bad in (replace(A, instrument="INVOICE"), replace(A, amount_minor=24999), replace(A, currency="EUR")):
                with self.subTest(bad=bad):
                    with self.assertRaises(Rejected):
                        observe_synthetic_match(conn, bad, CAPTURE)
            self.assertEqual(self.counts(conn), (1, 0, 0, 0))

    def test_concurrent_same_provider_transaction_cannot_fund_two_quotes(self):
        with closing(connect(self.db)) as conn:
            reserve(conn, A)
            reserve(conn, B)
        outcomes = self.competing(observe_synthetic_match, [(A, CAPTURE), (B, CAPTURE)])
        self.assertEqual(set(outcomes), {"MATCHED", "REJECTED"})
        with closing(connect(self.db)) as conn:
            self.assertEqual(self.counts(conn), (2, 1, 2, 1))
            rows = conn.execute("SELECT quote_id, quote_item_id, amount_minor, currency FROM payment_allocations ORDER BY quote_item_id").fetchall()
            selected = A if outcomes[0] == "MATCHED" else B
            self.assertEqual(rows, [
                (selected.quote_id, selected.quote_id + "-v1-item-1", 14000, "USD"),
                (selected.quote_id, selected.quote_id + "-v1-item-2", 11000, "USD"),
            ])
            self.assertFalse(conn.execute("PRAGMA foreign_key_check").fetchall())

    def test_concurrent_identical_transaction_is_idempotent_but_different_id_denied(self):
        with closing(connect(self.db)) as conn:
            reserve(conn, A)
        outcomes = self.competing(observe_synthetic_match, [(A, CAPTURE), (A, CAPTURE)])
        self.assertEqual(set(outcomes), {"MATCHED", "REUSED"})
        with closing(connect(self.db)) as conn:
            with self.assertRaises(Rejected):
                observe_synthetic_match(conn, A, "fixture-other-capture")
            self.assertEqual(self.counts(conn), (1, 1, 2, 1))

    def test_mid_batch_failure_rolls_back_journal_allocations_and_match_not_hold(self):
        with closing(connect(self.db)) as conn:
            reserve(conn, A)
            # Abort before the match seal, after the journal and allocations were written.
            conn.execute(
                "CREATE TEMP TRIGGER simulate_constraint_failure BEFORE INSERT ON payment_matches "
                "BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_FAILURE'); END"
            )
            with self.assertRaises(Rejected):
                observe_synthetic_match(conn, A, CAPTURE)
            self.assertEqual(self.counts(conn), (1, 0, 0, 0))
            conn.execute("DROP TRIGGER simulate_constraint_failure")
            self.assertEqual(observe_synthetic_match(conn, A, CAPTURE), "MATCHED")
            self.assertEqual(self.counts(conn), (1, 1, 2, 1))

    def test_cross_quote_line_and_sealing_without_all_lines_fail_at_database(self):
        with closing(connect(self.db)) as conn:
            reserve(conn, A)
            conn.execute("INSERT INTO observed_transactions VALUES (?, ?, ?, 'PAYPAL', ?, ?, ?)",
                         (*A.quote(), A.instrument, CAPTURE, A.amount_minor, A.currency))
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO payment_allocations VALUES (?, ?, ?, 14000, 'USD')",
                             (*A.quote(), B.quote_id + "-v1-item-1"))
            conn.execute("INSERT INTO payment_allocations VALUES (?, ?, ?, 14000, 'USD')",
                         (*A.quote(), A.quote_id + "-v1-item-1"))
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO payment_matches VALUES (?, ?)", A.quote())

    def test_held_quote_items_and_reservation_are_immutable_including_replace(self):
        with closing(connect(self.db)) as conn:
            reserve(conn, A)
            for stmt in (
                "UPDATE prototype_quotes SET status='DRAFT' WHERE quote_id='fixture-quote-a'",
                "DELETE FROM prototype_quotes WHERE quote_id='fixture-quote-a'",
                "INSERT OR REPLACE INTO prototype_quotes SELECT * FROM prototype_quotes WHERE quote_id='fixture-quote-a'",
                "INSERT INTO prototype_quote_items VALUES('fixture-extra','fixture-quote-a',1,1,'USD')",
                "DELETE FROM prototype_quote_items WHERE quote_id='fixture-quote-a'",
                "DELETE FROM instrument_reservations",
                "INSERT OR REPLACE INTO instrument_reservations SELECT quote_id,quote_version,project_id,'other','INVOICE',amount_minor,currency FROM instrument_reservations",
            ):
                with self.subTest(sql=stmt):
                    with self.assertRaises(sqlite3.IntegrityError):
                        conn.execute(stmt)
            self.assertEqual(conn.execute(
                "SELECT status FROM prototype_quotes WHERE quote_id=? AND version=?", A.quote()
            ).fetchone(), ("ACCEPTED",))

-- Apply only to the isolated PayPal Sandbox D1 database.
CREATE TABLE IF NOT EXISTS paypal_sandbox_replay_receipts (
  replay_digest TEXT PRIMARY KEY NOT NULL CHECK (length(replay_digest) = 64),
  received_at TEXT NOT NULL
);

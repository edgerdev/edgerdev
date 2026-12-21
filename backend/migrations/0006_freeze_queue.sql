-- Build 7 (SPEC_NOTES N-082): cards waiting to be frozen at the card provider. A row is written in the same
-- transaction that flags or credits the operation, and removed only once the provider took the freeze, so a
-- restart never loses one (it replaces the Build 6 list kept in memory).
CREATE TABLE card_freeze_queue (
  operation_id uuid PRIMARY KEY REFERENCES card_operations(id),
  reason text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_try_at timestamptz
);
CREATE INDEX card_freeze_queue_queued ON card_freeze_queue (queued_at);

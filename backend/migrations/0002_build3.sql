-- Build 3 (SPEC_NOTES N-045 to N-050).
-- 1. Every card row carries the provider scope it belongs to ('izipay:mode:accountRef', spec §8), so a webhook
--    from one scope can never match a record of another (test mode vs live, provider A vs B).
ALTER TABLE cards ADD COLUMN provider_scope text;
UPDATE cards SET provider_scope = 'izipay:mock:primary' WHERE provider_scope IS NULL;
ALTER TABLE cards ALTER COLUMN provider_scope SET NOT NULL;
CREATE INDEX cards_scope_provider_card ON cards (provider_scope, provider_card_id);

-- 2. When the inbox received an event: events without a provider timestamp are retired by this time.
ALTER TABLE card_webhook_events ADD COLUMN received_at timestamptz NOT NULL DEFAULT now();

-- 3. Screening: a relay order blocked by a screening hit is refunded at the deadline (spec §9).
ALTER TABLE relay_orders DROP CONSTRAINT relay_orders_status_check;
ALTER TABLE relay_orders ADD CONSTRAINT relay_orders_status_check CHECK (status IN ('quoted', 'submitted', 'delivered', 'expired', 'failed', 'blocked', 'refunded'));
ALTER TABLE relay_orders ADD COLUMN blocked_reason text;

-- 4. Card program state (spec §9 program redundancy): which provider new cards go to. Changed only by the
--    operator script (scripts/bin-switch.ts), never by an HTTP route.
CREATE TABLE card_program_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  active_provider text NOT NULL CHECK (active_provider IN ('a', 'b')),
  reason text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO card_program_state (id, active_provider, reason) VALUES (1, 'a', 'initial');

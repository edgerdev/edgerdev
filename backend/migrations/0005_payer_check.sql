-- Build 6 (SPEC_NOTES N-075, N-076): on-chain payer check of direct USDT payments, and a lasting flag on operations.
ALTER TABLE relay_orders ADD COLUMN payer_status text;
ALTER TABLE relay_orders ADD CONSTRAINT relay_orders_payer_status_check CHECK (payer_status IS NULL OR payer_status IN ('pending', 'verified', 'flagged', 'failed'));
ALTER TABLE relay_orders ADD COLUMN payer_address text;
ALTER TABLE relay_orders ADD COLUMN payer_checked_at timestamptz;
-- A screening hit or an unproven payer leaves a reason here; it stays when the operation completes, so a credited
-- top-up from a flagged sender is never plain "completed".
ALTER TABLE card_operations ADD COLUMN flag text;
-- One chain transaction pays one direct payment: the same transfer can never be reported for a second payment
-- (hashes compared without 0x, lower case).
CREATE UNIQUE INDEX relay_orders_direct_deposit_tx ON relay_orders (lower(regexp_replace(tx_hashes->>'deposit', '^0x', ''))) WHERE route = 'direct' AND tx_hashes ? 'deposit';

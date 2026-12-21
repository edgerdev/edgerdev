-- Card plane tables (spec §5). Extra tables, both recorded in SPEC_NOTES N-035:
--   users: the spec's user_id foreign keys need a target; it holds the wallet address only.
--   relay_orders: spec §6 and §7 return and update a relay order per operation; §5 has no table for it.
-- Status columns carry CHECK constraints with exactly the spec's values.

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address text NOT NULL UNIQUE CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE card_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  provider text NOT NULL,
  provider_profile_ref text,            -- encrypted at rest (AES-GCM, CARD_DATA_ENC_KEY)
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES card_profiles(id),
  provider text NOT NULL,
  provider_card_id text UNIQUE,
  client_card_ref text,
  product text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending_payment', 'paid_pending_issue', 'issued', 'failed', 'unknown')),
  last4 char(4),
  balance_usd_cents bigint,
  finish text,
  card_data_enc bytea,                  -- AES-GCM-encrypted provider blob (never PAN or CVV)
  balance_refresh_pending boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE card_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  card_id uuid REFERENCES cards(id),    -- for issuance: the card row created with the operation
  kind text NOT NULL CHECK (kind IN ('issuance', 'topup')),
  status text NOT NULL CHECK (status IN ('created', 'submitting', 'awaiting_payment', 'processing', 'completed', 'failed', 'expired', 'review')),
  amount_usd_cents bigint NOT NULL CHECK (amount_usd_cents >= 0),
  invoice jsonb,                        -- first provider response; never regenerated
  provider_payment_id text,
  provider_topup_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX card_operations_open ON card_operations (status) WHERE status NOT IN ('completed', 'failed', 'expired');
CREATE INDEX card_operations_payment ON card_operations (provider_payment_id);
CREATE INDEX card_operations_topup ON card_operations (provider_topup_id);

CREATE TABLE card_transactions (
  id text PRIMARY KEY,                  -- provider txn id
  card_id uuid NOT NULL REFERENCES cards(id),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  direction text NOT NULL CHECK (direction IN ('credit', 'debit')),
  currency char(3) NOT NULL,
  merchant text,
  status text NOT NULL CHECK (status IN ('pending', 'success', 'failed', 'reversed', 'settled', 'completed', 'declined', 'unknown')),
  occurred_at timestamptz NOT NULL
);
CREATE INDEX card_transactions_card_time ON card_transactions (card_id, occurred_at DESC);

CREATE TABLE card_webhook_events (
  id bigserial PRIMARY KEY,
  provider_scope text NOT NULL,         -- 'izipay:mode:accountRef'
  provider_event_id text NOT NULL,
  payload_hash text NOT NULL,
  type text NOT NULL,
  event_at timestamptz,
  payload jsonb,
  processed_at timestamptz,
  UNIQUE (provider_scope, provider_event_id)
);
CREATE INDEX card_webhook_events_unprocessed ON card_webhook_events (id) WHERE processed_at IS NULL;

CREATE TABLE relay_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES card_operations(id),
  status text NOT NULL CHECK (status IN ('quoted', 'submitted', 'delivered', 'expired', 'failed')),
  origin_chain_id bigint NOT NULL,
  origin_currency text NOT NULL CHECK (origin_currency IN ('USDT', 'USDC')),
  sender text NOT NULL,
  recipient text NOT NULL,              -- fixed at quote time from the operation's invoice; no route changes it
  amount_usd_cents bigint NOT NULL CHECK (amount_usd_cents > 0),
  steps jsonb NOT NULL,
  tx_hashes jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider_order_id text,
  expires_at timestamptz NOT NULL,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX relay_orders_operation ON relay_orders (operation_id);

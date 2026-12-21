-- STTMA presets (spec §4.3.8): the three tables exactly as specified, plus CHECK constraints on the closed value sets.
-- The Official preset v1 arrives in 0008 (signed). users is the card plane's wallet table (0001, SPEC_NOTES N-035).

CREATE TABLE indicator_presets_official (
  version int PRIMARY KEY CHECK (version > 0),
  published_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  changelog text,
  signature bytea NOT NULL CHECK (octet_length(signature) = 64)
);

CREATE TABLE indicator_presets_user (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  based_on text NOT NULL CHECK (based_on = 'fresh' OR based_on ~ '^official:v[1-9][0-9]*$' OR based_on ~ '^preset:[0-9a-f-]{36}$'),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);

CREATE TABLE indicator_active (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol text NOT NULL CHECK (symbol IN ('BTC', 'ETH', 'SOL')),
  timeframe text NOT NULL CHECK (timeframe IN ('5M', '15M', '4H', '1D')),
  preset_id text NOT NULL CHECK (preset_id = 'official' OR preset_id ~ '^[0-9a-f-]{36}$'),
  PRIMARY KEY (user_id, symbol, timeframe)
);

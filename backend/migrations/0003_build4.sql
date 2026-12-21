-- Build 4 (SPEC_NOTES N-063): one-tap freeze (spec Backend §3, Overview §9 item 8). The provider holds the real
-- freeze; this column mirrors it so the app can show the state without a provider call.
ALTER TABLE cards ADD COLUMN frozen boolean NOT NULL DEFAULT false;

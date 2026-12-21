-- Build 5 (SPEC_NOTES N-066): settlement is USDT paid straight to izipay. A payment order is either a direct USDT
-- transfer to the invoice's deposit address, or a Relay conversion from another token into that USDT.
ALTER TABLE relay_orders ADD COLUMN route text NOT NULL DEFAULT 'relay';
ALTER TABLE relay_orders ADD CONSTRAINT relay_orders_route_check CHECK (route IN ('direct', 'relay'));
-- The USDT network the user chose for this operation's payment (izipay pay_currency); null = TRC-20, the default.
ALTER TABLE card_operations ADD COLUMN pay_network text;
ALTER TABLE card_operations ADD CONSTRAINT card_operations_pay_network_check CHECK (pay_network IS NULL OR pay_network IN ('trc20', 'bsc', 'eth', 'polygon'));

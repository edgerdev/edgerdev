# Changelog

All notable changes to this project are written here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Card provider sandbox connected: `npm run izipay:webhook` registers our webhook with a sandbox key and saves the
  signing secret straight into `backend/.env` (never shown); `npm run izipay:sandbox-flow` drives the whole card
  flow through our own API against the provider's sandbox, with its real signed webhooks through a quick tunnel.
- `IZIPAY_CARD_TYPE`: the provider card type for new cards, Mastercard types only, default the plain virtual
  Mastercard (`mastercard_online`): the provider closed the Apple Pay type for new cards. While a card is not the
  Apple Pay type, both Apple Pay routes answer 409 `PHONE_WALLET_NOT_AVAILABLE` ("not available yet") at once.
- Operator balance return (`npm run card-return`): takes a card's unused balance into our provider account and
  freezes the card. No app route.
- The sandbox check shows each step as PASS, BLOCKED (not offered by the provider; its code shown) or FAIL (ours).
- On-chain payer check for direct USDT payments: the server reads the reported transfer on TRON, BSC, Ethereum or
  Polygon (free public endpoints), checks token, destination and exact amount, and screens the real payer and the
  signer before the payment counts. Direct USDT payments are open in live mode behind this check.
  `npm run payer-check:testnet` proves the reader on five test chains (read-only).
- A lasting flag on card operations: a top-up or card order touched by a screening hit or an unproven payer keeps
  `flagged: true` even when the card provider credits it, and a red alarm goes out.
- One test/live switch (`NETWORK_MODE`): test runs the Hyperliquid and Aster testnets, the card provider mock and
  the Relay stub; live runs all four live and only starts with `NODE_ENV=production`, the owner's
  `CONFIRM_MAINNET` value, real `ALLOWED_ORIGINS` and secrets rotated from dev values. Mixed states never start.
  `/api/hl/*` and the `/ws` relay follow the switch. The status page shows the mode.
- One-tap card freeze (`POST /v1/app/cards/:id/freeze`) and unfreeze with a fresh wallet signature.
- Deploy readiness: `scripts/deploy.sh` (local staging, VPS with Docker or PM2, check only), a check after deploy,
  a Docker staging setup that matches production, `npm run dev-fingerprints`.
- Testnet end to end (`npm run e2e:testnet`): sign-in, fresh-auth, a wallet-signed Hyperliquid testnet order,
  Aster testnet data, news, both streams and the whole card plane in test mode.

- Card provider client built to the provider's public API: Bearer key, optional request signing, idempotency key
  on every write, Retry-After honoured on 429, exact amounts; the test-mode provider is now an in-process copy of
  that API with the sandbox's limits (60 requests a minute, 10 test cards).
- Card payments in USDT straight to the card provider on TRON (default), BSC, Ethereum or Polygon; other tokens
  are converted by Relay into that USDT. `payNetwork` on card orders and top-ups; top-up fees in the pricing.
- Reconcile asks the card provider directly when a webhook is missed.
- `npm run izipay:sandbox-check` (backend): one check against the provider's sandbox with a test key.

### Changed
- Webhooks follow the provider's format (hex signature header, `created` time); sandbox and live events are kept
  apart; personal fields are removed before an event is stored; only phone-wallet codes reach Apple Pay.
- The status page reads the operator float in USDT. `USDG_ADDRESS` is no longer used.

### Fixed
- Sandbox webhooks were ignored: the provider marks them inside `data`, not at the top level.
- Real provider events without `topup_id` (top-ups) or `occurred_at` (purchases) were dropped; they now match by
  card and exact amount, and use the event's own time.
- A top-up the provider charges to the account balance (its sandbox does this for all top-ups) left the operation
  retrying; test modes now complete it, live flags it, freezes the card and raises a red alarm.
- Returning an empty card failed with the provider's real answer; the balance is read first.
- Cards waiting to be frozen are kept in Postgres, so a restart no longer loses one.
- A WebSocket relay test that could time out under full load now uses a stepping clock and message events (no
  real sleeps).
- The $10,000 card balance cap counts top-ups that are paid but not yet credited.
- Card operation times come from the service clock, the same clock the daily caps read.

- Spec §9 risk controls: every velocity cap tested; screening of the paying wallet and reload sender against the
  OFAC SDN list and ScamSniffer's public list before the fill (a hit blocks the fill and the reload is refunded
  at its deadline); card ordering geofenced by IP with DB-IP's free country file and `CARD_COUNTRIES`.
- Program redundancy: a second card provider (a stand-in until named) and a BIN switch (`npm run bin-switch`)
  that sends new cards to it with the same reload flow.
- Public status page: `GET /status` and `GET /status.json` (trading-plane uptime, card BIN status, float only
  if used).
- Error and risk alerts to the Telegram alert group, rate-limited per type, plus `npm run watchdog` and a CI
  failure alert.
- Draft page: what happens if the card program stops.
- Card plane in test mode only (spec §3 to §8, M6 with the test-mode parts of M7 to M9), behind `CARDS_ENABLED`:
  Postgres schema and SQL migrations, card adapter with idempotency keys, backoff and a rate budget, a mock
  izipay provider, a Relay stub, the spec §6 routes with session, fresh-auth and named limits, a webhook inbox
  (raw-body HMAC, 64 KB cap, allowlist, dedupe, exact amounts), the reconcile loop with the sticky-final status
  rule, reveal without storage, Apple Pay code sealed in Redis with a delivery-time guard, spec §9 velocity caps.
- Card tests: status fuzzing, reveal write set and logs, HMAC cases, Apple Pay ordering, 100-run chaos,
  admin-path scan; CI runs them against a Postgres service.
- `POST /api/auth/logout` and `POST /api/auth/logout-all`; `SIWE_CHAIN_IDS` sign-in chain list.
- Binance falls back to `data-api.binance.vision` when `api.binance.com` cannot be reached.
- Trading plane (spec §4.1): Hyperliquid info and exchange passthrough (mainnet and testnet), Aster market proxy,
  Aster V3 signed routes with per-user agent keys, withdraw, top-up address, LI.FI, 1inch, Binance, CoinGecko,
  Fear & Greed, eight news feeds with per-source routes, guarded image proxy, WebSocket relay for both venues.
- Aster testnet support (`ASTER_NETWORK`, default testnet).
- M1: `/health` with version, `.env.example` checked against the code, Dockerfile.
- M5: Sign-In with Ethereum, 15-minute session, EIP-712 fresh-auth, two canary endpoints.
- Tests with recorded upstream answers, property tests, coverage; Semgrep and a Docker smoke check in CI.
- Docs: architecture with roles, invariants linked to tests, threat model.
- Repo setup: backend layout, typed settings loader, `GET /health`, tests, lint, strict typecheck.
- CI: install, typecheck, lint, tests, secrets scan, dependency check, words check, commit history check.
- Publish script with an exclude list (dry run only).

### Security
- Webhooks only match records of their own provider scope (test mode can never touch a live record).
- A production server refuses to start with test cards or the stand-in Relay.
- Provider events without a time are retired after a set window; the balance cap uses a fresh provider balance.
- Replacing an existing Aster agent needs a fresh wallet signature (R-6 closed).
- Security contact: GitHub private vulnerability reporting (turned on at publish).
- Node 26 LTS (Node 20 is past end of life).
- News test fixtures are synthetic samples; the publish dry run refuses recorded ones.
- Supply chain: exact versions, no install scripts, packages under 3 days old skipped, lockfiles committed.
- Moved to Fastify 5; `npm audit` clean, no accepted advisories.
- Agent keys: AES-256-GCM with a pinned 16-byte tag; agents can never get withdraw rights.

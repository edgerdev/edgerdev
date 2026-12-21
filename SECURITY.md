# Security

## Reporting

Please report a security problem privately through GitHub's private vulnerability reporting on the public
repository **edgerdev/edgerdev**: open the **Security** tab, then **Report a vulnerability**. Only the maintainers
see the report. Please do not open a public issue, and give us a reasonable time to fix the problem before you
talk about it in public.

Include what you found, how to reproduce it, and what it could affect.

## Scope

The backend in `backend/`: the trading-plane gateway (HTTP proxies, caches, WebSocket relay, Aster signing) and
wallet sign-in with fresh-auth (M5), and the card plane **in test mode only** (mock izipay provider, Relay stub;
nothing can issue a real card or move real money). The live izipay adapter (M7) and live Relay (M8) are not built.

## How signing works

- **Hyperliquid:** orders are built and signed in the user's wallet. `POST /api/hl/exchange` passes the signed
  payload through unchanged. The backend holds no Hyperliquid key.
- **Aster:** orders are signed server-side with a per-user **agent key**. The user approves that agent once with an
  EIP-712 signature in their own wallet. The agent key is stored AES-256-GCM encrypted (key from
  `AGENT_KEY_ENCRYPTION_SECRET` via scrypt, a fresh IV each time, the owner's address bound in as associated data,
  16-byte tag required). The encrypted blob alone cannot trade; the key material, if leaked, could trade on that
  user's Aster account until the user revokes the agent. Signed routes need a session and always sign as the
  session's wallet: a caller cannot pick another user.
- **Sign-in:** Sign-In with Ethereum (EIP-4361) with a single-use nonce, a 15-minute session token, and a separate
  EIP-712 fresh-auth signature (5 minutes, bound to the session) for sensitive actions. Only chain ids on
  `SIWE_CHAIN_IDS` may sign in. `POST /api/auth/logout` ends one session; `POST /api/auth/logout-all` ends every
  session of the wallet.
- **Card plane (test mode):** no keys are held for users. Provider calls carry the operation id as idempotency key.
  Card data at rest is AES-256-GCM sealed with `CARD_DATA_ENC_KEY`; PAN and CVV are never stored.
- **Third-party API keys** (1inch, LI.FI, izipay, Relay) are added server-side only and never reach the browser.

## Rules the code keeps

- No secret in the repo. Settings live in `backend/.env` (never committed); `.env.example` lists names only.
- Any missing secret makes only the endpoints that need it answer 503; the server still starts.
- Rate limit per IP on every route; order placement is never cached and never retried.
- Request bodies are capped at 256 KB, upstream answers at 4 MB, WebSocket messages at 16 KB.
- Logs hide the Authorization and cookie headers and third-party key headers; internal errors answer "something
  went wrong" without detail. A test checks that no secret reaches a log or a response.
- The image proxy only fetches public https images that appeared in our own news feeds (SPEC_NOTES N-020).
- Path and method allow lists on every proxy: nothing outside the listed upstream paths is forwarded.
- A taken port stops the server; it never falls back to another port.
- Card plane (spec §8, built in test mode): PAN and CVV are fetched live for reveal, answered with `no-store`, and
  never stored or logged (tested against the logs and the DB write set); reveal and the Apple Pay arm need a fresh
  wallet signature; the Apple Pay code is kept in Redis only (AES-GCM, 10-minute expiry, a delivery-time guard in
  one Lua script so an older code never replaces a newer one); webhooks are HMAC-checked in constant time over the
  raw body, capped at 64 KB, deduplicated and limited to the spec's event list; provider amounts are read without
  floating point; invoice links must be https on izipay.me or nowpayments.io; live keys only in live mode, live
  writes need `IZIPAY_LIVE_WRITES=true`, mock mode can never reach a real provider (checked at boot); no route can
  change the recipient or amount of an operation or a Relay order (route, source and behaviour scans in tests).

- Demo recordings (marketing/demos, 2026-12-20): the recorder signs with a demo-only test wallet whose key sits in
  `~/.edger-one/demo-wallet/key` (outside the repo, mode 600, never printed or committed). It is for testnet only and
  must never receive real money: it holds Hyperliquid testnet mock USDC and nothing else. Real money for the demos
  went through the separate `edger-tester` wallet once, with the owner's yes, and was returned the same day.

## Checks in CI

Strict typecheck, lint, tests with coverage (including property tests), static analysis (Semgrep), a Docker build
with a fresh-container health check, secrets scan (TruffleHog and the repo's own pattern check), dependency audit
(the allow list is empty), banned-words check, and a commit history check (author and messages). Actions are pinned to
commit SHAs, with a read-only token and no persisted credentials.

Supply chain: exact package versions, install scripts off, versions younger than 3 days skipped, lockfiles
committed.

## Accepted risks

Each one: the reason, what limits it, what is still open.

### R-1 · Fastify 4 advisories (closed)

Closed on 2026-12-18 by the move to Fastify 5 (SPEC_NOTES N-017). `npm audit` is clean and the allow list is empty.

### R-2 · Aster header spoofing

- **Reason:** the spec has the Aster REST and stream proxies send browser-like `Referer`, `Origin` and
  `User-Agent` headers.
- **What limits it:** it only affects reaching Aster's public endpoints; no user data or keys depend on it.
- **Still open:** Aster may block it at any time, which would stop Aster market data and trading through the
  gateway until changed.

### R-3 · Aster agent keys held server-side

- **Reason:** the spec's Aster flow (above).
- **What limits it:** AES-GCM encryption at rest with a secret outside the repo; the server refuses to register an agent with withdraw rights,
  so the agent can trade but not withdraw; the user can revoke it at any time.
- **Still open:** keys are kept in Redis, so production Redis needs persistence and access control. Creating a new
  agent replaces the old one; revoking at Aster is done by the user. Losing `AGENT_KEY_ENCRYPTION_SECRET` means
  every user approves a new agent.

### R-4 · Operator signer fallback

- **Reason:** the spec's `ASTER_SIGNER_ADDRESS` / `ASTER_SIGNER_PRIVATE_KEY` settings.
- **What limits it:** set only by the operator; used when a user has no active agent of their own or the keystore
  is unavailable; only when the key matches the address; and only for the signed-in user's own account (Aster
  refuses a signer the user has not approved).
- **Still open:** leave these empty in production unless the operator key is approved on purpose.

### R-5 · Sessions when Redis is down

- **Reason:** sign-in nonces and fresh-auth marks need a shared store.
- **What limits it:** they fall back to memory on that one server, so they still work and still expire.
- **Still open:** with several servers and Redis down, a sign-in started on one server fails on another.
- **Sign-out while Redis is down (accepted, Low):** sign-out marks live in Redis. While Redis is down a session
  signed out earlier is accepted again until it expires (at most 15 minutes), and a sign-out made during the
  outage is kept only in that server's memory. Refusing every session during an outage would stop all trading
  sign-ins, so this is accepted; card reveal and Apple Pay still need a fresh signature.

### R-6 · A session can replace the Aster agent (closed)

- **Closed in Build 2:** creating the first agent needs a session; replacing an existing agent now needs a fresh
  wallet signature (SPEC_NOTES N-036).

### R-7 · Card webhook format taken from izipay's public docs, not yet seen live

- **Reason:** the inbox follows izipay's published format (`X-Izipay-Signature`, hex HMAC of the raw body;
  SPEC_NOTES N-068), but no real izipay delivery has reached it yet.
- **What limits it:** the inbox refuses anything without a valid HMAC; only test mode runs today; a live inbox
  ignores sandbox events and the reverse; reconcile also asks izipay directly when a webhook is missed (N-070).
- **Still open:** register a sandbox webhook through the tunnel when the owner says so (docs/TESTNET.md).

### R-8 · Apple Pay code lost if Redis drops as it arrives

- **Reason:** the Apple Pay code lives in Redis only (spec §8), never in the database or process memory. If Redis
  stops at the moment the provider's `card.otp` webhook arrives, that code is not kept.
- **What limits it:** the webhook is recorded with the code removed; the user simply arms Apple Pay again and a
  new code is sent. A Redis outage raises the `redis-down` alert.
- **Accepted** (Low, SPEC_NOTES N-049).

### R-9 · Screening and geofence depend on free lists

- **Reason:** screening uses the OFAC SDN list and ScamSniffer's public list; the geofence uses DB-IP's free
  country file (SPEC_NOTES N-052, N-053). Free lists can lag, and IP country can be wrong or hidden by a VPN.
- **What limits it:** a list that never loaded means reloads are refused; no country data means card ordering
  pauses; an empty country list closes card ordering. Refresh failures raise an alert.
- **Direct USDT payments (Build 6):** the real payer is read on chain (TronGrid, public EVM endpoints) and
  screened with the signer before the payment counts; izipay's paid and credited events wait for that check
  (N-075). In live mode a payment izipay reports without a proven payer is flagged.
- **Not covered (accepted, Low):** the card provider credits a card whatever our screening says. A payment from a
  listed wallet, one made outside our flow, or one never proven on chain can still be credited; the operation then
  keeps a flag and a red alarm goes out (N-076), and a person handles the money. The chain check trusts free
  public endpoints (each must answer the expected chain id; https only); a lying endpoint could hide a payer. A
  free TronGrid key or a paid endpoint lowers that risk (owner's choice).
- **Still open:** izipay's own country list and screening, once the account is live (M7).

### R-10 · Hyperliquid agent key in the browser

- **Reason:** Hyperliquid orders are signed in the user's own browser (spec §4.1; the backend only passes them
  through). To sign orders without a wallet prompt each time, the app makes a Hyperliquid agent key the user
  approves once with their wallet (`approveAgent`), and keeps it in the browser's local storage, one per wallet
  and network (SPEC_NOTES N-093). Hyperliquid lets an agent place and cancel orders but never withdraw or move
  money out of the account.
- **The risk:** a script that runs on our site could read the key and trade the account (bad trades, fees), though
  it could not withdraw.
- **The guard:** a strict Content-Security-Policy on every page and in the static host's headers (SPEC_NOTES
  N-132): scripts only from our own files plus the hashed inline scripts the build itself writes (no
  `unsafe-inline`, no `eval`), no plugins, no foreign frames except WalletConnect's verify page, no framing of our
  site, and network calls only to our backend and the listed hosts the app uses. The guard is the script rule: it
  stops a foreign script from running at all. It does not stop a script that does run from sending data out, since
  some allowed hosts (public RPCs, WalletConnect) accept any data. Frontend packages are pinned and installed with
  scripts off, Semgrep and an advisory check cover the frontend in CI, and checksums of every frontend file are
  checked in CI (N-106).
- **What the user can do:** revoke the agent on Hyperliquid at any time, or sign out and clear the site's data; a
  new agent is approved on the next order.
- **Accepted** (Medium, guarded by the CSP; owner brief, 2026-12-20).

### R-11 · LI.FI transaction data (closed)

- **Was:** swaps and routes (N-129) signed the transaction data in LI.FI's quote after checking only the quote's own
  fields, so a compromised LI.FI or backend could have sent data paying another address (accepted Medium, 2026-12-20).
- **Closed, 2026-12-20 (N-136):** the app now decodes the transaction data before the wallet signs it, using LI.FI's
  own contract definitions pinned at github.com/lifinance/contracts commit `0d2bfbcc1673bded0a3f243fb2cdf700e513e600`
  (`apps/web/src/desk/lifi.ts`). It checks the receiver, the tokens, the exact amount, the destination network, no
  call on arrival, the token Across really sends (`acrossData.sendingAssetId`), every refund or depositor address (Across `refundAddress`, Polymer `refundRecipient`: the user's
  wallet), and the amount the contract will really deliver (Across: `minAmount × multiplier` after a swap; Polymer:
  `minAmount` less Polymer's fee and Circle's fee cap). Any function it does not know is refused, including Relay's
  depository and LI.FI intents (their receiver or settlement is decided outside the data). Tested with real quotes
  and every field tampered (`lifi.test.ts`).
- **Swap data:** the function must match the tokens (a token-to-ETH function only when ETH was asked for, and so on),
  each later swap must spend what the one before produced and may not pull anything more from the wallet, and the
  approval is always set to exactly the amount (an older, larger approval is brought down first).
- **Tokens:** every token address and its decimals are pinned in the app (`TOKENS` in moves.ts, each read on chain
  2026-12-20), never taken from LI.FI's token list.
- **Not checked (Low):** Across `exclusiveRelayer`, `fillDeadline` and `quoteTimestamp`. At worst a transfer is not
  filled and Across refunds the depositor, who must be the user.
- **Price:** the minimum is set from prices the backend cannot set (a live Kraken or DexScreener tick fetched by the
  browser, $1 for USDC and USDT, the BTC tick for WBTC and cbBTC; `independentUsd` in feeds.ts), not from the quote:
  at most 3% below for swaps and 5% below for routes between networks; with no independent price nothing is sent.
  So a lying quote can cost at most that margin of the amount, never the amount itself. LI.FI's contract enforces
  the minimum on chain.

## Operations and key handoff (before mainnet)

- **Who holds what:** the server operator holds `backend/.env` (session secret, agent-key encryption secret,
  third-party API keys, optional Aster operator signer). Nobody else needs them; nothing on-chain is owned by
  the backend.
- **Before mainnet:** generate fresh production secrets on the server (never reuse dev values), keep a sealed
  backup of `AGENT_KEY_ENCRYPTION_SECRET` with a second named person, give Redis persistence and a password, and
  leave `ASTER_SIGNER_*` empty unless the owner approves an operator signer in writing.
- **Rotation:** session secret: change it and every user signs in again. Third-party keys: revoke at the
  provider, then replace. Agent-key secret: changing it makes users approve new agents; old agents are revoked at
  Aster by the user.
- **Incident:** stop the server (it holds no money, so stopping it loses nothing), rotate the affected secret, tell users
  to revoke Aster agents if agent keys may have leaked.

## Incident runbook

**Who to contact.** Every alarm lands in the Telegram alert group ("Alert Test" until launch). The dev on duty
answers there first; the owner is told at once for anything red, any screening hit, a BIN switch flip that was
not planned, or a suspected key leak. Users are told through the status page and the app.

**Pause, in order of size** (all on the server, no code change):
1. Stop new card orders only: `npm run bin-switch -- b "pause: <reason>" --yes` while no backup provider is wired
   (production): new orders answer "paused"; reloads, reveal and Apple Pay for existing cards keep working.
2. Close card ordering by country: set `CARD_COUNTRIES` to the countries still allowed (empty = closed) and
   restart.
3. Stop the whole card plane: set `CARDS_ENABLED=false` and restart. Card routes and the webhook inbox answer 404;
   the trading plane keeps running. Pending provider events are kept by the provider and redelivered.
4. Stop the server: it holds no money, so stopping it loses nothing (users keep their wallets and venue accounts).

**Then:** rotate any secret that may have leaked (see Rotation above), check `/status`, write what happened in
docs/PROGRESS.md, and undo the pause step by step. User exits never depend on this server: Hyperliquid and Aster
accounts are reached from the user's own wallet.

## External review history

None yet.

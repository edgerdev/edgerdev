# Architecture (backend)

The backend is one Fastify 5 server on port 3011 (spec §1). It has two jobs today: a gateway for market data and
order routing to Hyperliquid and Aster, and wallet sign-in. The card plane (spec §3 to §8) is built in test mode only (an in-process copy of izipay's API, or izipay's sandbox with a test key; Relay stub), behind
`CARDS_ENABLED`.

## Boot order (spec §1)

1. CORS (`src/plugins/cors.ts`)
2. Rate limit, 200 per 60 s per IP (`src/plugins/rate-limit.ts`)
3. Redis, lazy, DB 11, prefix `edger:` (`src/plugins/redis.ts`). If Redis is down: `redisOk` false, the log says
   "Redis unavailable, running without cache", caches go straight to the upstream and auth state uses memory.
4. Routes under `/api`, `/health` at the root
5. Listen; a taken port stops the process
6. WebSocket relay on the same server (`/ws`, `/aster-stream`)
7. Card plane, only with `CARDS_ENABLED=true`: live/mock check (before anything else), Postgres migrations,
   `/v1/app/*` routes and `/v1/webhooks/izipay`, then the 10-second reconcile loop

## Modules (spec §4.1)

| Area | File | What it does |
|---|---|---|
| Hyperliquid | `src/routes/hl.ts` | `/hl/info` (public types cached), `/hl/exchange` pure passthrough; `/hl-testnet/*` |
| Aster | `src/routes/aster.ts` | market proxy (allow list, spec headers), signed routes, withdraw, top-up address, agent create and approve |
| Market data | `src/routes/market-data.ts` | Binance, CoinGecko, Fear & Greed, LI.FI (key added server-side) |
| Swap | `src/routes/swap.ts` | 1inch quote, build, tokens (key added server-side; 503 without it) |
| News | `src/routes/news.ts`, `src/news-sources.ts` | eight feeds from one list, merged and cached 300 s |
| RSS | `src/routes/rss.ts` | one route per feed, guarded image proxy |
| Health | `src/routes/health.ts` | status, uptime, timestamp, version |
| Session | `src/routes/session.ts` | sign-in (EIP-4361), session token, fresh-auth (EIP-712), two canary endpoints |
| Relay | `src/ws/relay.ts` | one upstream socket per venue, fan-out, reconnect, 50 s keepalive to Hyperliquid |
| Card plane | `src/card/*` | adapter and provider client, izipay HTTP client (`izipay-client.ts`), in-process izipay copy (`mock-provider.ts`), direct USDT payment steps (`pay-direct.ts`), on-chain payer check (`payer-check.ts`: TronGrid and public EVM endpoints in live, a stand-in chain in test modes), Relay stub, service (issue, top-up, Relay, events, reconcile), webhook inbox, Apple Pay, routes, Postgres schema |
| Risk controls | `src/card/screening.ts`, `src/card/geoip.ts` | screening lists (OFAC SDN, ScamSniffer), IP country and the card-ordering geofence |
| Status and alerts | `src/routes/status.ts`, `src/alerts/*`, `scripts/watchdog.ts` | public status page, health monitor and uptime, Telegram alerts |
| Libraries | `src/lib/*` | cache, cached proxy, fetcher, RSS parser, Aster signing, agent keystore, wallet auth, SIWE, session, guards, image guard, store |

## Who can do what

| Action | Anyone | Signed-in wallet (session) | Session + fresh-auth (5 min) | Server operator |
|---|---|---|---|---|
| Market data, news, health, relay public channels | yes | yes | yes | yes |
| Send a wallet-signed Hyperliquid order (`/hl/exchange`) | yes (the signature is the authority) | yes | yes | cannot sign for users |
| Create or approve own Aster agent | no | own wallet only | own wallet only | no |
| Aster signed calls (orders, account) | no | own account only, signed by own agent | yes | operator key only as fallback, still for the session's wallet |
| Aster withdraw | no | needs the user's own withdraw signature | yes | no |
| Canary endpoints | no | no (401) | yes | no |
| Own cards: list, issue, top up, Relay quote, history, Apple Pay state | no | own cards only | yes | no |
| Card reveal, Apple Pay arm | no | no (401) | own cards only | no |
| Change a Relay order's recipient or amount | no | no | no | no (no such route) |
| Change settings, secrets | no | no | no | yes, by editing `.env` on the server |

## Data kept

| What | Where | How long |
|---|---|---|
| Cached upstream answers | Redis `edger:cache:*` | per `CACHE_TTL` (SPEC_NOTES N-022) |
| Sign-in nonces, fresh-auth challenges and marks | Redis `edger:auth:*` (memory if Redis is down) | 5 minutes |
| Aster agent keys (encrypted) | Redis `edger:aster:agent:<wallet>` | until replaced |
| Sessions | nowhere (stateless signed token) | 15 minutes; sign-out marks in `edger:auth:revoked*` until expiry |
| Card plane rows (users by wallet, cards, operations, webhook events, Relay orders) | Postgres `edger_one` | kept; no PAN, CVV or KYC fields |
| Apple Pay code (sealed) | Redis `edger:cards:applepay:*` | 10 minutes |

## Audit scope

In scope: `backend/src/**` (all of it), `backend/Dockerfile`, `.github/workflows/ci.yml`, `tools/` and
`scripts/publish.ts`. Out of scope: `docs/spec/` (the brief), test fixtures (recorded third-party data).

See also [invariants.md](invariants.md), [threat-model.md](threat-model.md), [SECURITY.md](../SECURITY.md).

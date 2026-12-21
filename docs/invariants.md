# Invariants

Rules the code must always keep, each with the test that proves it. Paths are under `backend/test/`.

| # | Rule | Test |
|---|---|---|
| I-1 | `/hl/exchange` forwards the signed body unchanged, never caches, never retries | `hl.test.ts` "/exchange is a pure passthrough" |
| I-2 | No order or signed call is cached or retried (HL exchange, Aster signed, withdraw, 1inch build, LI.FI POST, LI.FI quote and status at any sub-path) | `hl.test.ts`, `aster.test.ts` "signed calls are never cached and never retried", `market-swap.test.ts` |
| I-3 | Non-2xx upstream answers are never cached | `hl.test.ts` "does not cache an upstream error" |
| I-4 | Aster calls are signed as the session's wallet only; a caller cannot set `user`, `signer`, `nonce` or `signature` | `aster.test.ts` "signs as the session's wallet", `aster-auth.test.ts` "refuses a caller-supplied" |
| I-5 | The server never registers an Aster agent with withdraw rights | `aster.test.ts` "approval refuses another agent" |
| I-6 | Agent keys are never stored in plain text and open only for their owner | `keystore.test.ts` |
| I-7 | Keys and tokens never appear in a response or a log | `infra.test.ts` "keys never reach a response or a log" |
| I-8 | A missing secret makes only its endpoints answer 503; the server still starts | `market-swap.test.ts` "answers 503 without ONEINCH_API_KEY", `session.test.ts` "answers 503" |
| I-9 | A session lasts 15 minutes; fresh-auth lasts 5 minutes and is bound to one session | `session.test.ts` |
| I-10 | A sign-in message works once, only for our domain and URI | `session.test.ts` "replayed", "wrong-domain" |
| I-11 | Proxies forward only allow-listed paths | `aster.test.ts` "refuses private or unknown paths", `market-swap.test.ts` "refuses paths outside" |
| I-12 | The image proxy fetches only public https images seen in our feeds | `news.test.ts` img-proxy, `image-guard.test.ts` |
| I-13 | The relay forwards public channels only, one upstream subscription per topic | `relay.test.ts` |
| I-17 | One client address cannot hold more than 20 relay connections | `relay.test.ts` "relay connection limits", `infra.test.ts` "relay client address" |
| I-14 | A taken port stops the server | `coverage-extra.test.ts` "refuses to start when the port is taken" |
| I-15 | `.env.example` lists exactly the settings the code reads, all empty | `infra.test.ts` ".env.example matches the code exactly" |
| I-16 | Redis down never stops the server | `infra.test.ts` "keeps running with Redis down" |
| I-18 | Replacing an existing Aster agent needs a fresh wallet signature; logout ends a session; sign-in only on listed chain ids | `aster.test.ts` "replacing an existing agent", `session.test.ts` logout, logout-all, chain |
| I-19 | Card operation status follows spec §5: `completed` sticky, `failed` leaves only to `processing` on provider progress, `processing`/`review` never regress | `card-units.test.ts` "status advancement" (every pair and 5,000 random walks) |
| I-20 | Reveal writes nothing: no DB insert or update, no PAN or CVV in a log, `no-store` answer, fresh auth required | `card-inbox.test.ts` "reveal" |
| I-21 | Webhooks: HMAC over the raw body in constant time, 64 KB cap, spec event list plus three named in N-067, one row per event id, amounts kept exact | `card-inbox.test.ts` "webhook inbox", `card-build5.test.ts` "izipay events" |
| I-22 | The Apple Pay code lives only in Redis, sealed; an older code never replaces a newer one; a code is kept only while the user's own waiting window (armed with a fresh signature) is open | `card-inbox.test.ts` "Apple Pay", "card.otp goes to Redis only", "no waiting window open" |
| I-23 | No route can change a Relay order's recipient or amount, or replace an operation's invoice | `card-chaos.test.ts` "admin-path scan" |
| I-24 | Every operation ends `completed`, `failed`, `expired` or `review`, even when the provider dies mid-way | `card-chaos.test.ts` "chaos" (100 runs) |
| I-25 | A live key only runs in live mode; mock and sandbox refuse live writes; mock cannot reach a network; sandbox needs a test key | `card-units.test.ts` "live/mock isolation at boot", `card-build5.test.ts` "simulator refuses" |
| I-26 | A webhook only matches records of its own provider scope; test mode never touches a live record, provider B never touches A | `card-build3.test.ts` "provider scope" |
| I-27 | A production server with cards on refuses test cards and the stand-in Relay | `card-build3.test.ts` "a production server refuses", CI card boot step |
| I-28 | Spec §9 caps: 3 operations and $2,000 a day, 1 unpaid invoice, $5 minimum, $10,000 balance (fresh from the provider), 30-minute grace then review | `card-build3.test.ts` "every spec §9 velocity cap" |
| I-29 | A screening hit blocks the fill and the reload is refunded at its deadline; no list loaded means reloads are refused | `card-build3.test.ts` "screening", `card-chaos.test.ts` Build 3 chaos |
| I-30 | Card ordering only from countries on `CARD_COUNTRIES`; empty list or no country data means closed | `card-build3.test.ts` "geofence", `build3-units.test.ts` "IP to country" |
| I-31 | The BIN switch has no route; it moves new cards only, with the same reload flow; every flip raises an alert | `card-build3.test.ts` "provider B and the BIN switch", `card-chaos.test.ts` "admin-path scan" |
| I-32 | Alerts never carry a token, key, full address or URL path, and each type is rate-limited | `build3-units.test.ts` "alerts" |
| I-33 | Only `NETWORK_MODE=live` with the exact confirm value, production, real origins and rotated secrets reaches mainnet; any mixed state never starts | `launch-guard.test.ts` |
| I-34 | The card balance cap counts paid but not yet credited top-ups | `card-build4.test.ts` "balance cap" |
| I-35 | Freeze needs a session; unfreeze needs a fresh wallet signature; the stored state follows the provider only | `card-build4.test.ts` "one-tap freeze", `card-chaos.test.ts` admin-path scan |
| I-36 | A direct USDT payment step is built by the server from the stored invoice (address, exact amount, network); test modes name a stub token, never real USDT | `card-build5.test.ts` "settlement" |
| I-37 | No email, display name, card number or 3-D Secure code from a provider event is ever stored; only the last four digits are kept | `card-build5.test.ts` "stores no email", "only a wallet_provision code" |
| I-38 | The izipay client never reuses a request signature and waits out a 429's Retry-After without calling izipay | `card-build5.test.ts` "never reuses a signature", "429 RATE_LIMITED" |
| I-39 | A direct USDT payment counts only once the chain shows it final, on the invoice's token, to izipay's address, for the exact amount, from a payer screened clear; until then izipay's paid and credited events wait (at most the processing grace); live mode refuses direct payments without the check | `card-build6.test.ts` "payer check in the payment flow", "on-chain payer reader", `npm run payer-check:testnet` |
| I-40 | A screening hit or an unproven payer leaves a flag on the operation that is never cleared; a flagged operation stays in review until credited, and a credit of a flagged operation raises a red alert | `card-build6.test.ts` "izipay credits anyway", "Relay route" |
| I-41 | A card that must be frozen (flagged credit, screening hit, payer problem, a top-up charged to our balance) stays in Postgres until the provider took the freeze; a restart never loses one, and a refused freeze is retried after a growing pause | `card-build7.test.ts` "stays in Postgres", "queued in the same transaction" |
| I-42 | The sandbox allowances (placeholder pay-in address with no step to sign; a top-up taken from the account balance counted as paid) apply only with izipay in sandbox mode; in live a top-up paid from our balance is flagged, sent to review, its card frozen and a red alarm raised | `card-build7.test.ts` "sandbox shapes through our routes", "the same answer in live mode" |
| I-43 | A LI.FI transaction is signed only after its data is decoded with LI.FI's pinned contract definitions and matches the request: receiver, tokens, exact amount, network, no call on arrival, swap function matches the tokens, later swaps pull nothing from the wallet and chain, approval exactly the amount, Across input token = the approved token, refund and depositor addresses = the user, token addresses and decimals pinned in the app, delivered amount at least a backend-independent price less 3% (swaps) or 5% (routes); unknown functions (Relay depository, LI.FI intents) are refused | `apps/web/src/desk/lifi.test.ts` (real quotes; receiver, token, amount, network, refund, fee, multiplier, arrival, function type, extra-pull and swap-chain fields tampered one by one), `feeds.test.ts` "Independent prices", `hlsign.test.ts` "LI.FI quote checks" |
| I-44 | After a deploy, every served site file and the running backend build match the fingerprint written at deploy time, and a live check refuses a site built for the local backend | `backend/test/build-fingerprint.test.ts` |

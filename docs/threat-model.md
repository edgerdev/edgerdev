# Threat model (backend: trading plane, M5, card plane in test mode)

| Asset | Threat | What stops it | Left over |
|---|---|---|---|
| User money on Hyperliquid | Gateway changes an order | The order is signed in the wallet; the venue checks the signature; the gateway forwards bytes unchanged | A down gateway blocks trading through it |
| User money on Aster | Leaked agent key trades for the user | AES-256-GCM at rest, secret outside the repo, agent has no withdraw rights, user can revoke at Aster | Server compromise with the secret can trade until revoked (SECURITY.md R-3) |
| User money on Aster | One user makes the server trade for another | Session required; `user` always comes from the session; reserved fields refused | None known |
| Sessions | Stolen or replayed sign-in | Single-use nonce, domain and URI check, 5-minute message age, 15-minute token | A stolen token works for up to 15 minutes; sensitive actions also need fresh-auth |
| Sensitive actions (card, later) | Session token alone used | Fresh EIP-712 signature bound to that session, 5 minutes | None known |
| Internal network | Image proxy used to reach internal hosts | https only, public addresses checked at connect time, no redirects, feed-seen URLs only | None known |
| API keys (1inch, LI.FI) | Key leaks to the browser or logs | Added server-side; headers hidden in logs; test checks responses and logs | None known |
| Availability | Floods | Rate limit per IP, body and answer size caps, relay limits per message and subscription, 20 relay connections per address, 1000 Hyperliquid topics in total | Behind a proxy the IP limit is shared (SPEC_NOTES N-028) |
| Upstream access | Aster blocks spoofed headers | None; spec choice | SECURITY.md R-2 |
| Script on our origin | A hostile feed or upstream sends markup | Upstream HTML is sent as plain text; every non-JSON answer has a sandbox policy and nosniff | None known |
| Card details (PAN, CVV) | Stored or logged by us | Fetched live only on reveal, `no-store`, never written; tests check logs and DB writes | The provider holds them (trusted) |
| Card reload money | Route changed to another address | Recipient and amount come only from the provider's stored invoice; no route edits a Relay order; every payment step (a direct USDT transfer or a Relay step) must hit allow-listed contracts; test modes name a stub token, never real USDT | Live Relay not built (M8); a direct transfer cannot be pulled back: its real payer is read on chain and screened before fill, and a listed or unproven payer goes to review with a lasting flag and the card frozen (N-066, N-075, N-076) |
| Card state | Forged or replayed provider webhook | HMAC over the raw body, constant time, 64 KB cap, event allowlist, dedupe by event id, sandbox and live events kept apart, personal fields removed before storage | Format from izipay's docs, not yet seen live (SECURITY.md R-7) |
| Apple Pay code | Leak or stale code shown | Redis only, AES-GCM, 10-minute expiry, delivery-time guard, fresh auth to arm | None known |
| Real money in test | Mock mode reaches the real provider | Boot check of live/mock keys; live writes need a flag; the mock has no network code | None known |
| Supply chain | Malicious package | Exact versions, no install scripts, 3-day age rule, audit and Semgrep in CI | Normal npm risk |

## What this does not protect

- A user's own wallet or device: a compromised wallet or browser can sign anything, including Hyperliquid
  orders and Aster agent approvals.
- A compromised server: whoever controls the server and its `.env` can trade with stored Aster agent keys (not
  withdraw) until users revoke them.
- The venues themselves: Hyperliquid, Aster, 1inch, LI.FI and the news feeds are trusted for what they return. For LI.FI the transaction it builds is decoded and checked in the app before signing (receiver, refund addresses, tokens, amount, network, delivered amount); its price is bounded by the app's own prices to 3% (swaps) or 5% (routes) (SECURITY.md R-11, closed).
- Market risk: the backend does not judge whether an order is a good idea.
- The card plane in live mode: the izipay client is built to izipay's public docs but not yet run against the
  sandbox (M7), and live Relay (M8) is not built; only test mode is covered here.

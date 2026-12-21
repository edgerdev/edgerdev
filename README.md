<div align="center">

# EDGER ONE

**Two DEXs, one terminal: non-custodial perps on Hyperliquid and Aster, signed in your own wallet.**

[![CI](https://github.com/edgerdev/edgerdev/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/edgerdev/edgerdev/actions/workflows/ci.yml)
[![Security](https://github.com/edgerdev/edgerdev/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/edgerdev/edgerdev/actions/workflows/security.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Network: testnet](https://img.shields.io/badge/network-testnet-6f42c1.svg)](#roadmap)
[![Status: testnet](https://img.shields.io/badge/status-testnet-orange.svg)](#roadmap)

[Site](https://edgerone.org) · [Security](SECURITY.md) · [Architecture](docs/architecture.md) · [Threat model](docs/threat-model.md) · [Changelog](CHANGELOG.md)

</div>

---

## Contents

- [Overview](#overview)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Routes](#routes)
- [Card](#card)
- [Security](#security)
- [Roadmap](#roadmap)
- [Repository layout](#repository-layout)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Links](#links)

## Overview

EDGER ONE is a trading desk for perpetuals on two DEXs that behaves like one app. Traders who use **Hyperliquid**
and **Aster** usually keep two tabs, two wallet connections and two trade histories. EDGER ONE puts both venues
behind one chart, one order panel and one positions list, and one toggle switches between them. Everything runs
on **testnet** today: Hyperliquid testnet, Aster testnet and the card provider's sandbox.

The desk is **non-custodial**. Hyperliquid orders are signed in the user's own wallet and passed through
unchanged. Aster orders are signed with a per-user agent key the user approves once; the backend keeps it
encrypted, and it can trade but never withdraw. Money stays in the user's wallet and venue accounts. Around the
trading core sit markets, news, a portfolio across both venues, a transfer page and the **STTMA** signals. A
reloadable virtual card is built in **test mode only**: nothing in this repository can issue a real card.

| What you do | How it works |
| --- | --- |
| Connect | One wallet for both venues: MetaMask, Rabby, Phantom (EVM), Coinbase, or a WalletConnect QR code |
| Trade | Basic mode on Hyperliquid, Extra mode on Aster; market and limit orders with TP and SL, on Lightweight Charts v5 |
| Move | Any listed EVM token in through LI.FI, USDC to Hyperliquid through Circle CCTP, moves between venues |
| Card | Issue, top up, reveal, freeze; runs against izipay's sandbox and a mock provider |

## How it works

### 1. Basic mode: Hyperliquid, signed in your wallet

Each Hyperliquid order is built in the browser and signed by the user's wallet; `POST /api/hl/exchange` passes
it to Hyperliquid unchanged, and the backend holds no Hyperliquid key. To spare a wallet prompt on every order,
the wallet approves a Hyperliquid **agent key** once, kept in the browser per wallet and network. Hyperliquid
lets an agent place and cancel orders, never withdraw, in the web app.

### 2. Extra mode: Aster, with an agent key approved once

Aster orders are signed **server-side**. The user approves an agent once with an EIP-712 signature, and the
backend stores its key **AES-256-GCM encrypted**, bound to the owner's address. Signed routes always sign as the
session's wallet; an agent with withdraw rights is refused; replacing one needs a fresh wallet signature. The
honest limit: leaked key material could trade that user's Aster account until the user revokes the agent
([`backend/src/routes/aster.ts`](backend/src/routes/aster.ts), [`backend/src/lib/agent-keystore.ts`](backend/src/lib/agent-keystore.ts)).

### 3. The live data relay

Hyperliquid, Aster, Binance, CoinGecko and Fear and Greed data go through the backend, cached briefly so rate
limits are shared; order placement is never cached or retried. A WebSocket relay fans one upstream connection out
to every browser: `/ws` for Hyperliquid (50-second keepalive) and `/aster-stream` for Aster ([`backend/src/ws/relay.ts`](backend/src/ws/relay.ts)).

### 4. Moving money in with any EVM token

**LI.FI** quotes come through the backend, and the app decodes the transaction data before the wallet signs:
receiver, tokens, exact amount, network and every refund address must match, and the minimum received comes from
an independent price, never from the quote. USDC reaches Hyperliquid through **Circle CCTP**: the wallet signs on
Arbitrum and Circle's forwarder credits the same wallet, all in the web app.

### 5. STTMA signals

A main and a fast SuperTrend, a TMA band, an RSI panel and a signal state machine, ported to TypeScript and drawn
on BTC, ETH and SOL at 5M, 15M, 4H and 1D; a golden-file test replays the source's sample signals exactly. The
house preset comes from the backend with an **Ed25519 signature** that the app checks against a built-in public
key ([`backend/src/indicators/sign.ts`](backend/src/indicators/sign.ts)).

## Architecture

```mermaid
flowchart TB
    subgraph Browser["User's browser"]
        APP[Web app<br/>Next.js static build]
        W[User's wallet]
        HA[Hyperliquid agent key<br/>approved once]
    end
    subgraph Backend["Backend: Fastify 5, port 3011"]
        PX[Proxies and caches<br/>market data, news, swaps, routes]
        RL[WebSocket relay<br/>/ws and /aster-stream]
        AU[Sign-in<br/>SIWE, fresh signature]
        AS[Aster signer<br/>encrypted agent keys]
        IND[Signed presets<br/>Ed25519]
        CP[Card plane<br/>test mode]
        AL[Alerts and status page]
    end
    subgraph Stores["Stores"]
        R[(Redis)]
        PG[(Postgres<br/>card plane)]
    end
    subgraph Outside["Venues and providers"]
        HL[Hyperliquid]
        AD[Aster]
        LF[LI.FI and 1inch]
        CC[Circle CCTP]
        IZ[izipay sandbox]
        RY[Relay]
    end
    W & HA -->|sign| APP
    APP -->|signed order| PX -->|passthrough| HL
    PX --> LF
    APP <--> RL <--> HL & AD
    APP --> AU & AS & IND & CP
    AU & AS --> R
    AS --> AD
    CP --> PG & IZ & RY
    W -->|USDC on Arbitrum| CC --> HL
    CP & AU & PX --> AL
```

**Walkthrough**

1. **Connect and sign in.** The wallet connects through EIP-6963 discovery or WalletConnect, then signs in with
   SIWE (EIP-4361): a single-use nonce and a 15-minute session ([`backend/src/routes/session.ts`](backend/src/routes/session.ts)).
2. **Market data.** REST calls go through the proxies and caches, live ticks through the relay. Every proxy has
   a path and method allow list ([`backend/src/routes/`](backend/src/routes)).
3. **Orders.** Hyperliquid orders are signed in the browser and passed through unchanged
   ([`backend/src/routes/hl.ts`](backend/src/routes/hl.ts)). Aster orders are signed with the user's own agent
   key, decrypted only to sign for the session's wallet ([`backend/src/lib/aster-auth.ts`](backend/src/lib/aster-auth.ts)).
4. **Money moves.** LI.FI and 1inch quotes go through the backend with the keys added there; the wallet signs
   after the app has checked the transaction. CCTP goes from the wallet straight to Circle's contracts.
5. **Card plane.** Behind a feature flag, with its own Postgres tables, against izipay's sandbox or a mock
   provider, and a Relay stub for top-ups paid from other chains ([`backend/src/card/`](backend/src/card)).
6. **Alerts and status.** Errors and risk alarms go to the team's alert group; `GET /status` shows trading-plane
   uptime and which card provider new cards go to ([`backend/src/alerts/`](backend/src/alerts)).

The web app's source is not part of this repository.

## Routes

One Fastify server on port `3011`: the trading plane under `/api`, the card plane and presets under `/v1`
(modules: [`docs/architecture.md`](docs/architecture.md)).

> **Test mode and live mode.** One setting, `NETWORK_MODE`, moves everything from test to live. Test mode, the
> default, uses Hyperliquid and Aster testnets, izipay's sandbox or the mock provider, and the Relay stub. Live
> mode starts only with the owner's confirm value, real origins and rotated secrets, and a live card key works
> only in live mode. Mock mode can never reach a real provider; the server checks this at boot.

| Route | What it does |
| --- | --- |
| `POST /api/hl/info`, `/api/hl-testnet/info` | Hyperliquid market and account data, cached per request type |
| `POST /api/hl/exchange`, `/api/hl-testnet/exchange` | Passes a wallet-signed Hyperliquid order through unchanged |
| `/api/aster-signed/*`, `/api/aster-agent` | Aster orders signed with the user's agent key; agent approval and status |
| `/api/aster-fapi/*`, `/api/binance/*`, `/api/coingecko/*`, `/api/feargreed/*` | Market data, cached to share rate limits |
| `/api/lifi-api/*`, `GET /api/swap/:chainId/:op` | LI.FI routes and 1inch swaps, with the provider keys added server-side |
| `GET /api/news`, `GET /api/img-proxy` | Eight news feeds in one list; images only from those feeds |
| `/api/auth/*` | SIWE sign-in, session, fresh signature, sign-out of one or every session |
| `/v1/indicators/*`, `/v1/app/indicators/*` | The signed STTMA preset, its public key, and the user's saved presets |
| `/v1/app/cards/*`, `/v1/app/card-operations/*` | Card issue, top-up, reveal, freeze, transactions, Apple Pay (test mode) |
| `POST /v1/webhooks/izipay` | The card provider's webhook inbox, HMAC-checked |
| `GET /status`, `GET /health` | Public status page; health with uptime and version |
| `/ws`, `/aster-stream` | WebSocket relay to Hyperliquid and Aster |

## Card

The card plane runs in **test mode only**, end to end through our own routes, against izipay's sandbox or an
in-process mock. Card ordering stays closed until `CARD_COUNTRIES` lists countries.

### Networks and top-up

| Paid with | Network | How it reaches the card |
| --- | --- | --- |
| USDT | TRON (TRC-20, the default), BSC, Ethereum, Polygon | One transfer to the invoice's address |
| USDT or USDC | Ethereum, Arbitrum, Optimism, Polygon, BSC; USDC on Base | Relay converts it into the invoice's exact USDT |

### Pricing (sandbox values)

Values from izipay's sandbox; live pricing may differ and is always read from the provider.

| Item | Sandbox value |
| --- | --- |
| Virtual card, Mastercard or Visa range | $10.00 |
| Mastercard with Apple Pay | $20.00 (not open for new cards in the sandbox) |
| Top-up commission | 3% |
| Network fee per top-up | TRC-20 $2.00, Ethereum $2.00, BSC $0.10, Polygon $0.10 |

### Limits

The spec §9 caps sit below the provider's own limits ([`backend/src/card/service.ts`](backend/src/card/service.ts)).

| Limit | Value |
| --- | --- |
| Operations per day | 3 |
| Amount per day | $2,000 |
| Unpaid invoices at once | 1 |
| Smallest top-up | $5 |
| Largest card balance | $10,000 |
| Grace after an invoice expires | 30 minutes, then the operation goes to review |

### Security rules

| Rule | How the code keeps it |
| --- | --- |
| Card number and CVV are never stored | Reveal reads them live, answers with `no-store`, never logs them; tested against the logs and the DB writes |
| Reveal and Apple Pay need a fresh signature | A session alone is not enough: a separate EIP-712 signature, valid 5 minutes |
| Apple Pay code in Redis only | AES-GCM, 10-minute expiry; an older code never replaces a newer one |
| Webhooks are checked | HMAC in constant time over the raw body, 64 KB cap, deduplicated, allow-listed event types |
| Nobody can redirect money | No route can change the recipient or amount of an operation or a Relay order |
| Screening before a top-up counts | Sanctions and known-exploit lists; the real payer of a direct payment is read on chain |

## Security

The backend holds no user money and no Hyperliquid key. The policy, the accepted risks (each with what limits
it) and the incident runbook are in [**SECURITY.md**](SECURITY.md); the threat model in [`docs/threat-model.md`](docs/threat-model.md).

- **No secret in the repo.** Settings live in `backend/.env`, never committed; any missing secret makes only the
  routes that need it answer 503. Third-party keys are added server-side and never reach the browser.
- **Hard limits.** A rate limit per IP on every route; bodies capped at 256 KB, upstream answers at 4 MB,
  WebSocket messages at 16 KB; logs hide key headers. The web app has a strict CSP with no `eval`.
- **Continuous checks.** CI runs strict type checks, lint, tests with coverage, a Docker boot and a publish dry
  run. The Security workflow runs Semgrep, a dependency check and a TruffleHog secret scan, on every push and
  weekly. Actions are pinned to commit SHAs.
- **No external review yet.** No independent firm has reviewed this code. Please report a problem through
  GitHub's private vulnerability reporting on this repository, not in a public issue.

| Accepted risk | What limits it |
| --- | --- |
| Aster agent keys are held server-side | AES-GCM at rest, no withdraw rights, the user can revoke the agent at any time |
| Hyperliquid agent key in the browser | A strict CSP stops foreign scripts; the agent cannot withdraw; Medium, accepted |
| Aster may block the browser-like headers the spec asks for | Only public Aster endpoints depend on them; no keys or user data |
| Sessions while Redis is down | Memory fallback that still expires; card reveal and Apple Pay still need a fresh signature |
| Screening and geofence use free lists | A list that never loaded refuses top-ups; a flagged payment raises a red alarm |

## Roadmap

**Built, on testnet**

- The trading plane (proxies, caches, the relay, Hyperliquid passthrough, Aster signing) and Docker (M1).
- Wallet sign-in with SIWE and the fresh-signature check (M5).
- The web app on both venues, money moves through LI.FI, 1inch and Circle CCTP, and STTMA (M2 to M4).
- The card plane in test mode, with the sandbox parts of izipay, Relay, reveal and Apple Pay (M6 to M9).
- The public testnet at edgerone.org: the whole app on testnets and izipay's sandbox, with its status page.
- Risk controls, the backup card provider switch, the status page and alerts (M10, the parts that need no money).

**Waiting on mainnet and the card provider**

- izipay's live account, a real Relay quote into the settlement asset, and Apple Pay for new cards.
- The switch of edgerone.org to mainnet, with rotated secrets.
- A closed beta of 100 users, with every card top-up reviewed for 7 days.

**Later**

- Monthly card statements, web push for fills and top-ups, a server-side TP and SL watcher for Aster, and card
  cashback in USDC, paid only from fees already collected.

## Repository layout

```
.
├── backend/              the gateway (Fastify 5, TypeScript)
│   ├── src/routes/, ws/  Hyperliquid, Aster, market data, swaps, news, sign-in, status; the WebSocket relay
│   ├── src/lib/          caches, fetcher, Aster signing, agent keystore, SIWE and sessions
│   ├── src/card/         card plane: izipay adapter, mock provider, Relay client, webhooks, screening
│   ├── src/indicators/   signed STTMA presets
│   ├── src/alerts/       alert checks for the team's alert group
│   ├── migrations/       Postgres tables (card plane, indicator presets)
│   ├── scripts/          operator tools: deploy check, BIN switch, watchdog, sandbox checks
│   └── test/             unit, property and chaos tests (Vitest)
├── tools/                words, secrets, history and dependency checks used in CI
├── scripts/publish.ts    builds this public copy from the private repository
├── docs/                 architecture, invariants, threat model, the card program stops page
├── SECURITY.md           security policy, accepted risks, incident runbook
├── CHANGELOG.md
└── LICENSE               MIT
```

## Tech stack

| Area | Tools |
| --- | --- |
| Backend | Node 26, TypeScript strict, Fastify 5, ioredis, ws, ethers v6, Drizzle ORM |
| Web app | Next.js 16 (static build, source not in this repository), React 19, viem, Lightweight Charts v5, WalletConnect |
| Data | Redis (sessions, caches, agent keys), Postgres (card plane) |
| Venues | Hyperliquid, Aster |
| Money moves | LI.FI, 1inch, Circle CCTP, Relay |
| Card | izipay (sandbox), a mock provider for tests |
| CI | GitHub Actions: type checks, lint, Vitest with coverage, Docker boot, Semgrep, TruffleHog, dependency check |

## Getting started

### Requirements

- Node 26 for the backend and the repo tools (`.nvmrc`)
- Redis, optional (without it the backend calls upstreams directly); Postgres only for the card plane; Docker, optional

### Install

```bash
git clone https://github.com/edgerdev/edgerdev.git
cd edgerdev
npm ci --ignore-scripts
cd backend && npm ci && cp .env.example .env   # every value may stay empty; never commit this file
```

### Run the tests

```bash
cd backend && npm run typecheck && npm run lint && npm test
cd .. && npm test && npm run words && npm run secrets   # repo tools, words check, secrets check
```

### Run locally

```bash
cd backend && npm run dev            # http://localhost:3011; a missing value makes only its routes answer 503
curl http://localhost:3011/health
scripts/deploy.sh check <URL>        # check a deployed server: health, status, network mode, streams, sign-in
docker build -t edger-one-backend . && docker run --rm -p 3011:3011 --env-file .env edger-one-backend
```

### Card plane in test mode

Set `CARDS_ENABLED=true`, `DATABASE_URL`, `CARD_DATA_ENC_KEY` and `IZIPAY_WEBHOOK_SECRET` in `backend/.env`.

```bash
cd backend && npm run db:migrate && npm run izipay:sandbox-check -- --mock
```

## Links

- Site (public testnet): [edgerone.org](https://edgerone.org) · Status: [api.edgerone.org/status](https://api.edgerone.org/status)
- Security policy and architecture: [SECURITY.md](SECURITY.md) · [docs/architecture.md](docs/architecture.md)
- Invariants and their tests: [docs/invariants.md](docs/invariants.md) · If the card program stops: [docs/card-program-stops.md](docs/card-program-stops.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)

---

<sub>EDGER ONE is not affiliated with, endorsed by or sponsored by Hyperliquid, Aster, izipay, LI.FI, 1inch,
Circle or Relay; their names identify the services the app connects to. Trading perpetuals with leverage can
lose the whole margin. The card plane runs in test mode and cannot issue a real card. Released under the
[MIT License](LICENSE).</sub>

#!/usr/bin/env bash
# EDGER ONE deploy (docs/DEPLOY.md). Never prints a secret. Never switches a server to live: live mode needs
# NETWORK_MODE=live and CONFIRM_MAINNET in that server's own settings, set by the owner (SPEC_NOTES N-059).
#
#   scripts/deploy.sh staging [--cards]          local Docker staging that matches production, then the full check
#   scripts/deploy.sh vps-docker user@host URL   copy the image to a VPS over SSH, restart it there, then check URL
#   scripts/deploy.sh vps-pm2 user@host DIR URL  copy the built app to a VPS, reload it with PM2, then check URL
#   scripts/deploy.sh site SITE_URL BACKEND_URL [--network live]  after the host serves apps/web/out: compare every file
#   scripts/deploy.sh check URL [--network live] [--cards on]   only the check after a deploy (any host)
#
# Each deploy writes deploy/fingerprint-<commit>.json (the SHA-256 of every built file, docs/DEPLOY.md §9) and the
# check compares what the server really runs and serves against it. /health is not changed for this (N-036).
#
# Railway and Render build the Dockerfile themselves from the private repo: deploy there from their dashboard,
# then run "scripts/deploy.sh check <URL> ...".
set -euo pipefail
cd "$(dirname "$0")/.."
BACKEND="$(pwd)"
TAG="$(git rev-parse --short HEAD)"
say() { printf '\n== %s\n' "$*"; }
FP="deploy/fingerprint-$TAG.json"
fingerprint() { say "build fingerprint"; npx tsx scripts/build-fingerprint.ts --out "$FP" "$@"; }

preflight() {
  say "checks before deploy (typecheck, lint, tests, wording, secrets, dev fingerprints)"
  npm run -s typecheck
  npm run -s lint
  npm test --silent
  (cd .. && npm run -s words && npm run -s secrets)
  npm run -s dev-fingerprints -- --check
  if [ -n "$(git status --porcelain)" ]; then echo "note: the working tree has uncommitted changes; the image is tagged $TAG anyway"; fi
}

build_image() {
  say "building image edger-one-backend:$TAG"
  docker build --platform "${PLATFORM:-linux/$(uname -m | sed 's/x86_64/amd64/;s/arm64/arm64/')}" -t "edger-one-backend:$TAG" -t edger-one-backend:staging "$BACKEND"
}

staging_files() {
  # fresh random values, written once, never printed; these are staging-only values (not dev, not live)
  umask 077
  if [ ! -f deploy/pg_password.txt ]; then openssl rand -hex 24 > deploy/pg_password.txt; fi
  if [ ! -f deploy/staging.env ]; then
    {
      echo "DATABASE_URL=postgres://edger:$(cat deploy/pg_password.txt)@postgres:5432/edger_one"
      echo "SESSION_JWT_SECRET=$(openssl rand -hex 32)"
      echo "AGENT_KEY_ENCRYPTION_SECRET=$(openssl rand -hex 32)"
      echo "CARD_DATA_ENC_KEY=$(openssl rand -hex 32)"
      echo "IZIPAY_WEBHOOK_SECRET=$(openssl rand -hex 32)"
      echo "PROVIDER_B_WEBHOOK_SECRET=$(openssl rand -hex 32)"
      echo "SIWE_DOMAIN=localhost:3011"
      echo "SIWE_URI=http://localhost:3011"
      echo "RELAY_ALLOWED_TARGETS=0x5745b00000000000000000000000000000000001,0x5745b00000000000000000000000000000000002,TStubTokenxxxxxxxxxxxxxxxxxxxxxxxx,TStubReceiverxxxxxxxxxxxxxxxxxxxxx"
      echo "CARD_COUNTRIES=PE,MX"
      # the Mac reaches the container through Docker's bridge: trust it so the check can test the geofence
      echo "TRUST_PROXY=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
    } > deploy/staging.env
  fi
}

wait_health() {
  for _ in $(seq 1 60); do
    if curl -fsS "$1/health" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "the server did not answer /health within 2 minutes"; return 1
}

case "${1:-}" in
  staging)
    CARDS=false; [ "${2:-}" = "--cards" ] && CARDS=true
    if lsof -nP -iTCP:3011 -sTCP:LISTEN >/dev/null 2>&1 && ! docker compose -f deploy/docker-compose.staging.yml ps --status running backend 2>/dev/null | grep -q backend; then
      echo "port 3011 is taken by another program: stop here and tell the owner"; exit 1
    fi
    [ "${SKIP_PREFLIGHT:-}" = "1" ] || preflight
    build_image
    fingerprint --image "edger-one-backend:$TAG"
    staging_files
    say "starting staging (NODE_ENV=$([ "$CARDS" = true ] && echo staging || echo production), cards $CARDS, test mode)"
    # production refuses test cards (SPEC_NOTES N-046), so the cards run uses NODE_ENV=staging
    EDGER_IMAGE_TAG="$TAG" EDGER_CARDS="$CARDS" EDGER_NODE_ENV="$([ "$CARDS" = true ] && echo staging || echo production)" \
      docker compose -f deploy/docker-compose.staging.yml up -d --no-build --force-recreate backend
    wait_health http://127.0.0.1:3011
    say "check after deploy"
    npx tsx scripts/deploy-check.ts http://127.0.0.1:3011 --network test --cards "$([ "$CARDS" = true ] && echo on || echo off)" --image "edger-one-backend:$TAG" \
      --fingerprint "$FP" --compose deploy/docker-compose.staging.yml ${OUT:+--out "$OUT"}
    ;;
  vps-docker)
    HOST="${2:?user@host}"; URL="${3:?public URL}"
    preflight; PLATFORM=linux/amd64 build_image
    fingerprint --image "edger-one-backend:$TAG"
    say "copying the image to $HOST"
    docker save "edger-one-backend:$TAG" | gzip | ssh "$HOST" 'gunzip | docker load'
    say "restarting on $HOST (its own ~/edger-one/.env and docker-compose.yml, written by the owner)"
    ssh "$HOST" "cd ~/edger-one && EDGER_IMAGE_TAG=$TAG docker compose up -d --force-recreate backend"
    wait_health "$URL"
    npx tsx scripts/deploy-check.ts "$URL" --fingerprint "$FP" --ssh "$HOST" --remote-compose-dir edger-one "${@:4}"
    ;;
  vps-pm2)
    HOST="${2:?user@host}"; DIR="${3:?folder on the server}"; URL="${4:?public URL}"
    preflight
    say "building and copying to $HOST:$DIR"
    npm run -s build
    fingerprint --dist dist
    rsync -az --delete --exclude .env --exclude data dist package.json package-lock.json .npmrc migrations config deploy/ecosystem.config.cjs "$HOST:$DIR/"
    ssh -- "$HOST" "cd $(printf '%q' "$DIR") && npm ci --omit=dev --ignore-scripts && pm2 startOrReload ecosystem.config.cjs --update-env && pm2 save"
    wait_health "$URL"
    npx tsx scripts/deploy-check.ts "$URL" --fingerprint "$FP" --ssh "$HOST" --remote-dist "$DIR" "${@:5}"
    ;;
  site)
    SITE="${2:?site URL}"; URL="${3:?backend URL}"; shift 3
    FP="deploy/fingerprint-site-$TAG.json"
    # SITE_OUT: the folder that was uploaded (default the repo build; the public testnet uploads a build made for
    # api.edgerone.org, docs/DEPLOY.md §10)
    fingerprint --site "${SITE_OUT:-../apps/web/out}"
    npx tsx scripts/deploy-check.ts "$URL" --fingerprint "$FP" --site "$SITE" "$@"
    ;;
  check)
    URL="${2:?URL}"; shift 2
    npx tsx scripts/deploy-check.ts "$URL" "$@"
    ;;
  *)
    sed -n '2,17p' "$0"; exit 1
    ;;
esac

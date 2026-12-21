# EDGER ONE backend. Node 26 (Active LTS, SPEC_NOTES N-032), non-root, no install scripts.
# base pinned by digest (node:26.15.1-bookworm-slim, looked up 2026-12-18)
FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e
ENV NODE_ENV=production PORT=3011
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# card-plane SQL migrations (applied at boot when CARDS_ENABLED=true)
COPY --chown=node:node migrations ./migrations
# dev-secret fingerprints: a live boot refuses any secret that was never rotated (SPEC_NOTES N-059)
COPY --chown=node:node config ./config
# the IP-country file is downloaded here (SPEC_NOTES N-053); mount a volume to keep it across restarts
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3011
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3011)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]

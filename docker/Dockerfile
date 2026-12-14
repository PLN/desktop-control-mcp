# syntax=docker/dockerfile:1
# desktop-control-mcp (§11.3): two stages on the same digest-pinned Node 24 slim base. Build context is
# the repository root:  docker build -f docker/Dockerfile -t desktop-control-mcp .
# To move the base, resolve the new digest of node:24-trixie-slim and replace it here (one place).
ARG NODE_IMAGE=node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# No install scripts run (lint:scripts keeps that safe); sharp ships prebuilt platform packages.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json LICENSE NOTICE ./
COPY src ./src
COPY scripts ./scripts
RUN npx tsc -p tsconfig.json \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
 && node scripts/gen-notices.mjs THIRD-PARTY-NOTICES.txt

FROM ${NODE_IMAGE}
# tini reaps and forwards signals; tesseract with English for host OCR (§6.4). npm and corepack are
# not needed at run time and are removed with everything they could install.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini tesseract-ocr tesseract-ocr-eng ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
 && mkdir -p /data && chown node:node /data
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD-PARTY-NOTICES.txt ./
COPY docker/entrypoint.sh /usr/local/bin/dcm-entrypoint
COPY docker/healthcheck.mjs ./docker/healthcheck.mjs
RUN chmod 0755 /usr/local/bin/dcm-entrypoint

# A container is reached through its published port, so HTTP binds all interfaces inside it. The
# bearer is still required, and DCM_HTTP_ARM stays empty (look only) until the operator sets it.
ENV NODE_ENV=production \
    DCM_HTTP_HOST=0.0.0.0 \
    DCM_LOG_FORMAT=json
# Pinned certificates and worker identities (later phases) live here.
VOLUME ["/data"]
USER node:node
EXPOSE 8770
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "/app/docker/healthcheck.mjs"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/dcm-entrypoint"]
CMD ["serve"]

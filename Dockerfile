# Multi-stage MIT-clean production image for Telo-Campus (Higher-Ed Web Server)
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund

COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3100
ENV TELO_RUNTIME_TARGET=web
ENV TEACHCUB_DATA_DIR=/app/data

# Python 3 runtime (+ ca-certificates for TLS) for higher-ed offline validators (check_plan.py / deck_check.py / etc.)
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/data/uploads /app/data/cache

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/server/package.json ./apps/server/
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/server/src/db/schema.mysql.sql ./apps/server/dist/db/schema.mysql.sql
COPY --from=builder /app/apps/web/dist ./apps/web/dist
COPY --from=builder /app/assets ./assets
COPY --from=builder /app/scripts ./scripts

VOLUME ["/app/data"]
EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3100') + '/api/health').then((r) => (r.ok ? r.json() : Promise.reject())).then((d) => process.exit(d && d.ok && (d.dbDriver !== 'mysql' || d.mysqlReady) ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/server/dist/index.js"]

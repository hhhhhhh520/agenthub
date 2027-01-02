# syntax=docker/dockerfile:1
FROM node:22-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    curl \
    python3 \
    procps \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npm ci --no-audit --no-fund && npx prisma generate

FROM deps AS builder
COPY . .
ENV DATABASE_URL="file:/tmp/build.db"
RUN npm run build && rm -f /tmp/build.db*

FROM base AS runner
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV DATABASE_URL="file:/data/agenthub.db"
ENV AGENTHUB_WORKSPACE_ROOT="/workspaces"
ENV AGENTHUB_ACP_HOME="/acp-home"

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/src/generated ./src/generated
COPY --from=builder /app/src/mcp-server ./src/mcp-server
COPY --from=builder /app/src/lib ./src/lib
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/next.config.ts ./next.config.ts

RUN chmod +x /app/scripts/docker-entrypoint.sh /app/scripts/unix/*.sh \
  && mkdir -p /data /workspaces /acp-home \
  && git config --system user.name "AgentHub" \
  && git config --system user.email "agenthub@local"

EXPOSE 3000
VOLUME ["/data", "/workspaces", "/acp-home"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/auth/status >/dev/null || exit 1

ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]

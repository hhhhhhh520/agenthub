#!/usr/bin/env bash
set -euo pipefail

mkdir -p /data /workspaces /acp-home
export DATABASE_URL="${DATABASE_URL:-file:/data/agenthub.db}"
export AGENTHUB_WORKSPACE_ROOT="${AGENTHUB_WORKSPACE_ROOT:-/workspaces}"
export AGENTHUB_ACP_HOME="${AGENTHUB_ACP_HOME:-/acp-home}"

DB_FILE="${DATABASE_URL#file:}"
FRESH_DB=0
if [[ "$DATABASE_URL" == file:* && ! -f "$DB_FILE" ]]; then
  FRESH_DB=1
fi

npx prisma db push

if [[ "$FRESH_DB" -eq 1 ]]; then
  echo "[AgentHub] Fresh database detected; seeding preset agents..."
  npx tsx prisma/seed.ts || true
fi

exec node node_modules/next/dist/bin/next start -H "${HOSTNAME:-0.0.0.0}" -p "${PORT:-3000}"

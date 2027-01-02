#!/usr/bin/env bash
# AgentHub macOS / Linux one-click background launcher
# Usage:
#   ./scripts/unix/start-agenthub.sh [--port 3000] [--lan] [--rebuild] [--no-browser]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

PORT="${AGENTHUB_PORT:-3000}"
HOST="127.0.0.1"
REBUILD=0
OPEN_BROWSER=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port|-p)
      PORT="${2:?missing port value}"
      shift 2
      ;;
    --lan)
      HOST="0.0.0.0"
      shift
      ;;
    --rebuild)
      REBUILD=1
      shift
      ;;
    --no-browser)
      OPEN_BROWSER=0
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--port 3000] [--lan] [--rebuild] [--no-browser]"
      exit 0
      ;;
    *)
      echo "[AgentHub] Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "$HOST" == "0.0.0.0" && -z "${AGENTHUB_ACCESS_TOKEN:-}" ]]; then
  echo "[AgentHub] Warning: --lan enabled without AGENTHUB_ACCESS_TOKEN. Set AGENTHUB_ACCESS_TOKEN before exposing on a shared network." >&2
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[AgentHub] Node.js 20.19+ is required but was not found on PATH." >&2
  exit 1
fi

URL="http://127.0.0.1:${PORT}"
PID_FILE="$REPO_ROOT/.agenthub-server.pid"
LOG_DIR="$REPO_ROOT/logs"
LOG_FILE="$LOG_DIR/agenthub-server.log"
mkdir -p "$LOG_DIR"

open_url() {
  if [[ "$OPEN_BROWSER" -ne 1 ]]; then return; fi
  if [[ "$(uname -s)" == "Darwin" ]] && command -v open >/dev/null 2>&1; then
    open "$URL" >/dev/null 2>&1 &
  elif command -v xdg-open >/dev/null 2>&1 && [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]]; then
    xdg-open "$URL" >/dev/null 2>&1 &
  fi
}

is_agenthub_healthy() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "${URL}/api/auth/status" 2>/dev/null | grep -q '"authEnabled"'
    return $?
  fi
  node -e "fetch('${URL}/api/auth/status').then(r=>r.text()).then(t=>process.exit(t.includes('authEnabled')?0:1)).catch(()=>process.exit(1))"
}

if [[ "$REBUILD" -eq 0 ]] && is_agenthub_healthy; then
  echo "[AgentHub] Already running at ${URL}"
  open_url
  exit 0
fi

if [[ "$REBUILD" -eq 1 && -f "$PID_FILE" ]]; then
  "$SCRIPT_DIR/stop-agenthub.sh" || true
fi

if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
  echo "[AgentHub] Installing dependencies..."
  npm install
fi

if [[ ! -d "$REPO_ROOT/src/generated/prisma" ]]; then
  echo "[AgentHub] Generating Prisma client..."
  npx prisma generate
fi

if [[ ! -f "$REPO_ROOT/dev.db" && -z "${DATABASE_URL:-}" ]]; then
  echo "[AgentHub] Initializing SQLite database & default agents..."
  npx prisma db push
  npx tsx prisma/seed.ts
fi

if [[ "$REBUILD" -eq 1 || ! -f "$REPO_ROOT/.next/BUILD_ID" ]]; then
  echo "[AgentHub] Building production bundle..."
  rm -rf "$REPO_ROOT/.next"
  npm run build
fi

echo "[AgentHub] Starting production server on ${HOST}:${PORT}..."
nohup node "$REPO_ROOT/node_modules/next/dist/bin/next" start -H "$HOST" -p "$PORT" \
  >>"$LOG_FILE" 2>&1 </dev/null &
SERVER_PID=$!
echo "$SERVER_PID" >"$PID_FILE"

for _ in $(seq 1 40); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "[AgentHub] Server exited early. Check $LOG_FILE" >&2
    rm -f "$PID_FILE"
    exit 1
  fi
  if is_agenthub_healthy; then
    echo "[AgentHub] Ready at ${URL} (PID ${SERVER_PID}, log: ${LOG_FILE})"
    open_url
    exit 0
  fi
  sleep 0.5
done

echo "[AgentHub] Timed out waiting for ${URL}/api/auth/status. Check $LOG_FILE" >&2
exit 1

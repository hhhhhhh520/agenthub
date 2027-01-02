#!/usr/bin/env bash
# AgentHub macOS / Linux clean stop script
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
PID_FILE="$REPO_ROOT/.agenthub-server.pid"

if [[ ! -f "$PID_FILE" ]]; then
  echo "[AgentHub] No PID file found ($PID_FILE); server is not tracked as running."
  exit 0
fi

PID="$(tr -d '[:space:]' <"$PID_FILE")"
if [[ ! "$PID" =~ ^[0-9]+$ ]]; then
  echo "[AgentHub] Invalid PID file content; removing stale PID file."
  rm -f "$PID_FILE"
  exit 0
fi

if ! kill -0 "$PID" 2>/dev/null; then
  echo "[AgentHub] Process $PID already exited; cleaning PID file."
  rm -f "$PID_FILE"
  exit 0
fi

CMDLINE="$(ps -p "$PID" -o command= 2>/dev/null || true)"
if [[ -n "$CMDLINE" && "$CMDLINE" != *node* && "$CMDLINE" != *next* ]]; then
  echo "[AgentHub] Refusing to kill PID $PID (not a Node/Next process: $CMDLINE). Remove $PID_FILE manually if stale." >&2
  exit 1
fi

echo "[AgentHub] Stopping server PID $PID..."
kill -TERM "$PID" 2>/dev/null || true

for _ in $(seq 1 20); do
  if ! kill -0 "$PID" 2>/dev/null; then
    rm -f "$PID_FILE"
    echo "[AgentHub] Server stopped cleanly."
    exit 0
  fi
  sleep 0.25
done

echo "[AgentHub] Grace period elapsed; sending SIGKILL to PID $PID..."
kill -KILL "$PID" 2>/dev/null || true
rm -f "$PID_FILE"
echo "[AgentHub] Server stopped."

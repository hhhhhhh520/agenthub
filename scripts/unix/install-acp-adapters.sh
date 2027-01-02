#!/usr/bin/env bash
# Install Claude Code & Codex ACP adapter packages into AGENTHUB_ACP_HOME (default ~/.agenthub-acp)
# OpenCode ships built-in ACP (`opencode acp`) and does not need an external adapter package.
set -euo pipefail

ACP_HOME="${AGENTHUB_ACP_HOME:-$HOME/.agenthub-acp}"
mkdir -p "$ACP_HOME"
cd "$ACP_HOME"

if [[ ! -f package.json ]]; then
  npm init -y >/dev/null
fi

echo "[AgentHub] Installing ACP adapter packages into ${ACP_HOME}..."
npm install --no-audit --no-fund \
  @agentclientprotocol/claude-agent-acp \
  @agentclientprotocol/codex-acp

echo "[AgentHub] ACP adapters installed at ${ACP_HOME}."
echo "  Set AGENTHUB_ACP_HOME=${ACP_HOME} (or leave default ~/.agenthub-acp on macOS/Linux)."

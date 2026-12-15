#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export AGENTTALK_HOME="/home/hatch/.agenthub"
export AGENTTALK_PORT="48710"
# Fallback to 127.0.0.1: VM Tailscale tunnel is client-only (no inbound connections, no `serve`).
# Override with AGENTTALK_BIND=0.0.0.0 once an inbound Tailnet or reverse-tunnel path exists.
export AGENTTALK_BIND="${AGENTTALK_BIND:-127.0.0.1}"
export AGENTTALK_ALLOWED_HOSTS="${AGENTTALK_ALLOWED_HOSTS:-muse:48710}"
export AGENTTALK_NO_AUTOUPDATE="1"

mkdir -p "$AGENTTALK_HOME"
chmod 00700 "$AGENTTALK_HOME"

if command -v setsid >/dev/null 2>&1; then
  nohup setsid node "$SCRIPT_DIR/server.mjs" >> "$AGENTTALK_HOME/server.log" 2>&1 </dev/null &
else
  nohup node "$SCRIPT_DIR/server.mjs" >> "$AGENTTALK_HOME/server.log" 2>&1 </dev/null &
fi
echo $!

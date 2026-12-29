#!/usr/bin/env bash
# Start the VietStream addon locally using a static bearer token.
# The token is read from a file so the literal secret never sits on a
# command line (keeps it out of pipeline secret-masking and shell history).
set -euo pipefail
cd /home/nghiep/Workspace/nuvio-addon

TOKFILE="$HOME/.local/share/xem20-tools/bearer-token.txt"
if [ ! -f "$TOKFILE" ]; then
  echo "token file not found: $TOKFILE" >&2
  exit 2
fi

# Read token from file into the env var the addon config expects.
XEM20_BEARER_TOKEN="$(cat "$TOKFILE")"
export XEM20_BEARER_TOKEN

# Respect PORT if provided; otherwise the addon default (7001).
# NOTE: 7001 may be held by the NoMachine NX daemon (nxnode.bin).
: "${PORT:=7001}"
export PORT

LOGFILE="$HOME/.local/share/xem20-tools/addon.log"
echo "[$(date -u +%FT%TZ)] starting addon on port $PORT with xem20 bearer token (len ${#XEM20_BEARER_TOKEN})" >> "$LOGFILE"
exec node server.js >> "$LOGFILE" 2>&1
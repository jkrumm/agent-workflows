#!/bin/sh
# usage: scripts/with-door-token.sh <command...>
# Runs the command with AGW_GATEWAY_TOOL_TOKEN set (make live-opencode). Unset or empty, it is read from the agw-opencode
# line of the door-tokens file (AGW_DOOR_CALLERS_FILE, else ~/.agent-workflows/data/door-tokens), name and token trimmed
# as scripts/launch.sh does. A file that gives no token stops here with 78, naming the file and the caller; no value is printed.
set -u

if [ -z "${AGW_GATEWAY_TOOL_TOKEN:-}" ]; then
  file="${AGW_DOOR_CALLERS_FILE:-$HOME/.agent-workflows/data/door-tokens}"
  AGW_GATEWAY_TOOL_TOKEN=$(sh "$(dirname "$0")/door-token.sh" "$file" agw-opencode) || AGW_GATEWAY_TOOL_TOKEN=""
  if [ -z "$AGW_GATEWAY_TOOL_TOKEN" ]; then
    echo "with-door-token: no token for the caller agw-opencode in $file (make deploy adds it)" >&2
    exit 78
  fi
  export AGW_GATEWAY_TOOL_TOKEN
fi
exec "$@"

#!/bin/sh
# usage: scripts/door-token.sh <door-tokens file> <caller>
# Prints the caller's token (name=token, both trimmed, CR dropped, the first match), nothing when the file has no such line.
# Read by scripts/verify.sh and scripts/with-door-token.sh.
exec awk 'BEGIN { caller = ARGV[2]; delete ARGV[2] }
  { sub(/\r$/, ""); eq = index($0, "="); if (eq == 0) next
    name = substr($0, 1, eq - 1); gsub(/^[ \t]+|[ \t]+$/, "", name); if (name != caller) next
    token = substr($0, eq + 1); gsub(/^[ \t]+|[ \t]+$/, "", token); print token; exit }' "$1" "$2"

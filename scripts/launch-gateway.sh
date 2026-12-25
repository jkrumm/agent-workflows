#!/bin/zsh
# The inference gateway's launcher: the ProgramArguments of com.jkrumm.agent-workflows-gateway. It runs from a build
# directory (~/.agent-workflows/gateway/<build>: gateway.js, this script, .env.gateway.tpl), never from a release.
# Fail-closed exactly like launch.sh: `secrets-run` (the offline cache) starts nothing unless every ref in
# .env.gateway.tpl resolves, and an empty value ends with 78; refs are named, values never printed.
#
# It reads only .env.gateway.tpl. It never reads ~/.config/agw/iu.env or athena-iu.env: iu.env on the mini
# sets the Athena team key, which belongs to Athena Teamchat only; the gateway holds the personal key (IU_KEY_ID=personal).

set -u

DIR="${0:A:h}"  # <build dir>/launch-gateway.sh -> the build dir
cd "$DIR" || { print -u2 "agent-workflows-gateway: cannot cd to $DIR"; exit 78; }

[[ -f "$DIR/gateway.js" ]] || { print -u2 "agent-workflows-gateway: $DIR/gateway.js missing"; exit 78; }

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SECRETS_RUN="$HOME/.local/bin/secrets-run"
TPL="$DIR/.env.gateway.tpl"

[[ -x "$SECRETS_RUN" ]] || { print -u2 "agent-workflows-gateway: $SECRETS_RUN missing"; exit 78; }
[[ -f "$TPL" ]]         || { print -u2 "agent-workflows-gateway: $TPL missing"; exit 78; }
command -v bun >/dev/null 2>&1 || { print -u2 "agent-workflows-gateway: bun not on PATH"; exit 78; }

# secrets-run starts nothing and names the refs when one is missing (exit 1). A ref can still resolve to an empty value,
# which is as unusable as a missing one. Checked inside the child, where the values exist: the key is named, the value
# never printed. Keys come from the template, so `eval` sees only names.
KEYS=( ${(f)"$(/usr/bin/grep -hoE '^[A-Za-z_][A-Za-z0-9_]*=' "$TPL" | /usr/bin/tr -d =)"} )

# secrets-run resolves whole-value refs only, so the composite values are built after it, inside its child: the usage
# database URL (role usage, database shared; the password URL-encoded the way launch.sh does). The raw USAGE_PG_PASSWORD is
# dropped before the gateway starts; the span and log endpoint is the host agent's, which takes no key. IU_KEY_ID is a constant:
# this process only ever holds the personal key. The pool keys the gateway resolves itself (`secrets-run read`, on PATH).
exec "$SECRETS_RUN" run --env-file="$TPL" -- /bin/sh -c '
  for key in "$@"; do
    eval "value=\${$key-}"
    [ -n "$value" ] || { echo "agent-workflows-gateway: $key resolved to an empty value; refusing to start." >&2; exit 78; }
  done
  USAGE_PG_URL="postgres://usage:$(bun -e "process.stdout.write(encodeURIComponent(process.env.USAGE_PG_PASSWORD))")@127.0.0.1:5432/shared"
  IU_KEY_ID=personal
  export USAGE_PG_URL IU_KEY_ID
  unset USAGE_PG_PASSWORD
  exec bun gateway.js
' sh "${KEYS[@]}"

#!/bin/zsh
# make youtube-extension (on the mini): build packages/youtube-extension with the door's address and the token of the door
# caller youtube-extension, then put the folder into ~/Applications/youtube-extension on the MacBook.
# DELIVER=0 only builds; AGW_YOUTUBE_DOOR_URL overrides the address (default: the agw-image tailnet door).
set -euo pipefail
ROOT=${0:A:h:h}
NAME=youtube-extension
OUT="$ROOT/packages/$NAME/dist/$NAME"
DOOR_TOKENS="${AGW_DOOR_CALLERS_FILE:-$HOME/.agent-workflows/data/door-tokens}"
CONF="$HOME/.config/caddy-tailnet.conf"
die() { print -u2 "youtube-extension: $*"; exit 1; }

url="${AGW_YOUTUBE_DOOR_URL:-}"
if [[ -z "$url" ]]; then
  [[ -r "$CONF" ]] || die "no $CONF to read the tailnet domain from; set AGW_YOUTUBE_DOOR_URL"
  domain=$(/usr/bin/sed -n 's/^DEV_DOMAIN=//p' "$CONF" | tr -d "\"' ")
  [[ -n "$domain" ]] || die "$CONF names no DEV_DOMAIN; set AGW_YOUTUBE_DOOR_URL"
  url="https://agw-image.$domain"
fi
token=$(sh "$ROOT/scripts/door-token.sh" "$DOOR_TOKENS" $NAME) || die "cannot read $DOOR_TOKENS"
[[ -n "$token" ]] || die "no $NAME token in $DOOR_TOKENS (make deploy adds it)"

AGW_YOUTUBE_DOOR_URL="$url" AGW_YOUTUBE_DOOR_TOKEN="$token" bun "$ROOT/packages/$NAME/build.ts" >/dev/null
print "youtube-extension: built $OUT"
[[ "${DELIVER:-1}" == 1 ]] || exit 0

# A put never replaces a file, so an update removes the files of the last delivery first (only those, by name). Chrome
# keeps the loaded folder: one reload on the extensions page picks the new files up.
files=("$OUT"/*(.:t))
ssh iumac "cd ~/Applications/$NAME 2>/dev/null && rm -f -- ${(j: :)files} || test ! -e ~/Applications/$NAME" \
  || die "could not clear the old files on the MacBook"
macbook-file put "$OUT" --into '~/Applications'
# The copy arrives with the default mode; config.json holds the token.
ssh iumac "chmod 600 ~/Applications/$NAME/config.json" || die "could not restrict config.json on the MacBook"
print "youtube-extension: delivered to ~/Applications/$NAME on the MacBook"

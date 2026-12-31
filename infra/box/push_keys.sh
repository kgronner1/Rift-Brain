#!/usr/bin/env bash
# The box's half of infra/push_keys.sh (RJ 497), which runs it here over SSH's stdin: nothing of it stays on the box.
#
#   bash push_keys.sh --env dev|alpha [--fcm-sha <hex>] [--apns-sha <hex> --apns-key-id <id> --apns-team-id <id>] [--apply]
#
# Without --apply: read-only, says what --apply would change. With it, for each key named by its SHA-256:
#   1. the file the Mac staged (keys/.fcm.json.new, keys/.apns.p8.new) is checked against that SHA-256 and moved to
#      /opt/rj/<env>/keys/fcm.json or apns.p8: mode 600 in a directory of mode 700, both the brain's user's
#   2. FCM_KEY_FILE, or APNS_KEY_FILE, APNS_KEY_ID and APNS_TEAM_ID, are set in the brain's .env (its other lines as they
#      were, the file still 600)
#   3. rift-brain-<env> alone is restarted, only if 1 or 2 changed something and its code has src/push/; then its own
#      [push] lines are shown, which name the providers it has keys for
# It prints which files and which .env names change, never a key or a value. Every file is created under umask 077, so
# none is ever readable by anyone else, not even for a moment.
set -euo pipefail
umask 077

RJ_ROOT="${RJ_ROOT:-/opt/rj}"
ENV_NAME=""
FCM_SHA=""
APNS_SHA=""
KEY_ID=""
TEAM_ID=""
APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENV_NAME="${2:?}"; shift 2 ;;
    --fcm-sha) FCM_SHA="${2:?}"; shift 2 ;;
    --apns-sha) APNS_SHA="${2:?}"; shift 2 ;;
    --apns-key-id) KEY_ID="${2:?}"; shift 2 ;;
    --apns-team-id) TEAM_ID="${2:?}"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    *) echo "push_keys.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done
case "$ENV_NAME" in dev|alpha) ;; *) echo "push_keys.sh: --env dev|alpha" >&2; exit 2 ;; esac

BRAIN_DIR="$RJ_ROOT/$ENV_NAME/brain"
KEYS_DIR="$RJ_ROOT/$ENV_NAME/keys"
DOTENV="$BRAIN_DIR/.env"
APP="rift-brain-$ENV_NAME"
CHANGED=0

say() { echo "[push_keys $ENV_NAME] $*"; }
plan() { say "PLAN: $*"; }
die() { echo "[push_keys $ENV_NAME] FAIL: $*" >&2; exit 1; }
sha() { openssl dgst -sha256 < "$1" | sed 's/^.*= *//'; }
# shellcheck disable=SC2012 # the names are ours, and stat's flags differ where the test runs this
mode() { ls -ld "$1" | cut -c1-10; }
dotenv_get() { sed -n "s/^$1=//p" "$DOTENV" | tail -n 1; }
if [ "$APPLY" = 1 ]; then
  say "APPLY"
  # What is still staged when this ends, however it ends, goes.
  trap 'rm -f "$KEYS_DIR/.fcm.json.new" "$KEYS_DIR/.apns.p8.new"' EXIT
else
  say "PLAN only: nothing on this box changes"
fi

[ -f "$DOTENV" ] || die "no $DOTENV: stand the environment up first (infra/provision_box.sh)"
[ -O "$DOTENV" ] || die "$DOTENV is not $(id -un)'s: run this as the user the brain runs as"
[ "$(dotenv_get ENV)" = "$ENV_NAME" ] || die "$DOTENV does not say ENV=$ENV_NAME"
if [ -e "$KEYS_DIR" ]; then
  [ -d "$KEYS_DIR" ] && [ -O "$KEYS_DIR" ] || die "$KEYS_DIR is not a directory of $(id -un)'s"
  [ "$(mode "$KEYS_DIR")" = drwx------ ] || die "$KEYS_DIR is $(mode "$KEYS_DIR"), not drwx------: others may read it. Make it 700, then run this again"
fi

# One key: <what> <file name> <sha256>.
install_key() {
  local file="$KEYS_DIR/$2" staged="$KEYS_DIR/.$2.new"
  if [ -f "$file" ] && [ "$(sha "$file")" = "$3" ] && [ "$(mode "$file")" = -rw------- ]; then
    say "$1: $file is this key already"
    return
  fi
  if [ "$APPLY" = 0 ]; then
    if [ -f "$file" ]; then plan "$1: replace $file (another key, or not 600)"; else plan "$1: write $file (600)"; fi
    CHANGED=1
    return
  fi
  [ -f "$staged" ] || die "$1: nothing was staged at $staged"
  [ "$(sha "$staged")" = "$3" ] || die "$1: what arrived is not what was sent; run it again"
  mv -f "$staged" "$file"
  CHANGED=1
  say "$1: wrote $file (600)"
}

# .env lines: <name> <value> ...
set_dotenv() {
  local names=() lines=() drop=() n tmp
  while [ $# -gt 0 ]; do
    if [ "$(dotenv_get "$1")" != "$2" ] || [ "$(grep -c "^$1=" "$DOTENV")" != 1 ]; then
      names+=("$1"); lines+=("$1=$2"); drop+=(-e "^$1=")
    fi
    shift 2
  done
  [ "${#names[@]}" -gt 0 ] || { say "$DOTENV names it already"; return; }
  CHANGED=1
  if [ "$APPLY" = 0 ]; then plan "set ${names[*]} in $DOTENV"; return; fi
  tmp="$(mktemp "$BRAIN_DIR/.env.XXXXXX")"
  { grep -v "${drop[@]}" "$DOTENV" || true; for n in "${lines[@]}"; do printf '%s\n' "$n"; done; } > "$tmp"
  mv -f "$tmp" "$DOTENV"
  say "set ${names[*]} in $DOTENV (600)"
}

if [ -n "$FCM_SHA" ]; then
  install_key "Android (FCM)" fcm.json "$FCM_SHA"
  set_dotenv FCM_KEY_FILE "$KEYS_DIR/fcm.json"
fi
if [ -n "$APNS_SHA" ]; then
  install_key "iOS (APNs)" apns.p8 "$APNS_SHA"
  set_dotenv APNS_KEY_FILE "$KEYS_DIR/apns.p8" APNS_KEY_ID "$KEY_ID" APNS_TEAM_ID "$TEAM_ID"
fi

if [ ! -f "$BRAIN_DIR/src/push/index.js" ]; then
  say "NOTE: the code $APP runs has no push yet; it reads the keys from the first deploy that has"
elif [ "$CHANGED" = 0 ]; then
  say "nothing to change: $APP is not restarted"
elif [ "$APPLY" = 0 ]; then
  plan "restart $APP alone: what it keeps in memory (in-app invites, parties) is dropped"
else
  pm2 restart "$APP" --update-env >/dev/null
  port="$(dotenv_get PUBLIC_PORT)"
  ok=0
  for _ in $(seq 1 20); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$port/"; then ok=1; break; fi
    sleep 1
  done
  [ "$ok" = 1 ] || die "$APP does not answer on 127.0.0.1:$port after its restart: pm2 logs $APP"
  say "restarted $APP; its last [push] lines:"
  pm2 logs "$APP" --lines 100 --nostream 2>/dev/null | grep '\[push\]' | tail -n 3 || say "WARNING: it has logged none; see pm2 logs $APP"
fi
if [ "$APPLY" = 1 ]; then say "done (applied)"; else say "done (plan only)"; fi

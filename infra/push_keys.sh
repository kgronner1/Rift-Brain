#!/usr/bin/env bash
# Puts an environment's push keys on the box, from the Mac (RJ 497; Wobble Planet specs/push.md, 2.6), and names them in
# that brain's .env. The box's half is infra/box/push_keys.sh; see it for every step.
#
#   bash infra/push_keys.sh --env dev --fcm <service-account.json>            PLAN: read-only on the box
#   bash infra/push_keys.sh --env dev --fcm <service-account.json> --apply    do it, and restart that brain alone
#   bash infra/push_keys.sh --env dev --fcm <service-account.json> --print    print the commands; no SSH
#
#   --fcm <file>             Android: the Firebase service account's JSON key
#   --apns <file>            iOS: Apple's .p8, with --apns-key-id <10 characters> and --apns-team-id <10 characters>
#
# Either provider alone, or both; one not named is left as it is on the box. A re-run with the same keys changes nothing,
# or finishes a run that was cut off: the restart it did not get to, and any copy of a key it left on the box.
# Each file is checked here first, as the brain will read it (src/push/keys.js), and goes over SSH's stdin: no copy is
# left on this Mac, no key is ever an argument, and nothing of one is printed.
# Reads ~/.config/rift-jumpers/deploy.env: RJ_DEPLOY_PEM, RJ_DEPLOY_HOST (user@host). Undo: infra/README.md, "Push keys".
set -euo pipefail

INFRA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$INFRA_DIR/.." && pwd)"
DEPLOY_ENV="${RJ_DEPLOY_ENV_FILE:-$HOME/.config/rift-jumpers/deploy.env}"

ENV_NAME=""
FCM=""
APNS=""
APNS_KEY_ID=""
APNS_TEAM_ID=""
MODE=plan
while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENV_NAME="${2:?}"; shift 2 ;;
    --fcm) FCM="${2:?}"; shift 2 ;;
    --apns) APNS="${2:?}"; shift 2 ;;
    --apns-key-id) APNS_KEY_ID="${2:?}"; shift 2 ;;
    --apns-team-id) APNS_TEAM_ID="${2:?}"; shift 2 ;;
    --apply) MODE=apply; shift ;;
    --print) MODE=print; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d'; exit 0 ;;
    *) echo "push_keys.sh: unknown argument $1 (--help)" >&2; exit 2 ;;
  esac
done
usage() { echo "push_keys.sh: $*" >&2; exit 2; }
die() { echo "push_keys.sh: $*" >&2; exit 1; }

case "$ENV_NAME" in dev|alpha) ;; *) usage "--env dev|alpha" ;; esac
[ -n "$FCM$APNS" ] || usage "--fcm <file>, --apns <file> or both"
if [ -n "$APNS$APNS_KEY_ID$APNS_TEAM_ID" ]; then
  [ -n "$APNS" ] && [ -n "$APNS_KEY_ID" ] && [ -n "$APNS_TEAM_ID" ] || usage "--apns, --apns-key-id and --apns-team-id go together"
  for id in "$APNS_KEY_ID" "$APNS_TEAM_ID"; do
    [[ "$id" =~ ^[A-Z0-9]{10}$ ]] || usage "--apns-key-id and --apns-team-id are 10 capital letters and digits each"
  done
fi

# The brain's own readers, whose messages quote nothing of the file.
check() {
  # shellcheck disable=SC2016 # JavaScript, not the shell's
  node -e '
    const keys = require(process.argv[1]);
    const [, , what, file] = process.argv;
    try {
      const k = what === "fcm" ? keys.loadFcmKey(file) : keys.loadApnsKey(file);
      if (what === "fcm" && !k.tokenUri.startsWith("https://")) throw new Error("has a token_uri that is not https");
    } catch (e) {
      console.error(`push_keys.sh: the --${what} file ${e.message}`);
      process.exit(1);
    }' "$REPO_DIR/src/push/keys.js" "$1" "$2" || exit 1
}
sha() { openssl dgst -sha256 < "$1" | sed 's/^.*= *//'; }

ARGS="--env $ENV_NAME"
if [ -n "$FCM" ]; then check fcm "$FCM"; ARGS="$ARGS --fcm-sha $(sha "$FCM")"; fi
if [ -n "$APNS" ]; then
  check apns "$APNS"
  ARGS="$ARGS --apns-sha $(sha "$APNS") --apns-key-id $APNS_KEY_ID --apns-team-id $APNS_TEAM_ID"
fi

[ -f "$DEPLOY_ENV" ] || die "no $DEPLOY_ENV (RJ_DEPLOY_PEM, RJ_DEPLOY_HOST)"
# shellcheck source=/dev/null
. "$DEPLOY_ENV"
[ -n "${RJ_DEPLOY_PEM:-}" ] && [ -n "${RJ_DEPLOY_HOST:-}" ] || die "$DEPLOY_ENV must set RJ_DEPLOY_PEM and RJ_DEPLOY_HOST"
[ -f "$RJ_DEPLOY_PEM" ] || die "no PEM at $RJ_DEPLOY_PEM"
SSH=(ssh -i "$RJ_DEPLOY_PEM" -o ConnectTimeout=15)

# Expanded by the box's shell. A file is staged beside its place, for the box's half to check and move.
# shellcheck disable=SC2016
KEYS_DIR='"${RJ_ROOT:-/opt/rj}"/'"$ENV_NAME/keys"
stage() { printf 'umask 077 && mkdir -p %s && cat > %s/.%s.new' "$KEYS_DIR" "$KEYS_DIR" "$1"; }

if [ "$MODE" = print ]; then
  echo "Would run, and stop at the first that fails:"
  printf '  %s%q %q < %q\n' "$(printf '%q ' "${SSH[@]}")" "$RJ_DEPLOY_HOST" "bash -s -- $ARGS" "$INFRA_DIR/box/push_keys.sh"
  [ -z "$FCM" ] || printf '  %s%q %q < %q\n' "$(printf '%q ' "${SSH[@]}")" "$RJ_DEPLOY_HOST" "$(stage fcm.json)" "$FCM"
  [ -z "$APNS" ] || printf '  %s%q %q < %q\n' "$(printf '%q ' "${SSH[@]}")" "$RJ_DEPLOY_HOST" "$(stage apns.p8)" "$APNS"
  printf '  %s%q %q < %q\n' "$(printf '%q ' "${SSH[@]}")" "$RJ_DEPLOY_HOST" "bash -s -- $ARGS --apply" "$INFRA_DIR/box/push_keys.sh"
  exit 0
fi

echo "[push_keys] $ENV_NAME on $RJ_DEPLOY_HOST ($MODE)"
"${SSH[@]}" "$RJ_DEPLOY_HOST" "bash -s -- $ARGS" < "$INFRA_DIR/box/push_keys.sh"
[ "$MODE" = apply ] || exit 0
trap '[ $? = 0 ] || echo "push_keys.sh: NOT finished: run the same command again. A copy of a key may be left on the box until then" >&2' EXIT
[ -z "$FCM" ] || "${SSH[@]}" "$RJ_DEPLOY_HOST" "$(stage fcm.json)" < "$FCM"
[ -z "$APNS" ] || "${SSH[@]}" "$RJ_DEPLOY_HOST" "$(stage apns.p8)" < "$APNS"
"${SSH[@]}" "$RJ_DEPLOY_HOST" "bash -s -- $ARGS --apply" < "$INFRA_DIR/box/push_keys.sh"

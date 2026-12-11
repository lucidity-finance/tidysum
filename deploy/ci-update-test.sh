#!/usr/bin/env bash
# CI: updates the Tidysum that install.sh just installed and started, the two ways an install is
# updated (decision 0037), under this computer's own service manager (systemd on Linux, launchd on
# a Mac), and fails if either update doesn't finish with the new version answering:
#
#   1. by hand (`tidysum upgrade`), to a version with one more migration file, so it saves a copy of
#      the database first;
#   2. by itself: `serve` is told a release is out (TIDYSUM_UPDATE_LATEST), gets it ready and
#      switches to it, and the switch has to outlive the service manager stopping `serve`.
#
# Usage, from the checkout install.sh was run from: deploy/ci-update-test.sh systemd|launchd
set -euo pipefail

want="${1:?usage: deploy/ci-update-test.sh systemd|launchd}"
home="${TIDYSUM_HOME:-$HOME/.tidysum}"
checkout="$(pwd)"
work="${RUNNER_TEMP:-$(mktemp -d)}/tidysum-update-test"
installer="file://$checkout/install.sh"

say() { printf '==> %s\n' "$*"; }
fail() {
  printf '::error::%s\n' "$*"
  tail -n 40 "$home/logs/update.log" 2>/dev/null || true
  exit 1
}
answers() {
  port="$(sed -n 's/^PORT=//p' "$home/.env" | tail -n 1 | tr -d "'\"")"
  curl -fsS --noproxy '*' --max-time 10 "http://127.0.0.1:${port:-8080}/healthz" >/dev/null
}
status_field() { sed -n "s/^$1=//p" "$home/update/status" 2>/dev/null || true; }

# Read status whole: `tidysum status | grep -q` stops reading at the first match.
status="$(tidysum status)" || fail "tidysum status failed: $status"
manager="process"
grep -q "launchd agent" <<<"$status" && manager="launchd"
grep -q "systemd user service" <<<"$status" && manager="systemd"
if [ "$manager" != "$want" ]; then
  printf '::warning::Tidysum runs as a plain background process here, not under %s; testing that instead.\n' "$want"
fi
say "Tidysum runs under: $manager"

# Copies of this checkout to update to: v2 brings a migration file, v3 doesn't.
rm -rf "$work" && mkdir -p "$work/v2"
tar -cf - --exclude=./node_modules --exclude=./.git . | tar -xf - -C "$work/v2"
: >"$work/v2/drizzle/9999_ci_update_test.sql"
cp -R "$work/v2" "$work/v3"

say "1. An update by hand, with a copy of the database first"
TIDYSUM_SOURCE="$work/v2" TIDYSUM_INSTALL_URL="$installer" tidysum upgrade || fail "tidysum upgrade failed"
[ "$(status_field result)" = ok ] || fail "the update by hand didn't finish: $(cat "$home/update/status")"
ls "$home"/backups/*/PG_VERSION >/dev/null 2>&1 || fail "no copy of the database in $home/backups"
answers || fail "Tidysum doesn't answer after the update by hand"
before="$(status_field commit)"

say "2. An update by itself, which outlives $manager stopping Tidysum"
# Only a release (a commit) updates itself; this one pretends to be one.
printf '%s\n' 0000000000000000000000000000000000000001 >"$home/app/current/.commit"
vars=(
  "TIDYSUM_UPDATE_LATEST=0000000000000000000000000000000000000002"
  "TIDYSUM_UPDATE_FIRST_CHECK_SECONDS=2"
  "TIDYSUM_SOURCE=$work/v3"
  "TIDYSUM_INSTALL_URL=$installer"
)
# serve gets them from its service manager, as it would get nothing from this shell.
case "$manager" in
systemd) systemctl --user set-environment "${vars[@]}" ;;
launchd) for v in "${vars[@]}"; do launchctl setenv "${v%%=*}" "${v#*=}"; done ;;
process) export "${vars[@]}" ;;
esac
tidysum restart
for _ in $(seq 1 90); do
  [ -n "$(status_field commit)" ] && [ "$(status_field commit)" != "$before" ] && break
  sleep 2
done
case "$manager" in
systemd) systemctl --user unset-environment "${vars[@]%%=*}" ;;
launchd) for v in "${vars[@]}"; do launchctl unsetenv "${v%%=*}"; done ;;
esac
[ "$(status_field commit)" != "$before" ] || fail "Tidysum didn't update itself within 3 minutes"
[ "$(status_field result)" = ok ] || fail "the update by itself didn't finish: $(cat "$home/update/status")"
answers || fail "Tidysum doesn't answer after updating itself"
grep -q "${manager/process/background process}" <<<"$(tidysum status)" ||
  fail "Tidysum no longer runs under $manager after updating itself"
tidysum status
say "Both updates finished, and Tidysum answers"

#!/usr/bin/env bash
# Deploys a branch to this Mac by itself whenever it moves, so a merged change goes live without
# anyone running a deploy. The branch is main unless TIDYSUM_DEPLOY_BRANCH in .env names another
# (a maintainer's Mac follows dev, where changes land before they are released to main).
# deploy/macos-setup.sh installs this as the launchd agent com.tidysum.auto-deploy, which starts it
# every minute; a run checks every 15 seconds for most of that minute. Each check:
#
#   1. fetches the branch from origin (over the clone's own remote; falls back to `gh` over HTTPS),
#   2. does nothing if that commit is already deployed,
#   3. otherwise previews the commit on a copy of the database (deploy/preview.sh, decision 0030) and
#      holds it if it brings a new problem Tidysum itself causes (two actions contradicting each
#      other, pages that disagree),
#   4. otherwise backs up the database if the update brings new migrations (drizzle/), fast-forwards
#      the clone, runs deploy/macos-setup.sh and waits for /healthz.
#
# A run with nothing to do writes nothing. What happened last is in .deploy/status (one line
# per field, readable by agents through the clone) and the full history in
# ~/Library/Logs/tidysum/auto-deploy.log. Failures post a macOS notification, once per problem,
# and another when deploys work again. A failed deploy is retried twice, then left until main
# moves again.
#
# It never deploys a clone that is on another branch, has edited tracked files, or has local commits
# the branch doesn't have: it says why and waits. A clone on main moves to the deploy branch by
# itself when that is only a fast-forward. Set TIDYSUM_AUTO_DEPLOY=off in .env and re-run
# deploy/macos-setup.sh to turn it off.
#
# Everything is in functions and the last line exits, so a pull that rewrites this file can't
# change the run that pulled it.
set -uo pipefail

REPO="${TIDYSUM_REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
STATE="$REPO/.deploy"
SETUP="${TIDYSUM_SETUP:-$REPO/deploy/macos-setup.sh}"
NOTIFY="${TIDYSUM_NOTIFY:-osascript}"
READY_CHECK="${TIDYSUM_READY_CHECK:-docker info}"
HEALTH_TRIES="${TIDYSUM_HEALTH_TRIES:-45}"
MAX_ATTEMPTS=3
# A run keeps checking for this many seconds, every POLL_EVERY seconds, so a change goes live
# within about 15 seconds while launchd starts a run only once a minute.
POLL_FOR="${TIDYSUM_POLL_FOR:-40}"
POLL_EVERY="${TIDYSUM_POLL_EVERY:-15}"
# Fetch failures are usually just the Mac being offline or asleep; only say so after this many
# in a row (about a quarter of an hour).
FETCH_FAILURES_BEFORE_NOTICE=60
# A download from GitHub gets this many seconds. One cut off when the Mac slept can otherwise wait
# forever, and launchd starts no other run while it does, so nothing would deploy again.
FETCH_SECONDS="${TIDYSUM_FETCH_SECONDS:-120}"
# Copies of the database from before each update that brought migrations; the newest are kept.
BACKUPS="${TIDYSUM_BACKUP_DIR:-$HOME/Library/Application Support/tidysum/db-backups}"
KEEP_BACKUPS=10
# Previews a commit before it is deployed (decision 0030): exit 3 (new problems) or 4 (the commit
# fails on the copy) holds it. "off" skips it; a preview that can't run, or runs past
# PREVIEW_SECONDS, is logged and doesn't stop the deploy.
PREVIEW="${TIDYSUM_PREVIEW:-$REPO/deploy/preview.sh}"
PREVIEW_SECONDS="${TIDYSUM_PREVIEW_SECONDS:-900}"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { echo "$(now) $*"; }
read_state() { cat "$STATE/$1" 2>/dev/null || true; }
write_state() { printf '%s\n' "$2" >"$STATE/$1"; }

# Shows a macOS notification. The same problem is announced once, not every minute.
notify() {
  local key="$1" message="$2"
  [[ "$(read_state notified)" == "$key" ]] && return 0
  write_state notified "$key"
  log "notify: $message"
  if [[ "$NOTIFY" == osascript ]]; then
    # Through Tidysum.app when it can (decision 0038), so it shows Tidysum's icon; exit 3 means
    # the owner turned Tidysum's notifications off. Else osascript (Script Editor's icon).
    local app status
    for app in /Applications/Tidysum.app "$HOME/Applications/Tidysum.app"; do
      grep -qs '<key>TidysumNotify</key>' "$app/Contents/Info.plist" || continue
      status=0
      "$app/Contents/MacOS/Tidysum" --notify "Tidysum" "$message" >/dev/null 2>&1 || status=$?
      [[ $status == 0 || $status == 3 ]] && return 0
      break
    done
    command -v osascript >/dev/null || return 0
    local escaped="${message//\\/\\\\}"
    escaped="${escaped//\"/\\\"}"
    osascript -e "display notification \"$escaped\" with title \"Tidysum\"" >/dev/null 2>&1 || true
  else
    "$NOTIFY" "$message" || true
  fi
}

# Clears the announced problem; if there was one, says that deploys work again.
all_clear() {
  local was
  was="$(read_state notified)"
  [[ -z "$was" ]] && return 0
  rm -f "$STATE/notified"
  [[ "$was" == ok ]] && return 0
  notify ok "Deploys are working again: $1"
}

# Records the outcome in .deploy/status. A repeat of the same outcome (a skip seen every
# minute) isn't logged again.
status() {
  local result="$1" commit="$2" message="$3"
  [[ "$(sed -n '1,2p;4p' "$STATE/status" 2>/dev/null)" == "$(printf 'result=%s\ncommit=%s\nmessage=%s' "$result" "$commit" "$message")" ]] && return 0
  {
    echo "result=$result"
    echo "commit=$commit"
    echo "at=$(now)"
    echo "message=$message"
  } >"$STATE/status"
  log "$result $commit: $message"
}

# The branch to deploy: TIDYSUM_DEPLOY_BRANCH from the environment or .env, main by default.
deploy_branch() {
  local branch="${TIDYSUM_DEPLOY_BRANCH:-}"
  [[ -n "$branch" ]] || branch="$(sed -n 's/^TIDYSUM_DEPLOY_BRANCH=//p' "$REPO/.env" 2>/dev/null | tail -1 | tr -d "\"' ")"
  echo "${branch:-main}"
}

fetch_branch() {
  local branch="$1"
  # core.sshCommand, when the clone sets one, picks the key; otherwise this adds batch options.
  if [[ -z "$(git config core.sshCommand)" ]]; then
    export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=20}"
  fi
  export GIT_TERMINAL_PROMPT=0
  if with_timeout "$FETCH_SECONDS" git fetch --quiet origin "+refs/heads/$branch:refs/remotes/origin/$branch" 2>"$STATE/fetch.err"; then return 0; fi
  # launchd jobs don't always see the SSH agent that a terminal does; gh's token works anywhere.
  local url https
  url="$(git remote get-url origin)"
  https="$(sed -E 's#^(ssh://)?git@github\.com[:/]#https://github.com/#' <<<"$url")"
  if [[ "$https" == https://github.com/* ]] && command -v gh >/dev/null &&
    with_timeout "$FETCH_SECONDS" git -c credential.helper= -c 'credential.helper=!gh auth git-credential' \
      fetch --quiet "$https" "+refs/heads/$branch:refs/remotes/origin/$branch" 2>>"$STATE/fetch.err"; then
    return 0
  fi
  return 1
}

healthy() {
  local port
  port="$(sed -n 's/^PORT=//p' "$REPO/.env" 2>/dev/null | tail -1)"
  local url="${TIDYSUM_HEALTH_URL:-http://127.0.0.1:${port:-8080}/healthz}"
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    curl -fsS --max-time 3 "$url" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

run_setup() { TIDYSUM_AUTO_DEPLOY_RUN=1 bash "$SETUP" >>"$STATE/last-deploy.log" 2>&1; }

# Dumps the database (pg_dump custom format) to the file given. Uses the Postgres container from
# docker-compose.yml, whose pg_dump matches the server, and a pg_dump on PATH otherwise.
dump_database() {
  local out="$1" url
  url="$(sed -n 's/^DATABASE_URL=//p' "$REPO/.env" 2>/dev/null | tail -1 | tr -d "\"' ")"
  [[ -n "$url" ]] || { echo "DATABASE_URL is not set in .env"; return 1; }
  if [[ "$url" =~ @(localhost|127\.0\.0\.1)(:5432)?/ ]] &&
    docker compose exec -T postgres pg_dump --format=custom --dbname="$url" >"$out" 2>>"$STATE/last-deploy.log"; then
    return 0
  fi
  command -v pg_dump >/dev/null && pg_dump --format=custom --dbname="$url" >"$out" 2>>"$STATE/last-deploy.log"
}

# Migrations change the database for good, and putting the old code back after a failed deploy
# doesn't undo them, so keep a copy from before any update that brings new ones.
backup_before_migrations() {
  local from="$1" to="$2" file
  [[ -n "$(git diff --name-only "$from" "$to" -- drizzle/)" ]] || return 0
  mkdir -p "$BACKUPS"
  file="$BACKUPS/$(date -u +%Y%m%d-%H%M%S)-before-$(git rev-parse --short "$to").dump"
  if [[ -n "${TIDYSUM_BACKUP:-}" ]]; then
    "$TIDYSUM_BACKUP" "$file" || { rm -f "$file"; return 1; }
  else
    dump_database "$file" && [[ -s "$file" ]] || { rm -f "$file"; return 1; }
  fi
  echo "backed up the database to $file" >>"$STATE/last-deploy.log"
  # shellcheck disable=SC2012 # names are our own timestamps
  ls -1t "$BACKUPS"/*.dump 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while read -r old; do rm -f "$old"; done
  return 0
}

# Runs a command for at most $1 seconds: then it and everything it started are stopped (exit 124).
# macOS has no timeout(1); perl is always there.
with_timeout() {
  local secs="$1"
  shift
  perl -e '
    my $secs = shift;
    my $pid = fork;
    die "fork: $!" unless defined $pid;
    if ($pid == 0) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{ALRM} = sub {
      kill "TERM", -$pid;
      for (1 .. 30) { last if waitpid($pid, 1) > 0; sleep 1 }
      kill "KILL", -$pid;
      exit 124;
    };
    alarm $secs;
    waitpid $pid, 0;
    exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
  ' "$secs" "$@"
}

# Runs the commit's own preview on a copy of the database. Returns 3 when the commit brings a new
# problem Tidysum's code causes or fails on the copy itself (preview.sh exits 3 or 4); 0
# otherwise, also when the preview couldn't run or took too long (noted in the log). What it
# changes is kept in .deploy/preview/<commit>.txt for whoever reviews it.
preview() {
  local target="$1" script code
  [[ "$PREVIEW" == off ]] && return 0
  # A retry of a deploy that failed after its preview passed doesn't preview it again.
  [[ "$(read_state previewed-commit)" == "$target" ]] && return 0
  mkdir -p "$STATE/preview"
  # The commit's own preview script, so a fix to it applies to the commit that brings it.
  script="$PREVIEW"
  if [[ "$PREVIEW" == "$REPO/deploy/preview.sh" ]]; then
    git show "$target:deploy/preview.sh" >"$STATE/preview/preview.sh" 2>/dev/null || return 0
    script="$STATE/preview/preview.sh"
  fi
  [[ -f "$script" ]] || return 0
  TIDYSUM_REPO="$REPO" with_timeout "$PREVIEW_SECONDS" bash "$script" "$target" \
    --out "$STATE/preview/$target.txt" >"$STATE/preview/last.log" 2>&1
  code=$?
  # Keep the newest previews only.
  # shellcheck disable=SC2012 # names are our own commit ids
  ls -1t "$STATE/preview"/*.txt 2>/dev/null | tail -n +21 | while read -r old; do rm -f "$old"; done
  if ((code == 3 || code == 4)); then return 3; fi
  if ((code == 124)); then
    log "preview of $target took over $PREVIEW_SECONDS seconds and was stopped, deploying without it"
  elif ((code != 0)); then
    log "preview of $target couldn't run (exit $code), deploying without it: $(tail -3 "$STATE/preview/last.log" | tr '\n' ' ')"
  fi
  write_state previewed-commit "$target"
  return 0
}

deploy() {
  local target="$1" subject="$2" previous="$3" problem=""
  log "deploying $target ($subject)"
  : >"$STATE/last-deploy.log"
  if ! backup_before_migrations "$previous" "$target"; then
    status failed "$target" "could not back up the database before new migrations; nothing changed (see .deploy/last-deploy.log)"
    return 1
  fi
  if ! git merge --ff-only --quiet "$target"; then
    status failed "$target" "could not fast-forward the clone to $target"
    return 1
  fi
  if ! run_setup; then
    problem="deploy/macos-setup.sh failed"
  elif ! healthy; then
    problem="the server did not answer /healthz after the deploy"
  fi
  if [[ -z "$problem" ]]; then
    cat "$STATE/last-deploy.log"
    write_state deployed "$target"
    status ok "$target" "deployed: $subject"
    return 0
  fi
  # Put the version that was running back, so a bad merge doesn't leave Tidysum down.
  log "$problem; rolling back to $previous"
  echo "--- rolling back to $previous" >>"$STATE/last-deploy.log"
  if git reset --quiet --hard "$previous" && run_setup && healthy; then
    write_state deployed "$previous"
    status failed "$target" "$problem; rolled back to $(git log -1 --format=%h "$previous") (see .deploy/last-deploy.log)"
  else
    status failed "$target" "$problem, and the rollback to $previous failed too (see .deploy/last-deploy.log)"
  fi
  cat "$STATE/last-deploy.log"
  return 1
}

# One check. Returns 2 after it tried a deploy (so the run ends and the next one starts from the
# script as deployed), 0 otherwise.
check_once() {
  local want
  want="$(deploy_branch)"
  if ! fetch_branch "$want"; then
    local failures
    failures=$(($(read_state fetch-failures) + 1))
    write_state fetch-failures "$failures"
    if ((failures == FETCH_FAILURES_BEFORE_NOTICE)); then
      log "fetch failing for $failures checks: $(tr '\n' ' ' <"$STATE/fetch.err")"
      status fetch_failed "" "can't fetch $want from GitHub: $(head -1 "$STATE/fetch.err")"
      notify fetch "Auto-deploy can't reach GitHub to check for updates. Details: ~/Library/Logs/tidysum/auto-deploy.log"
    fi
    return 0
  fi
  rm -f "$STATE/fetch-failures"

  local target head deployed subject
  target="$(git rev-parse "origin/$want")"
  head="$(git rev-parse HEAD)"
  deployed="$(read_state deployed)"
  [[ "$target" == "$deployed" ]] && return 0
  subject="$(git log -1 --format=%s "$target")"

  local branch
  branch="$(git symbolic-ref --quiet --short HEAD || echo detached)"
  # A clone on main (or on the branch it followed before) moves to the deploy branch by itself when
  # that is only a fast-forward: the local branch is created where the clone is, then deployed as usual.
  if [[ "$branch" != "$want" && ("$branch" == main || "$branch" == "$(read_state branch)") ]] &&
    git merge-base --is-ancestor "$head" "$target" &&
    { ! git rev-parse --verify --quiet "refs/heads/$want" >/dev/null ||
      git merge-base --is-ancestor "refs/heads/$want" "$target"; }; then
    git checkout --quiet -B "$want" HEAD && git branch --quiet --set-upstream-to="origin/$want" "$want" &&
      log "switched the clone from $branch to $want" && branch="$want"
  fi
  if [[ "$branch" != "$want" ]]; then
    status skipped "$target" "the clone is on $branch, not $want"
    notify "branch:$branch" "Not deploying: your Tidysum folder is on branch $branch, not $want."
    return 0
  fi
  write_state branch "$want"
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    status skipped "$target" "tracked files are edited in the clone"
    notify "dirty:$target" "Not deploying $subject: files in your Tidysum folder have local edits."
    return 0
  fi
  if ! git merge-base --is-ancestor "$head" "$target"; then
    status skipped "$target" "the clone has commits $want doesn't have"
    notify "diverged:$head" "Not deploying: your Tidysum folder has local commits that aren't on $want."
    return 0
  fi

  # Postgres runs in Docker Desktop; deploying before it's up (just after login) only fails.
  if ! $READY_CHECK >/dev/null 2>&1; then
    local waits
    waits=$(($(read_state docker-waits) + 1))
    write_state docker-waits "$waits"
    status skipped "$target" "waiting for Docker Desktop to start"
    ((waits >= 20)) && notify docker "Not deploying $subject yet: Docker Desktop isn't running."
    return 0
  fi
  rm -f "$STATE/docker-waits"

  # Retry a failing commit a couple of times (Docker may still be starting after login), then
  # leave it until the branch moves.
  local attempts=0
  [[ "$(read_state failed-commit)" == "$target" ]] && attempts="$(read_state failed-attempts)"
  if ((attempts >= MAX_ATTEMPTS)); then return 0; fi

  # A commit the preview held stays held until the branch moves on (decision 0030).
  [[ "$(read_state held-commit)" == "$target" ]] && return 0
  if ! preview "$target"; then
    write_state held-commit "$target"
    status held "$target" "not deployed: on a copy of your data it brings new problems or fails (see .deploy/preview/$target.txt)"
    notify "held:$target" "Not deploying $subject: on a copy of your data it shows actions or pages that contradict each other, or fails. Details: .deploy/preview/$target.txt"
    return 0
  fi

  if deploy "$target" "$subject" "$head"; then
    rm -f "$STATE/failed-commit" "$STATE/failed-attempts"
    all_clear "$subject"
  else
    write_state failed-commit "$target"
    write_state failed-attempts $((attempts + 1))
    if ((attempts + 1 >= MAX_ATTEMPTS)); then
      local note=""
      [[ -n "$(git diff --name-only "$head" "$target" -- drizzle/)" ]] && note=" A copy of the database from before is in $BACKUPS."
      notify "failed:$target" "Deploy failed: $subject. Tidysum went back to the previous version.$note Details: .deploy/last-deploy.log"
    fi
  fi
  return 2
}

main() {
  export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.docker/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
  cd "$REPO" || exit 1
  mkdir -p "$STATE"

  # One deploy at a time; a lock older than half an hour is from a run that died.
  if ! mkdir "$STATE/lock" 2>/dev/null; then
    if [[ -n "$(find "$STATE/lock" -maxdepth 0 -mmin +30 2>/dev/null)" ]]; then
      rm -rf "$STATE/lock"
      mkdir "$STATE/lock" 2>/dev/null || return 0
    else
      return 0
    fi
  fi
  trap 'rm -rf "$STATE/lock"' EXIT

  local until=$((SECONDS + POLL_FOR))
  while true; do
    check_once || return 0
    ((SECONDS + POLL_EVERY <= until)) || return 0
    sleep "$POLL_EVERY"
  done
}

main "$@"; exit $?

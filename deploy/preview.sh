#!/usr/bin/env bash
# Shows what a version of Tidysum would change for the owner before it runs on their data
# (decision 0030). On a copy of the database it first runs the pass serve runs after every sync
# with the version the owner runs now, so the starting point is today's data, then that version's
# migrations and pass, and prints what changed: findings, actions, screen checks and the Cash
# page, and the whole action list after it.
#
#   deploy/preview.sh <commit>            preview a commit the clone has fetched
#   deploy/preview.sh --patch <file>      preview HEAD with a git format-patch file applied
#   options: --json (the difference as JSON), --out <file> (also write it there)
#
# Exit status: 0 when nothing new is wrong; 3 when the version brings a new problem Tidysum's own
# code causes (two actions contradicting each other, a page that disagrees with another); 4 when
# the version itself fails on the copy (its migrations or its pass crash); anything else when the
# preview couldn't run (Docker down, no copy). auto-deploy.sh runs it before each deploy and holds
# a version that exits 3 or 4. The real database is only read (pg_dump); the copy, named for this
# run, is dropped at the end, also when the run is stopped. The pass runs with no bank, agent or
# notification settings, so it can't reach anything outside the copy.
set -uo pipefail

REPO="${TIDYSUM_REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
# One copy per run, so two previews at once never drop each other's.
COPY_DB="${TIDYSUM_PREVIEW_DB:-tidysum_preview_$$}"

usage() {
  echo "usage: deploy/preview.sh <commit> | --patch <file> [--json] [--out <file>]" >&2
  exit 64
}

ref="" patch="" json="" out=""
while (($#)); do
  case "$1" in
    --patch) patch="${2:-}"; shift 2 || usage ;;
    --json) json="--json"; shift ;;
    --out) out="${2:-}"; shift 2 || usage ;;
    -*) usage ;;
    *) ref="$1"; shift ;;
  esac
done
[[ -n "$ref" || -n "$patch" ]] || usage
[[ -z "$patch" || -f "$patch" ]] || { echo "no such patch: $patch" >&2; exit 66; }
cd "$REPO" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.docker/bin:$HOME/.local/bin:$HOME/.tidysum/node/bin:$HOME/.tidysum/pg/bin:$PATH"

url="$(sed -n 's/^DATABASE_URL=//p' .env 2>/dev/null | tail -1 | tr -d "\"' ")"
url="${DATABASE_URL:-$url}"
[[ -n "$url" ]] || { echo "DATABASE_URL is not set" >&2; exit 1; }
# The copy sits next to the real database on the same server, under another name.
db="$(sed -E 's#^[a-z]+://[^/]*/([^?]*).*#\1#' <<<"$url")"
[[ -n "$db" && "$db" != "$url" ]] || { echo "can't read the database name from DATABASE_URL" >&2; exit 1; }
[[ "$db" != "$COPY_DB" && "$db" != tidysum_preview* ]] || { echo "DATABASE_URL already names a copy" >&2; exit 1; }
copy_url="$(sed -E "s#^([a-z]+://[^/]*/)[^?]*#\1$COPY_DB#" <<<"$url")"
user="$(sed -E 's#^[a-z]+://([^:@/]*).*#\1#' <<<"$url")"

# The Postgres container from docker-compose.yml when the database is the local one, whose tools
# match the server; Postgres tools on PATH otherwise (a ~/.tidysum install has its own).
in_docker=""
if [[ "$url" =~ @(localhost|127\.0\.0\.1)(:5432)?/ ]] && command -v docker >/dev/null &&
  docker compose ps --status running postgres 2>/dev/null | grep -q postgres; then
  in_docker=1
fi
pg() {
  local tool="$1"
  shift
  if [[ -n "$in_docker" ]]; then
    docker compose exec -T postgres "$tool" "$@"
  else
    "$tool" "$@"
  fi
}
# A database on the same server: over the container's own socket, or like DATABASE_URL.
local_url() {
  if [[ -n "$in_docker" ]]; then
    echo "postgresql:///$1?user=$user"
  else
    sed -E "s#^([a-z]+://[^/]*/)[^?]*#\1$1#" <<<"$url"
  fi
}

work="$(mktemp -d "${TMPDIR:-/tmp}/tidysum-preview.XXXXXX")"
cleanup() {
  # From the clone: docker compose finds its project (and the Postgres container) there.
  cd "$REPO" || return
  pg dropdb --if-exists --force --maintenance-db="$(local_url postgres)" "$COPY_DB" >/dev/null 2>&1 || true
  git worktree remove --force "$work/tree" >/dev/null 2>&1 || rm -rf "$work/tree"
  rm -rf "$work"
}
trap cleanup EXIT
# Stopped (a timeout, Ctrl-C): still drop the copy and the worktree.
trap 'exit 143' TERM INT HUP
# Worktrees and copies of runs that were killed outright (the copy's name ends in its run's pid).
git worktree prune >/dev/null 2>&1 || true
for stale in $(pg psql --dbname="$(local_url postgres)" -Atc \
  "select datname from pg_database where datname ~ '^tidysum_preview_[0-9]+$'" 2>/dev/null); do
  kill -0 "${stale##*_}" 2>/dev/null ||
    pg dropdb --if-exists --force --maintenance-db="$(local_url postgres)" "$stale" >/dev/null 2>&1 || true
done

# 1. The version to preview, in a worktree of its own: the clone the owner runs is never touched.
if [[ -n "$patch" ]]; then
  git worktree add --quiet --detach "$work/tree" HEAD || exit 1
  git -C "$work/tree" -c user.name=preview -c user.email=preview@localhost am --quiet "$(cd "$(dirname "$patch")" && pwd)/$(basename "$patch")" ||
    { echo "the patch doesn't apply to $(git rev-parse --short HEAD)" >&2; exit 1; }
else
  git worktree add --quiet --detach "$work/tree" "$ref" || exit 1
fi
# The clone's packages when the version needs the same ones; its own install otherwise.
if git diff --quiet HEAD "$(git -C "$work/tree" rev-parse HEAD)" -- pnpm-lock.yaml package.json &&
  [[ -d node_modules ]]; then
  ln -s "$REPO/node_modules" "$work/tree/node_modules"
else
  (cd "$work/tree" && pnpm install --frozen-lockfile --prefer-offline >"$work/install.log" 2>&1) ||
    { echo "pnpm install failed (see $work/install.log)" >&2; cat "$work/install.log" >&2; exit 1; }
fi

# 2. A copy of the owner's database.
pg dropdb --if-exists --force --maintenance-db="$(local_url postgres)" "$COPY_DB" >/dev/null 2>&1 || true
pg createdb --maintenance-db="$(local_url postgres)" "$COPY_DB" 2>"$work/copy.err" ||
  { echo "couldn't create the copy database: $(cat "$work/copy.err")" >&2; exit 1; }
if [[ -n "$in_docker" ]]; then
  docker compose exec -T postgres sh -c "pg_dump --format=custom --dbname='$(local_url "$db")' | pg_restore --no-owner --dbname='$(local_url "$COPY_DB")'" 2>"$work/copy.err"
else
  pg_dump --format=custom --dbname="$url" | pg_restore --no-owner --dbname="$copy_url" 2>"$work/copy.err"
fi
# pg_restore warns about things like comments on extensions; only a copy without tables is a failure.
copied="$(pg psql --dbname="$(local_url "$COPY_DB")" -Atc "select count(*) from information_schema.tables where table_name = 'proposal'" 2>/dev/null)"
[[ "$copied" == 1 ]] || { echo "couldn't copy the database: $(head -5 "$work/copy.err")" >&2; exit 1; }

# 3. The version's migrations and pass, on the copy, with the owner's settings otherwise.
# Set but empty beats the same name in .env: no bank sync, no agent, no notifications.
quiet=(env DATABASE_URL="$copy_url" PLAID_CLIENT_ID= PLAID_SECRET= ENABLE_BANKING_APP_ID=
  ENABLE_BANKING_KEY_FILE= TIDYSUM_AGENT_COMMAND= TIDYSUM_NOTIFY= TIDYSUM_MINER_URL=
  TIDYSUM_SEC_USER_AGENT=)
# The version the owner runs now passes over the copy first, so what changes is the new
# version's doing, not data that arrived since the last pass. Its failure only weakens that.
"${quiet[@]}" node_modules/.bin/tsx --env-file-if-exists="$REPO/.env" src/cli.ts misallocations \
  >"$work/current.log" 2>&1 || echo "the current version's pass failed on the copy (see the log)" >&2
cd "$work/tree" || exit 1
tsx=("${quiet[@]}" node_modules/.bin/tsx --env-file-if-exists="$REPO/.env" src/cli.ts)
"${tsx[@]}" migrate >"$work/migrate.log" 2>&1 ||
  { echo "the version's migrations fail on a copy of your data:" >&2; tail -20 "$work/migrate.log" >&2; exit 4; }
"${tsx[@]}" preview $json >"$work/preview.out" 2>"$work/preview.err"
status=$?
cat "$work/preview.out"
[[ -n "$out" ]] && cp "$work/preview.out" "$out"
if ((status != 0 && status != 3)); then
  echo "the version's pass fails on a copy of your data:" >&2
  tail -20 "$work/preview.err" >&2
  [[ -n "$out" ]] && { echo "The pass failed on a copy of your data:"; tail -20 "$work/preview.err"; } >>"$out"
  exit 4
fi
exit "$status"

#!/bin/sh
# Installs Tidysum on macOS or Linux, in one step:
#
#   curl -fsSL https://lucidity-finance.github.io/tidysum/install.sh | sh
#
# Everything goes in one folder, ~/.tidysum: its own Node.js (checked against the checksum below),
# Tidysum at one exact commit, its own PostgreSQL 17 (prebuilt binaries, locked in pnpm-lock.yaml)
# and your data. Nothing is installed system-wide and nothing needs sudo or Docker. It adds the
# `tidysum` command to ~/.local/bin, starts Tidysum in the background (at login too) and opens
# http://127.0.0.1:8080. On a Mac it also adds Tidysum.app to Applications, to open it with a
# double-click (decision 0038). Tidysum then keeps itself on the newest release (decision 0037): its
# service runs this script again with --auto when one comes out. Run it again, or `tidysum upgrade`,
# to update by hand. Why it works this way: docs/decisions/0012-one-step-install.md.
#
# An update installs the new version next to the running one, saves a copy of your database first
# when the update changes its tables, switches and restarts, and checks the new version answers.
# If anything fails it goes back to the version you had, and to that copy of your data.
#
# Settings, all optional, as environment variables:
#   TIDYSUM_HOME            where it all goes (default ~/.tidysum)
#   TIDYSUM_REF             branch, tag or commit to install (default main)
#   TIDYSUM_BIN_DIR         where the `tidysum` command is linked (default ~/.local/bin)
#   TIDYSUM_NO_MODIFY_PATH  1: don't add that folder to your shell's PATH
#   TIDYSUM_NO_START        1: install only; `tidysum start` starts it later
#   TIDYSUM_SOURCE          a local checkout or .tar.gz to install instead of downloading one
#   TIDYSUM_NO_APP          1: on a Mac, don't add Tidysum.app to Applications
#   TIDYSUM_NO_AGENT_SETUP  1: don't ask about connecting your agents; `tidysum agent setup` does it
#                           later (an agent installing this sets it: docs/install-for-agents.md)
#
# Options (Tidysum's own updates use them): --upgrade (update and restart), --auto (an automatic
# update: skips a release that failed here before, does nothing with TIDYSUM_AUTO_UPDATE=off) and
# --prepare (only install the new version next to the running one, for a switch right after).
#
# The whole script is inside main(), so a download cut off halfway runs nothing.

set -eu

REPO="lucidity-finance/tidysum"
APP_ID="io.github.lucidity-finance.tidysum"
NODE_VERSION="24.22.3"

say() { printf '%s\n' "$*"; }
step() {
  if [ -t 1 ]; then
    printf '\033[1m==>\033[0m %s\n' "$*"
  else
    printf '%s ==> %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
  fi
}
die() {
  printf 'tidysum install: %s\n' "$*" >&2
  exit 1
}

# Node.js $NODE_VERSION from nodejs.org, by platform: the sha256 of its .tar.gz (SHASUMS256.txt).
node_sha256() {
  case "$1" in
  darwin-arm64) echo ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd ;;
  darwin-x64) echo 977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7 ;;
  linux-arm64) echo 261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8 ;;
  linux-x64) echo 061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2 ;;
  *) return 1 ;;
  esac
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

detect_platform() {
  case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "Tidysum installs on macOS and Linux. On Windows, run this inside WSL." ;;
  esac
  case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) die "no build for $(uname -m) processors" ;;
  esac
  # A Terminal running under Rosetta on an Apple silicon Mac still gets the native build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] &&
    [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  platform="$os-$arch"
}

# Shell-quotes one value for the launcher.
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

install_node() {
  node_dir="$home/node/v$NODE_VERSION"
  if [ ! -x "$node_dir/bin/node" ]; then
    step "Downloading Node.js $NODE_VERSION"
    want="$(node_sha256 "$platform")" || die "no Node.js build for $platform"
    file="$tmp/node.tar.gz"
    curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$platform.tar.gz" -o "$file" ||
      die "couldn't download Node.js"
    [ "$(sha256_of "$file")" = "$want" ] || die "Node.js download doesn't match its checksum"
    rm -rf "$node_dir.part" && mkdir -p "$node_dir.part"
    tar -xzf "$file" -C "$node_dir.part" --strip-components=1
    mv "$node_dir.part" "$node_dir"
  fi
  # The running version keeps its Node.js until the switch (update_app) or a first install.
  node="$node_dir/bin/node"
}

# Puts Tidysum's source in $tmp/src and its commit in $commit.
fetch_source() {
  src="$tmp/src"
  mkdir -p "$src"
  if [ -n "${TIDYSUM_SOURCE:-}" ]; then
    # A local copy is installed afresh every time, under a name of its own.
    step "Copying Tidysum from $TIDYSUM_SOURCE"
    commit="local-$(date +%Y%m%d%H%M%S)"
    if [ -d "$TIDYSUM_SOURCE" ]; then
      (cd "$TIDYSUM_SOURCE" && tar -cf - --exclude=./node_modules --exclude=./.git .) | tar -xf - -C "$src"
    else
      tar -xzf "$TIDYSUM_SOURCE" -C "$src" --strip-components=1
    fi
    return
  fi
  ref="${TIDYSUM_REF:-main}"
  if printf '%s' "$ref" | grep -Eq '^[0-9a-f]{40}$'; then
    commit="$ref"
  else
    commit="$(curl -fsSL -H "Accept: application/vnd.github.sha" "https://api.github.com/repos/$REPO/commits/$ref")" ||
      die "couldn't look up $ref on GitHub"
    printf '%s' "$commit" | grep -Eq '^[0-9a-f]{40}$' || die "GitHub didn't return a commit for $ref"
  fi
  if [ -f "$home/app/$commit/.commit" ]; then
    return
  fi
  step "Downloading Tidysum ${commit%"${commit#????????????}"}"
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$commit" -o "$tmp/tidysum.tar.gz" ||
    die "couldn't download Tidysum"
  tar -xzf "$tmp/tidysum.tar.gz" -C "$src" --strip-components=1
}

install_app() {
  app_dir="$home/app/$commit"
  [ -f "$app_dir/.commit" ] && return
  step "Installing Tidysum's packages (and its own PostgreSQL)"
  rm -rf "$app_dir" "$app_dir.part"
  mkdir -p "$home/app"
  mv "$src" "$app_dir.part"
  # corepack (part of Node.js) fetches the exact pnpm package.json names; pnpm installs exactly
  # what pnpm-lock.yaml locks, checking every package's hash. Its store stays in ~/.tidysum too.
  if ! (cd "$app_dir.part" &&
    PATH="$node_dir/bin:$PATH" COREPACK_HOME="$home/cache/corepack" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
      "$node_dir/bin/corepack" pnpm install --prod --frozen-lockfile --store-dir "$home/cache/pnpm-store" \
      >"$tmp/pnpm.log" 2>&1); then
    tail -n 30 "$tmp/pnpm.log" >&2
    die "installing packages failed"
  fi
  printf '%s\n' "$commit" >"$app_dir.part/.commit"
  mv "$app_dir.part" "$app_dir"
}

write_launcher() {
  mkdir -p "$home/bin"
  cat >"$home/bin/tidysum.next" <<EOF
#!/bin/sh
# The tidysum command, written by Tidysum's installer (install.sh); \`tidysum upgrade\` rewrites it.
TIDYSUM_HOME=$(quote "$home")
TIDYSUM_LAUNCHER="\$TIDYSUM_HOME/bin/tidysum"
export TIDYSUM_HOME TIDYSUM_LAUNCHER
bin_link=$(quote "$bin_dir/tidysum")
app="\$TIDYSUM_HOME/app/current"
node="\$TIDYSUM_HOME/node/current/bin/node"
run() {
  "\$node" --env-file-if-exists="\$TIDYSUM_HOME/.env" --import "file://\$app/node_modules/tsx/dist/loader.mjs" "\$app/src/cli.ts" "\$@"
}
case "\${1:-}" in
upgrade)
  shift
  installer="\$(mktemp)"
  curl -fsSL "\${TIDYSUM_INSTALL_URL:-https://lucidity-finance.github.io/tidysum/install.sh}" -o "\$installer" &&
    sh "\$installer" --upgrade "\$@"
  status=\$?
  rm -f "\$installer"
  exit \$status
  ;;
uninstall)
  run uninstall || exit 1
  [ -L "\$bin_link" ] && rm -f "\$bin_link"
  # Tidysum.app (decision 0038), wherever the installer or the owner put it.
  for app_bundle in /Applications/Tidysum.app "\$HOME/Applications/Tidysum.app"; do
    if grep -qs "$APP_ID" "\$app_bundle/Contents/Info.plist"; then rm -rf "\$app_bundle"; fi
  done
  # Its menu bar icon too, unless the app itself is uninstalling (it quits by itself).
  if [ -z "\${TIDYSUM_FROM_APP:-}" ] && [ "\$(uname -s)" = Darwin ]; then pkill -x Tidysum 2>/dev/null || true; fi
  rm -rf "\$TIDYSUM_HOME/app" "\$TIDYSUM_HOME/node" "\$TIDYSUM_HOME/cache" "\$TIDYSUM_HOME/bin"
  echo "Tidysum is removed. Your data (its database, .env and logs) is still in \$TIDYSUM_HOME;"
  echo "delete that folder to remove it too."
  exit 0
  ;;
esac
exec "\$node" --env-file-if-exists="\$TIDYSUM_HOME/.env" --import "file://\$app/node_modules/tsx/dist/loader.mjs" "\$app/src/cli.ts" "\$@"
EOF
  chmod 755 "$home/bin/tidysum.next"
  mv -f "$home/bin/tidysum.next" "$home/bin/tidysum"
  launcher="$home/bin/tidysum"
}

# The first free port from 8080 on, for the page.
free_port() {
  "$node" -e '
    const net = require("node:net");
    const tryPort = (p) => {
      const s = net.createServer();
      s.once("error", () => tryPort(p + 1));
      s.listen(p, "127.0.0.1", () => s.close(() => console.log(p)));
    };
    tryPort(8080);'
}

write_env() {
  [ -f "$home/.env" ] && return
  key="$("$node" -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))')"
  port="$(free_port)"
  umask 077
  cat >"$home/.env" <<EOF
# Tidysum's settings. Every setting is explained in $home/app/current/.env.example.
# After a change: tidysum restart

# Your free Plaid account's keys (Developers -> Keys at dashboard.plaid.com). Pasting them on the
# Accounts page fills these in, with PLAID_ENV=production for your real accounts. Step by step:
# https://github.com/$REPO/blob/main/docs/connect-your-accounts.md
PLAID_CLIENT_ID=
PLAID_SECRET=
PLAID_ENV=sandbox

# Encrypts your bank connections' tokens. Losing it means linking every account again.
TIDYSUM_TOKEN_KEY=$key

# The page, on this computer only.
HOST=127.0.0.1
PORT=$port

# Empty: Tidysum runs its own PostgreSQL in $home/postgres.
DATABASE_URL=

# Tidysum updates itself to each new release, with a copy of your data first and a way back.
# off: only \`tidysum upgrade\` updates it.
TIDYSUM_AUTO_UPDATE=
EOF
  umask 022
  chmod 600 "$home/.env"
}

activate() {
  previous="$(readlink "$home/app/current" 2>/dev/null || true)"
  ln -sfn "$commit" "$home/app/current"
  step "Setting up the database"
  if ! "$launcher" migrate >"$tmp/migrate.log" 2>&1; then
    cat "$tmp/migrate.log" >&2
    if [ -n "$previous" ] && [ "$previous" != "$commit" ]; then
      ln -sfn "$previous" "$home/app/current"
      die "the update couldn't set up the database; Tidysum is back on the version you had"
    fi
    die "couldn't set up the database"
  fi
  "$launcher" policy set "$home/app/current/policy.example.json" --if-missing >/dev/null
  prune_apps
}

link_command() {
  mkdir -p "$bin_dir"
  if [ -e "$bin_dir/tidysum" ] && [ ! -L "$bin_dir/tidysum" ]; then
    say "Left $bin_dir/tidysum as it is (it isn't ours). The command is $launcher."
    return
  fi
  ln -sfn "$launcher" "$bin_dir/tidysum"
  case ":$PATH:" in *":$bin_dir:"*) return ;; esac
  [ "${TIDYSUM_NO_MODIFY_PATH:-}" = 1 ] && return
  marker="# added by Tidysum's installer"
  case "${SHELL:-}" in
  */fish)
    rc="$HOME/.config/fish/conf.d/tidysum.fish"
    line="fish_add_path -g $(quote "$bin_dir") $marker"
    ;;
  */zsh)
    rc="${ZDOTDIR:-$HOME}/.zshrc"
    line="export PATH=$(quote "$bin_dir"):\"\$PATH\" $marker"
    ;;
  */bash)
    if [ "$os" = darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi
    line="export PATH=$(quote "$bin_dir"):\"\$PATH\" $marker"
    ;;
  *)
    rc="$HOME/.profile"
    line="export PATH=$(quote "$bin_dir"):\"\$PATH\" $marker"
    ;;
  esac
  if ! grep -qs "$marker" "$rc"; then
    mkdir -p "$(dirname "$rc")"
    printf '\n%s\n' "$line" >>"$rc"
    say "Added $bin_dir to your PATH in $rc (new terminals have the tidysum command)."
  fi
  path_note=1
}

# On a Mac, Tidysum.app (decision 0038) in Applications: double-clicking it starts Tidysum if it is
# stopped and opens the page. The newest build from the mac-app release; downloaded here (not by a
# browser), so macOS opens it even before it is signed. Skipped if it is already there, and never
# a reason for the install to fail.
install_mac_app() {
  [ "$os" = darwin ] || return 0
  [ "${TIDYSUM_NO_APP:-}" = 1 ] && return 0
  for dir in /Applications "$HOME/Applications"; do
    [ -e "$dir/Tidysum.app" ] && return 0
  done
  apps=/Applications
  [ -w "$apps" ] || apps="$HOME/Applications"
  download_mac_app || return 0
  mkdir -p "$apps" && mv "$tmp/app/Tidysum.app" "$apps/Tidysum.app" || return 0
  say "Added Tidysum to $apps: double-click it to open Tidysum."
}

# The newest Tidysum.app from the mac-app release, in $tmp/app/Tidysum.app.
download_mac_app() {
  rm -rf "$tmp/app" "$tmp/app.zip"
  curl -fsSL --max-time 120 "https://github.com/$REPO/releases/download/mac-app/Tidysum.zip" -o "$tmp/app.zip" 2>/dev/null &&
    mkdir -p "$tmp/app" &&
    ditto -x -k "$tmp/app.zip" "$tmp/app" 2>/dev/null &&
    grep -qs "$APP_ID" "$tmp/app/Tidysum.app/Contents/Info.plist"
}

# An app's version (CFBundleVersion), empty when it has none.
mac_app_version() {
  plutil -extract CFBundleVersion raw "$1/Contents/Info.plist" 2>/dev/null || true
}

# Whether version $1 is older than $2 (both like 1.10.0; none counts as oldest).
older_than() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    n = split(a, x, "."); m = split(b, y, "."); if (m > n) n = m
    for (i = 1; i <= n; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 }
    exit 1
  }'
}

# On an update, a Tidysum.app older than the one this version comes with (its mac/VERSION) is
# replaced by the newest build, so what a new app does (Tidysum's notifications, with its icon)
# reaches people who installed before. The app doesn't update itself. Only an app the installer
# could have put there (its bundle id), never a reason for the update to fail, and skipped while
# the release still has the old build.
# Tried at most once a day per version: the release's build can come out a while after the
# release, and macOS can refuse the change.
refresh_mac_app() {
  [ "$os" = darwin ] || return 0
  [ "${TIDYSUM_NO_APP:-}" = 1 ] && return 0
  want="$(cat "$home/app/$commit/mac/VERSION" 2>/dev/null || true)"
  [ -n "$want" ] || return 0
  for dir in /Applications "$HOME/Applications"; do
    app="$dir/Tidysum.app"
    grep -qs "$APP_ID" "$app/Contents/Info.plist" || continue
    older_than "$(mac_app_version "$app")" "$want" || continue
    tried="$want $(date +%Y-%m-%d)"
    [ "$(cat "$home/update/app-refresh" 2>/dev/null || true)" = "$tried" ] && return 0
    mkdir -p "$home/update" && printf '%s\n' "$tried" >"$home/update/app-refresh" || true
    download_mac_app || return 0
    older_than "$(mac_app_version "$tmp/app/Tidysum.app")" "$want" && return 0
    rm -rf "$tmp/app-old"
    if mv "$app" "$tmp/app-old"; then
      if mv "$tmp/app/Tidysum.app" "$app"; then
        say "Updated Tidysum.app in $dir to $want."
      else
        mv "$tmp/app-old" "$app" || true
      fi
    fi
    return 0
  done
}

# Any agent `tidysum agent setup` knows, by its command or its settings folder.
has_agent() {
  for cmd in claude codex gemini agy cursor; do
    command -v "$cmd" >/dev/null 2>&1 && return 0
  done
  for dir in .claude .codex .gemini .cursor "Library/Application Support/Claude" .config/Claude; do
    [ -d "$HOME/$dir" ] && return 0
  done
  return 1
}

offer_agent() {
  [ "${TIDYSUM_NO_AGENT_SETUP:-}" = 1 ] && return 0
  has_agent || return 0
  # Ask only when there is a terminal to answer in (not under CI, or with no terminal attached).
  (: </dev/tty) 2>/dev/null || return 0
  printf '\nConnect your AI agents to Tidysum now (its MCP server and skill in each, a Playwright browser for the Claude app and Antigravity, your brokers'"'"' own MCP servers once you link them, and a daily run on what you approve; only you approve moves)? [Y/n] '
  answer=""
  { read -r answer </dev/tty; } 2>/dev/null || answer=n
  case "$answer" in
  "" | y | Y | yes) "$launcher" agent setup ;;
  *) say "Later: tidysum agent setup" ;;
  esac
}

short() { printf '%s' "${1%"${1#????????????}"}"; }

# What updates leave in $home/update: `status` (the last update's result, for `tidysum status`),
# `failed` (releases that went back here; automatic updates skip them) and `lock` (the update
# running now, which serve also reads).
record() {
  mkdir -p "$home/update"
  {
    printf 'result=%s\n' "$1"
    printf 'commit=%s\n' "$commit"
    printf 'from=%s\n' "${previous:-}"
    printf 'at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    if [ -n "${2:-}" ]; then printf 'detail=%s\n' "$2"; fi
  } >"$home/update/status.next"
  mv -f "$home/update/status.next" "$home/update/status"
}

take_lock() {
  mkdir -p "$home/update"
  if ! mkdir "$home/update/lock" 2>/dev/null; then
    other="$(cat "$home/update/lock/pid" 2>/dev/null || true)"
    # A lock older than six hours is left from a crash (its process id may be another's by now).
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null &&
      [ -z "$(find "$home/update/lock" -maxdepth 0 -mmin +360 2>/dev/null)" ]; then
      die "another install or update is running (process $other)"
    fi
    rm -rf "$home/update/lock"
    mkdir "$home/update/lock" || die "couldn't take $home/update/lock"
  fi
  printf '%s\n' "$$" >"$home/update/lock/pid"
  locked=1
}

# A setting from .env, without quotes.
env_value() {
  sed -n "s/^$1=//p" "$home/.env" 2>/dev/null | tail -n 1 | tr -d "\"'"
}

auto_update_off() { [ "$(env_value TIDYSUM_AUTO_UPDATE | tr 'A-Z' 'a-z')" = off ]; }

# The address the page answers at, as `tidysum status` works it out.
page_url() {
  host="$(env_value HOST)"
  case "$host" in "" | 0.0.0.0 | ::) host=127.0.0.1 ;; esac
  case "$host" in *:*) host="[$host]" ;; esac
  port="$(env_value PORT)"
  printf 'http://%s:%s' "$host" "${port:-8080}"
}

# The migrations a version brings (their file names; they are only ever added to).
migrations() {
  for file in "$1"/drizzle/*.sql; do
    if [ -e "$file" ]; then printf '%s\n' "${file##*/}"; fi
  done
}

# Tidysum's own database (DATABASE_URL empty), which an update can copy and put back.
own_database() { [ -z "$(env_value DATABASE_URL)" ] && [ -f "$home/postgres/data/PG_VERSION" ]; }

# Room for a copy of the database and, if it goes back, one more while it is put back.
enough_room() {
  need="$(du -sk "$home/postgres/data" 2>/dev/null | cut -f1)"
  free="$(df -Pk "$home" 2>/dev/null | awk 'NR == 2 { print $4 }')"
  [ -n "$need" ] && [ -n "$free" ] && [ "$free" -gt $((need * 2 + 102400)) ]
}

# Copies the stopped database's folder to $home/backups/<time>-<version>; keeps the newest three.
backup_database() {
  data="$home/postgres/data"
  mkdir -p "$home/backups"
  chmod 700 "$home/backups"
  backup="$home/backups/$(date -u +%Y%m%d-%H%M%S)-$(short "$previous")"
  # Postgres removes postmaster.pid when it stops: a copy made while it runs isn't one.
  if [ -f "$data/postmaster.pid" ] || ! cp -Rp "$data" "$backup.part" ||
    [ -f "$data/postmaster.pid" ] || ! mv "$backup.part" "$backup"; then
    rm -rf "$backup.part"
    backup=""
    return 1
  fi
  n=0
  for name in $(ls -1 "$home/backups" | sort -r); do
    n=$((n + 1))
    [ "$n" -le 3 ] || rm -rf "${home:?}/backups/$name"
  done
}

# The new version answers, and still does a little later (it didn't stop on its first sync).
still_answers() {
  sleep "${TIDYSUM_UPDATE_SETTLE_SECONDS:-20}"
  curl -fsS --noproxy '*' --max-time 10 "$(page_url)/healthz" >/dev/null 2>&1
}

# Puts back the version, its Node.js and (with a copy) the data from before the update, and starts
# it. The old version's own code stops the new one, so a broken new version can't get in the way.
put_back() {
  step "Going back to the version you had"
  switched=""
  if [ -n "$previous_node" ]; then ln -sfn "$previous_node" "$home/node/current"; fi
  ln -sfn "$previous" "$home/app/current"
  "$launcher" stop --for-update >/dev/null 2>&1 || true
  restored=""
  if [ -n "$backup" ]; then
    data="$home/postgres/data"
    # Copied beside it first and then swapped in, so no Postgres ever starts on half a copy.
    rm -rf "$data.restore" "$data.failed"
    if [ ! -f "$data/postmaster.pid" ] && cp -Rp "$backup" "$data.restore" &&
      [ ! -f "$data/postmaster.pid" ] && mv "$data" "$data.failed" && mv "$data.restore" "$data"; then
      restored=1
    else
      rm -rf "$data.restore"
      say "Couldn't put the copy of your data back; it is in $backup."
    fi
  fi
  # The version that failed goes too.
  rm -rf "${home:?}/app/$commit"
  if "$launcher" start >"$tmp/start-again.log" 2>&1; then
    stopped=""
    if [ -n "$restored" ]; then rm -rf "$home/postgres/data.failed"; fi
  else
    cat "$tmp/start-again.log" >&2
  fi
}

# Goes back after the new version failed here: automatic updates skip that release from now on.
go_back() {
  put_back
  printf '%s\n' "$commit" >>"$home/update/failed"
  record went_back "$1"
  die "$1. Tidysum is back on the version you had ($(short "$previous"))${restored:+, with your data as it was}. Its log: $home/logs/serve.log"
}

# An update of an install that runs: stop, copy the data if the update changes its tables, switch,
# migrate, start, check; and go back if any of that fails.
update_app() {
  backup=""
  copy=""
  if own_database && [ "$(migrations "$home/app/$previous")" != "$(migrations "$home/app/$commit")" ]; then
    copy=1
    if ! enough_room; then
      record skipped "not enough free disk space for a copy of the database"
      die "not enough free disk space for a copy of your database, so Tidysum stays on the version you had"
    fi
  fi
  step "Stopping Tidysum for the update"
  stopped=1
  # Stopped only for now: it still starts at login if the update is cut off.
  "$launcher" stop --for-update >/dev/null 2>&1 || true
  if [ -n "$copy" ]; then
    step "Saving a copy of your data first"
    if ! backup_database; then
      record skipped "couldn't save a copy of the database"
      die "couldn't save a copy of your database, so Tidysum stays on the version you had"
    fi
  fi
  switched=1
  ln -sfn "v$NODE_VERSION" "$home/node/current"
  ln -sfn "$commit" "$home/app/current"
  step "Setting up the database"
  if ! "$launcher" migrate >"$tmp/migrate.log" 2>&1; then
    cat "$tmp/migrate.log" >&2
    go_back "the new version couldn't set up the database"
  fi
  "$launcher" policy set "$home/app/current/policy.example.json" --if-missing >/dev/null ||
    go_back "the new version couldn't read its settings"
  step "Starting the new version"
  if ! "$launcher" start >"$tmp/start.log" 2>&1; then
    cat "$tmp/start.log" >&2
    go_back "the new version didn't start"
  fi
  still_answers || go_back "the new version stopped answering"
  switched=""
  stopped=""
  # It works here: a release that went back before may be tried again.
  if [ -f "$home/update/failed" ]; then
    grep -vx "$commit" "$home/update/failed" >"$home/update/failed.next" || true
    mv -f "$home/update/failed.next" "$home/update/failed"
  fi
  record ok
  prune_apps
}

# Keeps the version before this one, for going back by hand; drops older ones.
prune_apps() {
  for dir in "$home"/app/*; do
    name="${dir##*/}"
    case "$name" in current | "$commit" | "$previous") continue ;; esac
    rm -rf "$dir"
  done
}

# Whatever stops this script: an update cut off after the switch goes back, Tidysum is never left
# stopped by one, and the lock never stays behind.
finish() {
  # A first install cut off before its end isn't one: running this again (or opening Tidysum.app)
  # sets it up afresh.
  if [ -n "${first_install:-}" ] && [ "$(readlink "$home/app/current" 2>/dev/null)" = "$commit" ]; then
    rm -f "$home/app/current"
  fi
  if [ -n "${switched:-}" ]; then
    put_back
    record went_back "the update was cut off"
  fi
  if [ -n "${stopped:-}" ] && [ -n "${launcher:-}" ]; then
    "$launcher" start >/dev/null 2>&1 || true
  fi
  if [ -n "${locked:-}" ]; then rm -rf "$home/update/lock"; fi
  rm -rf "$tmp"
}

main() {
  upgrade=""
  auto=""
  prepare=""
  for arg in "$@"; do
    case "$arg" in
    --upgrade) upgrade=1 ;;
    --auto) auto=1 upgrade=1 ;;
    --prepare) prepare=1 upgrade=1 ;;
    *) die "unknown option $arg" ;;
    esac
  done
  [ "$(id -u)" != 0 ] || die "run this as your normal user, not root (Tidysum's PostgreSQL won't run as root)"
  command -v curl >/dev/null 2>&1 || die "needs curl"
  command -v tar >/dev/null 2>&1 || die "needs tar"
  detect_platform

  home="${TIDYSUM_HOME:-$HOME/.tidysum}"
  bin_dir="${TIDYSUM_BIN_DIR:-$HOME/.local/bin}"
  path_note=""
  mkdir -p "$home"
  chmod 700 "$home"
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/tidysum-install.XXXXXX")"
  locked=""
  stopped=""
  switched=""
  first_install=""
  launcher=""
  previous=""
  previous_node="$(readlink "$home/node/current" 2>/dev/null || true)"
  trap finish EXIT
  trap 'exit 1' INT TERM HUP

  if [ -n "$auto" ] && auto_update_off; then
    say "Automatic updates are off (TIDYSUM_AUTO_UPDATE=off in $home/.env)."
    exit 0
  fi
  take_lock
  install_node
  fetch_source
  previous="$(readlink "$home/app/current" 2>/dev/null || true)"
  if [ "$previous" = "$commit" ] && [ -f "$home/app/$commit/.commit" ]; then
    [ -n "$prepare" ] || write_launcher
    # The app's build can come out after this version did.
    [ -n "$prepare" ] || refresh_mac_app
    say "Tidysum is up to date ($(short "$commit"))."
    exit 0
  fi
  if [ -n "$auto" ] && grep -qsx "$commit" "$home/update/failed"; then
    say "Tidysum $(short "$commit") didn't work here before; waiting for the next release."
    exit 0
  fi
  install_app
  if [ -n "$prepare" ]; then
    say "Tidysum $(short "$commit") is ready to switch to."
    exit 0
  fi
  write_launcher
  write_env
  # An install that already has a version: update it, with a copy of the data and a way back.
  if [ -n "$previous" ] && [ -f "$home/app/$previous/.commit" ]; then
    update_app
    refresh_mac_app
    # An automatic update leaves the command and the shell's settings as the install made them.
    [ -n "$auto" ] || link_command
    say "Tidysum is updated to $(short "$commit")."
    exit 0
  fi
  ln -sfn "v$NODE_VERSION" "$home/node/current"
  first_install=1
  activate
  link_command
  install_mac_app
  first_install=""

  if [ -n "$upgrade" ]; then
    "$launcher" restart
    say "Tidysum is installed ($(short "$commit"))."
    exit 0
  fi
  if [ "${TIDYSUM_NO_START:-}" = 1 ]; then
    say "Installed. Start it with: tidysum start"
  else
    step "Starting Tidysum"
    "$launcher" start --open
  fi
  offer_agent
  port="$(sed -n 's/^PORT=//p' "$home/.env" | tail -n 1)"
  cat <<EOF

Tidysum is installed in $home.

  Open it:            http://127.0.0.1:${port:-8080}
  Try the demo:       tidysum demo        (a made-up household, no bank needed)
  Connect your banks: a free Plaid account; paste its two keys on the Accounts page.
                      Step by step: https://github.com/$REPO/blob/main/docs/connect-your-accounts.md
  Connect your agent: tidysum agent setup  (finds Claude Code, Codex, Gemini, Cursor, ...)
                      Any other MCP client: tidysum agent list
  Get the most:       an agent that can use a browser carries out the moves you approve; you only
                      sign in, and press Submit on trades. Any agent, free ones too, says what to click.
                      Which agents can, and what they cost: https://github.com/$REPO#pick-your-agent

  It updates itself to each new release; tidysum auto-update off stops that.
  tidysum status | stop | start | logs | upgrade | uninstall
EOF
  if [ -n "$path_note" ]; then
    say ""
    say "Open a new terminal for the tidysum command (or run: export PATH=\"$bin_dir:\$PATH\")."
  fi
}

main "$@"

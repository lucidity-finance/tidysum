# 0037: An installed Tidysum updates itself

Date: 2026-12-10
Status: accepted (the owner: "auto upgrade shouldn't be opt-in. it should be on by default. just
like claude code. claude code's autoupdate is so seamless. i never have to upgrade it manually and
it's always up to date")

## Context

The one-step install (decision 0012) puts Tidysum at one commit in `~/.tidysum`, and `tidysum
upgrade` moved it to the newest release by hand. The people Tidysum is for don't want money to be a
second job; running an upgrade command is the kind of chore they never do, so their Tidysum would
stay on the version they installed: no new detectors, no fixes, stale product catalogs. An opt-in
daily upgrade was proposed first and turned down: the default must be on.

What an update must not do:

- **Lose or corrupt the owner's data.** Migrations change the database, and a failed one can leave
  it half changed.
- **Leave Tidysum down.** Nobody will notice a stopped service on a parent's laptop for weeks.
- **Cut off the owner's agent.** A run Tidysum started is its child: a restart loses its result,
  and an agent checking in from a chat loses its connection while Postgres restarts.
- **Touch the maintainer's Mac,** which runs a git checkout that follows `dev` with its own
  deploys (`deploy/auto-deploy.sh`).

## Decision

**On by default, for every install made with `install.sh`.** `serve` looks for a new commit on
`main` (what the `release` workflow moves) ten minutes after it starts and every hour after that,
with one unauthenticated GitHub API call. When there is one:

1. **Get it ready** (`tidysum upgrade --auto --prepare`): the newest `install.sh` downloads and
   installs it in `app/<commit>` next to the running version. Nothing changes for the owner yet.
2. **Wait for a quiet moment.** Not while a run Tidysum started is going, a check-in the agent
   opened itself (`start_check_in`) is unfinished (up to three hours), or the agent called a tool
   in the last ten minutes. Once quiet, Tidysum holds its own agent runs (the hourly check and
   "wake it now" see it as busy) and checks once more under the hold. After two hours of waiting it
   tries again at the next hourly check.
3. **Switch** (`tidysum upgrade --auto`, for exactly the release that was prepared, in a session of
   its own so it outlives the restart). It stops Tidysum for the moment only (`tidysum stop
   --for-update` keeps the launchd agent or systemd service installed, so a logout or shutdown
   midway still brings it back at login). If the update brings migrations and Tidysum runs its own
   Postgres, it copies the stopped database's folder to `~/.tidysum/backups/` (the newest three
   are kept; with too little free disk for the copy it doesn't update and says so). Then it
   switches `app/current` (and Node.js, if the release needs a new one), migrates and starts the
   new version. The update's commands read `.env` afresh, not the values `serve` started with.
4. **Check it**: the page answers within 90 seconds, and still answers 20 seconds later.
5. **Go back if anything failed**: the old version, its Node.js and the copy of the data when one
   was made are put back and started; the old version's own code stops the new one, and the copy is
   swapped in whole, so Postgres never starts on half of it. An update cut off after the switch
   (a signal, a logout) goes back the same way on its way out. The release is listed in `update/failed` and automatic updates skip it
   until a newer one comes out (a manual `tidysum upgrade` still tries it).

Whatever stops the update midway, it starts Tidysum again on its way out, and a lock
(`update/lock`, stale after six hours) keeps two updates from running at once. `update/status` records the last result,
which `tidysum status` shows ("updates: automatic; last updated to ... on ..."). The update's
own log is `~/.tidysum/logs/update.log`.

The same steps (copy, check, go back) now run for every update of an install, including `tidysum
upgrade` and running `install.sh` again.

**Off switch:** `tidysum auto-update off` (or `TIDYSUM_AUTO_UPDATE=off` in `~/.tidysum/.env`),
read afresh at each check, so no restart is needed; `tidysum auto-update on` turns it back on.

**Who never updates itself:** a git checkout (only `install.sh`'s launcher sets `TIDYSUM_LAUNCHER`,
so the owner's Mac and anyone running `pnpm tidysum serve` are untouched), and an install made from
a local copy (`TIDYSUM_SOURCE`, as CI does), which has no release to follow.

**Tested in CI:** `deploy/ci-update-test.sh` updates the install that ci (Linux, under a systemd
user service) and install-macos (under launchd) make, by hand and by itself, and fails unless both
updates finish with the new version answering. `TIDYSUM_UPDATE_LATEST` (a release to pretend is
out) and `TIDYSUM_UPDATE_FIRST_CHECK_SECONDS` exist for it.

**An agent's app left open** (2026-12-24): it keeps its own `tidysum mcp` running for days, which
went on with the old code after an update, until a setting it didn't know failed every tool. That
server now watches the version on disk (an install's `.commit`, or a git checkout's commit). A
minute after it changes, and between two calls, it starts the new version's server and passes the
conversation on to it, so the app needs no restart (`src/mcp/followUpdates.ts`). If the new one
won't start, the old one carries on and it tries again ten minutes later.

**Existing installs** get it with their next `tidysum upgrade`: the updater is part of the app, and
the installer it runs is always the newest one from the website.

## Options considered

| Option                                                       | Why not                                                                                                                                                                                                              |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opt-in daily upgrade                                         | The owner turned it down: the people who most need updates never opt in                                                                                                                                              |
| A separate timer (launchd `StartInterval`, systemd `.timer`) | Another unit to install, keep in step and remove, and nothing where there is no service manager; it can't see whether Tidysum's own agent run is going. A release that breaks `serve` is caught by step 4 either way |
| Update in place inside the running `serve`                   | The restart would kill the process doing the update, and there would be no way back if the new version doesn't start                                                                                                 |
| `pg_dump` before migrations                                  | The bundled Postgres has no `pg_dump`; a copy of the stopped cluster's folder is complete and puts back in one step                                                                                                  |
| Updating only at night                                       | A laptop is usually asleep or off at night; the switch takes seconds and waits for the agent anyway                                                                                                                  |

## Tradeoffs we accept

- An install trusts each release on `main` within about an hour. Releases only take `dev` commits
  whose public CI passed after six hours on `dev`, where the maintainer's own Tidysum runs them first.
- The page is unavailable for a few seconds during a switch (up to a minute with migrations).
- A check-in or chat by the agent at the moment of a migration update sees Postgres restart for a
  few seconds; the wait in step 2 makes that rare.
- An agent woken through a wake address after an approval (decision 0032) isn't held back by the
  update; it waits only through step 2's "tool call in the last ten minutes".
- Going back restores the data copy, so anything written between the switch and the failed check
  (about a minute and a half at most) is lost.

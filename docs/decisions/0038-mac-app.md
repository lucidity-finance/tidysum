# 0038: Tidysum.app, a double-click way in on a Mac

Date: 2026-12-11
Status: accepted (the owner asked for a Mac app people download and double-click, "for non-technical
people", instead of pasting a line into Terminal)

## Context

The one-step install (decision 0012) is one line in Terminal. For many of the people Tidysum is for,
a parent who has never opened Terminal, that line is the whole obstacle. Other personal finance apps
ship a desktop app you download and double-click.

## Decision

**A thin Mac app around the installer, not a second way to run Tidysum.** `mac/Tidysum.swift`
(AppKit, one file, built by `mac/build.sh` with the command line tools, no Xcode project) carries a
copy of `install.sh`:

- **First launch:** a small "Setting up Tidysum" window shows the installer's steps while it puts
  Tidysum in `~/.tidysum` exactly as the Terminal line does (own Node.js, own PostgreSQL, launchd
  agent). Then it starts Tidysum and opens the page. A failure says what went wrong, with "Try
  Again" and the log (`~/.tidysum/logs/app-install.log`).
- **Every launch after:** if the page answers, it opens it; if not, `tidysum start --open`. Opening
  the app while it runs does the same.
- **While open:** a menu bar icon with Open Tidysum, whether Tidysum is running (or updating), Start
  or Stop, Uninstall (`tidysum uninstall`: stops and removes Tidysum and the app, keeps the data) and
  Quit. Quitting only removes the icon: Tidysum runs in the background either way, starts at login,
  and updates itself (decision 0037). The app doesn't update itself; it doesn't have to for Tidysum
  to stay current, since it only reads `~/.tidysum/.env` for the page's address and runs
  `~/.tidysum/bin/tidysum`. A new app reaches people who install afresh.
- **Set up all the way or not at all:** the app counts Tidysum as installed only with a version and
  settings in place, so an install cut off midway runs again, and Quit waits while it runs.

**Where it comes from.** `.github/workflows/mac-app.yml` builds it on GitHub's macOS runners (free
for this public repository) on every release that changes `mac/` or `install.sh`, opens it on a
clean runner the way a person does (first launch installs and answers, a second launch starts a
stopped Tidysum), and publishes the release `mac-app`, whose files keep one address.

**Signing.** macOS blocks an app downloaded in a browser unless it is signed with an Apple
Developer ID and notarized, and the certificate carries the name of the account that signs it. The
workflow signs and notarizes when the repository has the secrets it names
(`MAC_CERTIFICATE_P12`, `MAC_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`,
`APPLE_API_ISSUER_ID`) and only then publishes `Tidysum.dmg`. Use an organization's Developer ID,
never a person's: every signed copy names the account, and its logs don't print it. Until then it publishes an ad hoc
signed `Tidysum.zip`, and `install.sh` downloads that into `/Applications` (or `~/Applications`)
on a first install on a Mac. A file curl downloads isn't quarantined, so macOS opens it, and
everyone who installs with the Terminal line gets the same double-click app. `TIDYSUM_NO_APP=1`
skips it; `tidysum uninstall` removes it.

**Notifications (2026-12-12).** Tidysum's notifications went through `osascript`, so macOS showed
them with Script Editor's icon. When Tidysum.app is installed, Tidysum now runs its program as
`Tidysum --notify <title> <body>`: it posts the notification as Tidysum (UserNotifications), with
its icon, and exits without a menu bar icon; a click opens the page. macOS asks once whether
Tidysum may notify (the app asks at launch, when the owner is there). If the owner turned them off
it exits 3 and Tidysum says nothing; any other failure, or an app from before (its Info.plist has
no `TidysumNotify`), falls back to `osascript`. Tidysum passes its page's address, which a click
opens. Where the app didn't install Tidysum (one run from its source), a click only opens that page
and the app quits, and opening the app while a Tidysum answers at its address (by its manifest) opens
that page rather than installing a second copy. Since the app doesn't update itself, an update of
Tidysum replaces an app older than its own `mac/VERSION` with the release's newest build (tried
once a day until the build is out).

## Consequences

- Someone else can set Tidysum up with the one line once (a parent's Mac, say), and from then on
  it's an app in Applications.
- Until there is a Developer ID, there is no download for people who never open Terminal.
- Nothing here runs on Linux; the installer and the service stay the one way Tidysum runs.

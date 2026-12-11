# 0018: Tidysum on your phone, over your own Tailscale network

Date: 2026-12-03
Status: accepted (the owner picked "embedded Tailscale" over the Tailscale app on the computer, a
relay of Tidysum's own with QR pairing, and Cloudflare Tunnel)

## Context

Tidysum runs on the owner's computer and its page listens on loopback only, with no sign-in. The
owner wants it on their phone too, away from home, without putting financial data on the
internet and without manual setup beyond a sign-in.

## Decision

- **`tidysum phone`** (the Accounts page shows On your phone only once it is set up, since
  2026-12-11, so a new owner's page stays short) downloads a small
  helper of Tidysum's own, `tidysum-phone` (`phone/`, Go, built on Tailscale's
  [tsnet](https://pkg.go.dev/tailscale.com/tsnet)), and runs it as a background service
  (launchd `com.tidysum.phone`, systemd `tidysum-phone.service`, else a plain process). The helper
  joins the owner's own Tailscale network as the device `tidysum`; the computer needs no Tailscale
  app and no VPN permission. The owner signs in once (a free Tailscale account), clicks Tailscale's
  one-time "enable HTTPS", installs the Tailscale app on the phone, and scans the QR code the page
  shows. **`tidysum phone off`** signs the device out and deletes `TIDYSUM_HOME/phone`.
- **Nothing listens on the internet.** The page still binds loopback. The helper listens only on
  the Tailscale network (WireGuard, end to end); Tailscale's servers exchange keys and never see
  the traffic. The helper sends no logs to Tailscale (`TS_NO_LOGS_NO_SUPPORT`).
- **Only the owner.** For each request the helper asks Tailscale who is connecting and refuses
  anything but a device of the login that set it up: not other people on the owner's network,
  tagged devices, or devices shared in. The agent endpoint (`/mcp`) and webhooks stay on the
  computer.
- **The page lets the phone in by a secret, not by address.** Its loopback-only check (against
  DNS rebinding) also accepts a request carrying `X-Tidysum-Phone` equal to the secret in
  `TIDYSUM_HOME/phone/secret` (0600), which only the helper sends and strips from incoming
  requests. CSRF accepts the phone's `https://` origin for those requests. API answers are
  `Cache-Control: no-store`, so balances aren't kept on the phone.
- **The download is pinned.** Builds are reproducible (`phone/build.sh`); `phone/SHA256SUMS` is
  committed, ci rebuilds and checks it on every push, and the `phone-release` workflow publishes
  release `phone-v<phone/VERSION>` from main. `tidysum phone` keeps a download only if it hashes
  to the committed checksum. A change to the helper bumps `phone/VERSION` and the checksums.
- **Add to Home Screen.** A web manifest and icons make the page open full screen like an app.

## Consequences

- Phone access depends on Tailscale's free Personal plan (non-commercial use, up to 6 users,
  unlimited devices). Tidysum itself keeps working without it.
- The computer has to be awake for the phone to reach it, as with any self-hosted app.
- Tailscale's device keys expire (180 days by default): the page then shows the sign-in step
  again, or the owner turns off key expiry for `tidysum` in Tailscale's admin console.
- An unlocked phone signed in to Tailscale opens Tidysum, like a banking app. A passkey (Face ID)
  check on the phone is a possible next step, worth doing before more of the owner's approvals
  happen on the phone.
- Phone agents can't reach `/mcp` this way: Claude's custom connectors call from Anthropic's
  cloud, which needs a public address. Talking to your agent from the phone goes through the
  agent's own remote access (for Claude Code, Remote Control) to the computer, where Tidysum's MCP
  already is. Publishing `/mcp` with a proper sign-in would be its own decision.
- Rejected: Tailscale's app on the computer with `tailscale serve` (a second app and a macOS VPN
  prompt for the same result); a relay of Tidysum's own with QR pairing (a hosted service someone
  must run, and the phone's browser would load its code from the relay, so end-to-end encryption
  would rest on hand-rolled browser crypto); Cloudflare Tunnel with Access (public internet behind
  one login, Cloudflare decrypts the traffic, and a domain to buy; Quick Tunnels are for testing,
  change address on every start and don't support server-sent events).

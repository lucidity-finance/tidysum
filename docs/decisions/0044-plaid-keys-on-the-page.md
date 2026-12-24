# 0044: Pasting Plaid's keys on the Accounts page

Date: 2026-12-24
Status: accepted (the owner agreed to two boxes on the Accounts page in place of a settings file)

## Context

The free way to connect banks is the person's own Plaid account, whose two keys had to be typed into
`~/.tidysum/.env`, a hidden file, followed by `tidysum restart`. For someone who only wants to see
what their money costs them, that is where setup ends. SimpleFIN already had a box to paste its
token into (decision 0013); Plaid's choice on the page was a link to the instructions.

## Decision

- **Two boxes**, client ID and Production secret, in a dialog that opens when someone picks Plaid
  and there are no keys. Plaid's window opens as soon as they're saved.
- **Checked before saving**: one call that costs nothing (`/institutions/get`). A pair Plaid refuses
  is tried once against its Sandbox, because the Keys page lists the Sandbox secret next to the
  Production one and picking it is the usual mistake; the message then says so.
- **Still in `.env`**: the page fills in the same three lines (`PLAID_ENV=production` with them), so
  the file stays the one place settings live, and commands, backups and updates work as before. The
  file is replaced whole and readable by its owner only, since it also holds `TIDYSUM_TOKEN_KEY`.
- **No restart**: the running server's Plaid gateway switches to the new keys, and everything built
  on it (sync, webhooks, the other connectors' wrappers) follows.
- **Only the first time**: with keys in use the page can't replace them. Linked banks belong to the
  Plaid account they were linked with, so other keys would break them all.
- **In, never out**: no answer, log line or error holds a key, and agents have no tool for this. A
  failed call to Plaid no longer passes on the HTTP client's own error either: it carried the
  request's headers, the secret among them, into whatever logged it.

## Not done

- Sandbox keys on the page: they are for trying Tidysum out from a terminal, so they stay in `.env`.
- Changing keys on the page, such as after rotating the secret at Plaid: edit `.env` and restart.

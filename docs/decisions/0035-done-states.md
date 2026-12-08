# 0035: Finished actions say how they stand, and moving money never invests it

Date: 2026-12-08
Status: accepted (the owner, on the Actions page's Done list: "this is confusing. are we still
waiting for a sync to confirm it? is it done? why is it in done?"; then, on cash moved to a broker
whose action also invested it: "the investing stuff should be an action. like my agent should
create an action for me to approve" and "it shouldn't be automatic")

## Context

A finished action was either `done` (carried out) or `confirmed` (the data showed it took effect),
and the Done list badged them "Done" and "Confirmed", with "Waiting for a sync to confirm it" under
every `done` one. Many can never be confirmed by a sync: a step at a site that isn't linked
(verifying a bank in Venmo), or an action that was itself the follow-up check. They read as
unfinished forever. And an approved action was confirmed as soon as its finding went away, even
while its agent had paused it with a step still to do: cash moved to the broker read "Confirmed"
while investing it waited for the deposits to land.

## Decision

- **One word for finished: Done.** Each finished action carries `confirm` (`confirmOf` in
  src/actions/actions.ts): `seen` (the accounts showed it), `checked` (its follow-up check found it
  done), `final` (nothing in the data can show it, or it was itself a check: nothing left to wait
  for), `sync` (the data that shows it hasn't come in yet) or `check` (a follow-up check is coming,
  on its day). The first three read "Done"; the last two read "Checking" and say what will show it
  and when. The row leads with what was done (the agent's or owner's note, or who marked it done).
- **Not confirmed while its agent is on it.** An approved action whose agent is working on it or
  paused to go on later stays approved when its finding goes away; once the agent finishes, the
  next pass confirms it. A `spare_cash` move is the exception: it is done once the cash left, so
  one approved while its steps still invested the money is confirmed and never goes on to buy.
- **A check the owner marks done confirms what it checked**, as one the agent finishes does.
- **Moving cash never invests it.** The `spare_cash` action only moves the money, and says not to
  invest it. Once it lands, the broker's uninvested cash is its own `brokerage_cash` action, carried
  out only after the owner approves it.

## Consequences

- `list_actions` and the Actions page give every finished action its `confirm`, `done_note` and
  `done_by`; nothing changes in the stored states.
- A `done` action whose finding stays open keeps reading "Checking" until the data shows it or it
  leaves the 90-day list. Saying when that has gone on too long is not built.

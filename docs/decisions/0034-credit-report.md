# 0034: Your credit, from Plaid's limits and your own credit report

Date: 2026-12-05
Status: accepted (the owner asked "should we integrate with some credit reporting agency or
something so you can get info on this stuff?", then picked "Plaid limits + free report via agent"
from: Plaid limits only; Plaid limits and the free report read by the agent; a bureau data API)

## Context

Card advice needs more than rewards: whether closing a card hurts (its limit goes, so the share of
credit used goes up), how many new cards someone opened lately (some issuers refuse past five in
24 months), recent hard inquiries, and the score. Tidysum already had each linked card's limit and
balance from Plaid, and the last statement's balance from Liabilities, but used none of it, and it
knew nothing about cards at banks that aren't linked, when accounts were opened, or the score.

Every API that serves bureau data (Method, Spinwheel, Array, Bloom, CRS, iSoftpull and the bureaus'
own) sells only to companies: a sales contract, a permissible purpose under the FCRA and a
compliance review, from about $400 a month plus a few dollars a report. Someone running Tidysum
for themselves can't get their own keys, and Plaid Check is a cash-flow score for lenders, not a
credit report. A person's own report is free: every week from all three bureaus at
annualcreditreport.com, and with a score from a bureau's free account or a card issuer's page.

## Decision

- **Credit use from linked cards, always.** For every open linked card, its limit (Plaid's
  balances.limit) and its last statement's balance where Liabilities has one (what bureaus see),
  else today's. Shown as each card's share used, the total, and what closing each card would do
  to the total. Some banks send no limit for their cards:
  until a report gives one, the total waits (`limits_missing` names those cards) rather than
  show a share computed without them.
- **The owner's own report, read by their agent.** Tidysum never pulls credit. The agent reads the
  owner's free report from a site they're signed in to and records it with
  `record_credit_report`: the bureau, the date, the score and its model, every account on it
  (creditor, kind, open or closed, opened and closed dates, limit, balance, last digits, late
  payments) and the hard inquiries. Never an SSN, an address or a full account number: the tables
  have no place for them. Accounts are tied to linked ones by the account id the agent gives,
  else (for open accounts) the same last four digits (a report showing the leading digits gives
  none), else the only linked card at that bank. While any linked card is left unmatched, every
  other open card on the report needs an account id or `not_linked`, so no card counts twice; a
  card with no limit on the report counts as limit unknown unless `no_limit` says it's a charge
  card. Lines are tied again on every read, so a card linked (or linked again) after the report
  was read never counts twice either. A card the owner removed (decision 0017) is left out here
  too. A report recorded again for the same bureau and day replaces the earlier one; the agent
  can't replace one the owner recorded.
- **What only the report has fills the gaps:** open cards at unlinked banks count toward the total
  with their reported limit, linked cards get their open date, and the newest report that lists
  accounts gives the oldest account, the average age, cards opened in the last 24 months,
  inquiries in the last 12 and late payments. The score is the newest one recorded (and the newest
  from each bureau, with its model), so a card issuer's score page doesn't wipe the accounts.
- **The agent keeps it current.** For owners in the US with a card, `todays_work` lists
  `credit_report` when no report lists their accounts or the newest that does is 90 days old, but
  not within 30 days of recording one (a site may only have an older report). When reading it needs the owner (a sign-in, identity
  questions), the agent says what with `credit_report_waiting`: it shows under Your turn on the
  Actions page until a report is recorded, and `todays_work` asks again after 3 days. When it can
  only be done from a later day (a free report used up for the week), the agent gives that day as
  `from`: the notice shows, and `todays_work` asks, from then. While an action for the report is
  open (a `finding_key` starting `credit_report`), the action carries it: no notice, and not due
  (added 2026-12-10, after a notice for Dec 14 sat under Your turn beside the action for it).
- **Where it shows.** `get_credit` over MCP, `tidysum credit` (and `tidysum credit record <file>`
  for a report read by hand), and on the Spending page's **Cards** section (one section since 2026-12-11,
  decision 0027): each card's row ends on its limit, share used and what closing it would do,
  with its age beside where it's linked; open cards only the report shows follow; the report's
  facts and where they came from in one line under the list, with the action that reads the
  report beside it while one is open (the section opens while that action waits for approval). It opens by itself only when more than 30% of the limits is used
  or the report waits on the owner.

## Consequences

The agent can answer "would closing this card hurt?" from the owner's own numbers. Nothing new is
suggested yet: no detector turns credit into findings, so the planner's claims are unchanged.
Reading a report takes the owner's sign-in at the site once; after that the agent reads it on its
own every three months. A hosted Tidysum could later hold a bureau contract and fill the same
tables itself.

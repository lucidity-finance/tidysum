# 0040: One ledger of upcoming money

Date: 2026-12-12
Status: accepted (the owner asked whether an internal ledger of upcoming payments and deposits
would help the agent decide better, and said "yes, add that")

## Context

The cash buffer (decision 0028) holds the bills due before the next paycheck plus a margin, and
everything above it is invested. On a Saturday the owner's Tuesday paycheck had already landed (his
bank pays two business days early), but the buffer still counted bills only until the Tuesday. A
$3,488 card statement due two days after payday was left out, and Tidysum suggested moving $4,562
of the paycheck to the brokerage: money the statement needed. The early-pay rule was fixed the same
day (a payday counts as behind us from two bank days before it, weekends and US bank holidays
skipped). The owner's question went further: the bills, statements and paychecks were each worked
out where they were used, and nothing listed money nobody's schedule shows (a trip, a tax bill).

## Decision

**One dated list of the money expected over the next two months, which the buffer, the Cash page,
every cash move and the agent read.** (src/policy/upcoming.ts)

- **What's in it:** paychecks (from the recorded pay schedule or the paychecks seen landing; the
  usual amount and account from the last three seen, null when the bank shares no transactions; a
  paycheck that may already be in is marked `may_have_landed` and not counted again), autopays and
  bills paid by hand (the Spending page's lists, with the account each is paid from next), card
  statements falling due (a card's payment the bank shows is its statement, counted once), and
  **one-offs** written down by the owner or their agent (table `planned_money`: day, amount, in or
  out, optional account, a few words).
- **The buffer** stays "bills until the next paycheck plus the margin", now with the one-offs going
  out of the bank in that window. Money expected in (a bonus, a refund) is listed but not counted
  until it lands, the same as a paycheck. The ledger also walks bank cash day by day and gives its
  lowest point, so the agent sees a squeeze after payday that the buffer alone doesn't cover. The
  walk stops where an amount isn't known (a paycheck whose bank shares no transactions, a card's
  statement after the one due next, past the last payday listed) and says through which day it
  counted. The buffer's bills are these same entries (billsUntilPayday filters them), so the two
  can't disagree. One-offs written down for after the two months are listed apart (`later`).
- **Agents:** `get_upcoming_money` (read it before suggesting or carrying out any move out of the
  bank), `add_upcoming_money` and `remove_upcoming_money` for what the owner mentions. The agent
  writes as the agent and can take back only its own entries (row-level policies, as for autopay
  sources); the owner's stay theirs.
- **Owner:** `tidysum upcoming` prints the ledger; `tidysum upcoming add <day> <amount> <in|out>
  <what>` and `tidysum upcoming remove <id>`. The Cash page's buffer fold lists the one-offs it
  holds beside the bills. No new buttons: the owner tells their agent, which writes it down.
- Every write is in the audit log (`upcoming.added`, `upcoming.removed`).

## Not done

- Moves already approved but not yet made are not listed here: money already on its way is taken
  off the account it left (src/policy/onItsWay.ts), and the planner's claims (decision 0030) keep
  two suggestions from spending the same dollars.
- No page of its own yet; the Cash page shows what the buffer holds.

# 0030: Every suggestion is weighed against the whole picture

Date: 2026-12-04
Status: accepted (after a day of contradictory actions: the agent needs a holistic view, and
decisions that consider all factors)

## Context

An Actions page could ask one owner, on the same day, to:

- open an account at a bank and split the paycheck there for its sign-up bonus, while the paycheck
  already went to that bank and the same bonus was half earned;
- put a year's Roth IRA contribution in "from" the savings account that held only the bills
  buffer;
- move the cash above the buffer to a brokerage, and also move the same checking account's cash
  to a savings account, and also fund the Roth from it: three promises of one account's money;
- apply for two new cards while an approved card application waited: three hard credit checks
  lined up at once;
- "open a savings account" in a move to the savings account the owner already had.

Each detector (decision 0003) reasoned alone: it saw its own slice of the data and priced its own
fix. Nothing checked a suggestion against what the owner already holds (a bank Plaid shows only
balances for still counts), against actions already approved or under way, or against the other
suggestions reaching for the same paycheck, cash or credit. And a change went live on an owner's
computer tested only against the made-up demo household, whose data never had these collisions.

## Decision

**1. One household.** `src/plan/household.ts` reads, once, what every suggestion is weighed
against: every institution the owner banks with (balance-only connections included), the cards
they hold, what each bank account can give (`cashRooms`: spendable, less what the account keeps
on purpose, less its share of the buffer, the same cash position the Cash page shows, decision
0021; what an account keeps on purpose is apart from the buffer, and the buffer sits first in the
accounts the bills are paid from), the usual paycheck, and the sign-up bonuses under way (`bonus_claim` started: they keep the
paychecks they need until their deadline). The Roth IRA contribution now comes from the account
with the most to give, and the spare-cash move takes from the same rooms less what the Roth takes,
so the two never name the same dollars.

**2. Claims.** `src/plan/claims.ts` says what each suggestion uses up: cash out of an account (to
another bank, or out of the bank), cash above the buffer from wherever it is, a share of each
paycheck between two dates, a hard credit check, a new account at a provider, a change to a
repeating charge (cancel it, pay it from somewhere else, get it cheaper), and setting how a
workplace plan invests each paycheck (its fund elections). A new detector adds
its claims here; one that claims nothing can't be weighed, so it says why in its own code.

**3. The planner.** `src/plan/arbitrate.ts` (pure) runs at the end of `detectMisallocations`,
before the ledger. What is approved or already under way holds its claims first. Then suggestions
take theirs, most valuable first, with moves between bank accounts last (they move what is left).
A suggestion that reaches for cash, a paycheck or a credit check that something else already has,
or opens an account at a bank the owner already uses (or a card they hold), is held back. Its
open finding is withdrawn with `reason: held` and the reason in the audit trail; its waiting
action goes with it; it comes back by itself once it fits. An owner's dismissal is never touched.
`find_misallocations` lists what was held and why, so the owner's agent doesn't propose it again.
The planner also enriches what fits: a better-rate move to a bank the owner already uses says so
(`already_held`), and its steps only move the money.

Rules, all in one place: one new card application at a time, and none within 90 days of the last
one; paycheck splits that overlap must fit in one paycheck; nothing splits a paycheck a bonus
under way still needs; cash leaving the bank
only from above the buffer and what each account keeps; a move between banks only while there is
something left to move; no account at a provider the owner already uses; a cancel settles its
bill (nothing else changes it, and for a year after a cancel is done, unless it charges again);
one bill moves to one place at a time; one action at a time sets a plan's paycheck elections, and
the new-money action is the one that does (a fund swap only stops paychecks to the fund it swaps
out, and the new-money action leaves a plan alone while an approved swap does that).

Pieces (added 2026-12-12, after a cancel showed beside a plan moving the same bill to a card, and
a fund swap and the new-money action named different funds for the same paychecks): a claim can
be one piece of a bigger suggestion, one bill among those moving to a card, or a fund swap's
paycheck step. A piece that collides with something else is dropped, not the whole suggestion:
the card plan loses that bill and its share of the rewards, the swap keeps its exchange. An
approved action keeps the shape the owner approved (`drafted_from`): a piece it was approved
without stays out while what settles it is there, so it isn't sent back to them for that.
Suggestions with no finding behind them (an agent's autopay move, the new-money action) can't be
held back by this pass, so the findings make room for them. A finding the owner dismissed
changes nothing.

**4. The coherence check.** Screen check `actions.fit_together` (decision 0026) runs the same
arbitration over the open action list: approved and under way first, then everything waiting for
the owner, agents' own proposals included (their transfers are claims too). Anything that doesn't
fit is a `code` problem; two approved actions that clash are an `agent` one. The demo test
requires zero problems, so a change that makes actions contradict each other fails before it is
published. The agent's daily check-in now reads the list as one plan, next to what the owner told
it, and stops or reports what doesn't fit.

**5. The release gate.** `tidysum preview` captures the owner's findings, actions and screen
checks, runs the pass `serve` runs after each sync, and prints what changed; it exits 3 when the
pass brings a new problem Tidysum's code causes. `deploy/preview.sh <commit>` (or `--patch
<file>`) runs a version that way on a copy of the real database, in a worktree of its own: the
real database is only read. `deploy/auto-deploy.sh` previews every commit before deploying it,
holds one that exits 3, or 4 when the version's migrations or pass fail on the copy
(`.deploy/status` result=held, one notification, the difference in
`.deploy/preview/<commit>.txt`), and deploys the next commit on the branch as usual. A preview
that can't run (Docker not up, say) or runs past 15 minutes is stopped, logged and doesn't stop
the deploy: the screen checks still run after it. The pass on the copy runs with no bank, agent or
notification settings, and each run's copy has its own name and is dropped when it ends.

**6. Reviewed on real data before release.** Whoever changes Tidysum for an owner who runs it
(a maintainer's own included) previews the change on that owner's data before publishing,
and has the difference read by a reviewer who didn't write the change, given only the diff and
the preview: every new or changed action, finding and page line is checked for being wrong,
contradictory or in the wrong place, next to what the owner has said. A new kind of suggestion
doesn't ship until that review passes.

## Not done

- Beyond dropping pieces (above), the planner holds a suggestion back rather than shrinking it: a
  suggestion's numbers come from its detector. Where two suggestions should share (the Roth and
  the spare-cash move), the detectors take from the household's rooms in turn, as above.
- A bill dropped from the card plan is priced alone (what the rewards come to without it); with
  several dropped under a card's category cap, the sum is close, not exact.
- Agents' free-text proposals without listed transfers claim nothing the planner can weigh; the
  agent's own review covers them.
- A Roth IRA contribution names one account; when no single account has room for it, it is held
  rather than split across accounts.
- Held suggestions are visible to the agent (`find_misallocations`) and in the audit trail, not
  yet on the owner's pages.
- Paycheck amounts are the usual net paycheck as seen landing; a raise or a bonus check isn't
  planned around.

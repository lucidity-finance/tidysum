# 0014: Actions stay current after they're approved

Date: 2026-12-02
Status: accepted (the owner, 2026-12-02: "i feel like the action items should be refreshed
regularly and checked to see whether they still apply or need to be altered").

## Context

The detectors rerun after every sync and every hour, and an action still waiting for the owner
already followed its finding's latest numbers. An approved one didn't: once the owner said yes,
its steps stayed as they were until an agent carried them out, however much the data had moved,
and it stayed approved even when what it fixed had gone away. The one exception was the 401(k)
contribution percent, after an approved "raise to 43%" turned out to rest on a year-to-date total
recorded before two paydays, and would have overshot the limit by about $2,130 (the right number
was 29%). The same thing can happen to any action: a balance to move, a card to apply for that
left the catalog, an IRA amount for a year whose room changed.

## Decision

1. **Every approved action follows its finding, by how much changed.** On each pass, what the
   owner approved is compared with what its finding asks for now (`numbersChange`), for every
   approved action no agent is part way through. Tidysum keeps the finding each action was drawn
   from when the owner was last asked (`proposal.drafted_from`: its action, inputs and accounts)
   and redraws the approved steps from it with today's code, so a step a newer version of
   Tidysum words differently is not a change, and each comparison is with what was approved, not
   with the last quiet refresh (no creeping up a tenth at a time). An action approved before
   there was `drafted_from` is compared with its own steps: where they hold the same numbers as
   today's (amounts within the noise, every percent, year and count equal), the difference is
   taken for wording and it adopts today's finding; otherwise the rules below apply.
   - Amounts within 5% of the approved ones count as the same: a balance moves a little with
     every sync, and the steps say "about". The yearly value, the reason and the days follow
     quietly.
   - Amounts that moved more, but none of them up by more than 10%, are still what the owner
     approved: the steps follow and the approval holds, with a `proposal.refreshed` audit event.
   - Anything else is not something the owner said yes to: a different percent, year, fund,
     product or account, a step added or removed, or an amount up by more than 10%. The action
     goes back to them with the new numbers (`proposal.revised`) and its card says it needs their
     yes again. Before this, only the 401(k) percent did.
2. **What went away is withdrawn, approved or not.** When a finding is dismissed, or the data has
   withdrawn it for at least a day, its approved actions no agent is part way through are
   withdrawn too (`proposal.withdrawn`). The day keeps a finding that flickers (a balance just
   under the line for a night) from costing the owner a fresh approval.
3. **A run in progress is left alone.** Steps an agent has already done were for the approved
   numbers, so an action with a step done, or one an agent is working on or waiting on the owner
   for, keeps what was approved. A run an agent stopped before doing any step doesn't count: once
   the action goes back to the owner, Tidysum notes `action.revised`, which voids that run, so the
   daily run picks it up again once it is approved; a new approval also gives it fresh hand-overs
   (decision 0006, item 8).
4. **The agent checks what an action rests on, every time it starts one.** Some figures only an
   agent can see: a 401(k) year-to-date total, an IRA year, a balance at a bank no connection
   reaches. Tidysum can only recompute from what was last recorded, so a new rule (`AGENT_RULES`,
   the skill) has the agent compare the figures in the steps and the finding with the site before
   the first step and on every resume. If one changed, it records the fresh figure where Tidysum
   keeps it and calls `stop_action` with what changed; within the hour the pass above redoes the
   action, and sends it back to the owner if what it does changed.

## Not chosen

- **Asking again on any change.** Balances change with every sync, so the owner would re-approve
  the same "move about $10,000" every few days. Small amount moves down or slightly up are still
  what they agreed to; the agent never moves more than the steps say.
- **Changing an action under a running agent.** Its done steps would no longer match the steps it
  reports against. The agent's own check before each run catches a change there.
- **Rechecking agents' own free-text proposals in code.** Tidysum can't recompute steps an agent
  wrote. They are withdrawn with their finding (item 2), and the agent's check (item 4) covers
  their numbers.

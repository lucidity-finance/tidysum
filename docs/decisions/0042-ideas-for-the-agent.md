# 0042: Ideas the agent weighs like an adviser

Date: 2026-12-14
Status: accepted (an early user asked why Tidysum never suggested a better account it was already
showing, since it is meant to act like a financial adviser that suggests things to approve)

## Context

Tidysum is meant to be the owner's adviser: the agent reviews everything daily and suggests what to
do, and the owner only approves. In practice nothing new reached the Actions page unless one of the
fixed detectors turned it into an action by itself. Three things kept good ideas away:

- **The owner's pick was permanent.** Once the owner picked a savings product for their spare cash,
  `compareProducts` offered nothing in its place (`holds_choice`). That stopped a wrong "move it to
  another bank" right after the owner chose, but it also hid every better account that came later.
  The Cash page listed them under Better options, and that list is by design not a finding or an
  action (src/products/watching.ts). On the owner's data a newer cash account would add tens of
  dollars a year with the paycheck there, and it could never become a suggestion.
- **Nobody was asked to look.** The daily check-in (src/actions/schedule.ts `agentPrompt`) was
  upkeep: order the waiting actions, check the pages, review repeating charges, go through the
  owner's notes, carry out what's approved, then "Do nothing else". The agent had `create_proposal`
  but was never asked to look for something better, and it can't express "open an account" with it.
- **Held findings were invisible.** The planner (decision 0030) holds back findings that clash with
  something under way. They do come back by themselves once the clash is gone (the ledger reopens
  a withdrawn finding the next time it is found and not held), but in the meantime only
  `find_misallocations` mentioned them.

## Decision

**Tidysum lists what it sees but doesn't suggest by itself, and the agent weighs each at every
check-in: suggest it, or pass for now with why.** Tidysum keeps the numbers and the steps; the agent
brings the judgment (the owner's instructions, timing, a bonus under way). (src/ideas/)

- **Ideas** (`list_ideas`): every catalog cash account the owner doesn't have that adds at least
  $50 a year on the bank cash that stays in the bank (the same pool and prices as the Cash page's
  Better options), even beside the owner's pick. A conditional rate counts only where the paycheck
  alone meets it (`direct_deposit_enough`); otherwise the plain rate. Each idea carries why Tidysum
  didn't make it an action (the pick, a paycheck move), its catches (a sign-up bonus under way, an
  old rate, who can open it), where the cash would come from and the steps an action would have.
  Products an open `deposit_rate` finding already moves cash to are left out. `held` lists the
  planner's held findings with why, so the agent can tell the owner; it never suggests those.
- **Moving the paycheck moves the whole account.** When the idea's rate needs the paycheck and
  the owner's pick has a rate that needs it too, the pick loses that rate once the paycheck leaves:
  the steps move its bills first, then everything in it (all but what its job keeps), and what it
  keeps is priced at the pick's plain rate and taken off the idea's value, with a catch saying so.
  A few dollars in another account (under $50) get no move of their own.
- **The planner weighs it** (decision 0030). An idea action claims an account opened at the
  provider (none once the owner already banks there) and, when it moves the paycheck, the
  paycheck from its first day on: as much as the rate needs when the catalog names a minimum
  (`direct_deposit_min`, such as X Money's $1,000), else the whole paycheck (`ideaClaims` in
  src/plan/plan.ts). So an approved one holds back a bonus that would need more of the paycheck
  than is left, and a waiting one is weighed first, like other agent changes. `list_ideas` gives
  each idea's `fits` (null, or why it wouldn't fit now: held back itself, or pushing aside
  something already waiting for the owner) and `fits_from`, the first day it would. `suggest_idea`
  refuses one that doesn't fit from its `not_before` on and names that day.
- **The owner's pick holds until it is beaten by a clear margin** ($50 a year). Then the idea
  reaches the agent once, and an action for it says it replaces the pick, so "no thanks" keeps it.
  `compareProducts` itself is unchanged: Tidysum's own findings still never move cash away from the
  pick or move a paycheck.
- **Suggest** (`suggest_idea`): an action on the Actions page with Tidysum's own title, steps and
  yearly value, the agent's one-sentence reason beside them, and an optional `not_before` (wait for
  a bonus to pay). Category cash, carried out by the agent once approved, like any other.
- **Pass** (`pass_on_idea`): audit event `idea.passed` with the reason and a revisit day (default
  90 days, at most a year), only for an idea that is the agent's to weigh (not one waiting, done or
  turned down by the owner). Reasons are checked like every agent note (no codes or account
  numbers). The Cash page shows the reason beside the option ("Your agent: not now.
  ... It looks again ..."), and the Agent page's history shows the pass.
- **When an idea comes back:** a pass on its revisit day, or sooner once the idea is worth $50 a
  year more than when it was passed; the owner's "no thanks" to a suggested idea stands for a year
  unless it grows that much.
- **The check-in asks for it:** a new step 4 in `agentPrompt` (and the actions skill): call
  `list_ideas`, weigh each `to_decide` idea against the owner's instructions, notes, actions and
  bonuses, suggest (one account switch at a time, only where it fits) or pass, and say what it did
  in the summary. An idea action's text leaves out sign-up bonuses: those stay on the Bonuses page.

## Not chosen

- **Turning ideas into actions automatically.** The detectors stay strict on purpose: an early user
  had too many wrong cards before (decision 0030), and an account switch that moves the paycheck
  depends on things only the owner's agent knows (a bonus under way, what the owner said in chat).
- **Letting the agent write its own steps.** Ideas carry Tidysum's steps and value, so an agent's
  suggestion can't invent numbers; the agent's words are only the reason.
- **Redrawing a waiting idea action.** An action suggested from an idea keeps the numbers it was
  suggested with; nothing withdraws it if the idea goes away (no finding backs it). The agent
  checks the figures before carrying any action out and stops one whose numbers changed, and each
  check-in looks the list over. Redrawing or withdrawing them by themselves is left for later.
- **More kinds of ideas.** Cash accounts first, since that is where the owner saw the gap. Cards,
  workplace plans and the rest can add their own entries to the same list later.

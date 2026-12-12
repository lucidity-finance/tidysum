# 0029: Welcome bonuses

Date: 2026-12-04
Status: accepted (the owner: "should part of tidysum be opening accounts that make sense to get
welcome bonus and get free money agentically?", then "yes, we want to present the best deals for
consumers to maximize the amount of free money they get" and "list any downsides to make
everything super transparent to them")

## Context

Banks, brokerages and card issuers pay new customers to open an account and use it: $250 to $500
for routing a paycheck to a checking account for a couple of months, $150 to $1,000 for moving
money to a brokerage, $200 to $750 for putting a few months of normal spending on a new card. For
most people one of these beats a year of extra interest on their savings. Doing it well is fiddly:
what counts as a direct deposit, who is still a "new" customer, how long to keep the account, the
monthly fee, the tax, the credit check, and closing it afterwards. That is work an agent can carry,
and Tidysum already knows the paychecks, the card spending and the spare cash it needs.

Card comparisons left welcome bonuses out on purpose (decision 0002's audit): they are one-time,
and counting them in a card's yearly value would overstate it. They are now priced on their own,
once, and never mixed into a card's yearly rewards.

## Decision

- **A catalog of offers**, `catalog/welcome-bonuses.json`, like the other catalogs: every number
  from the provider's own offer page (`source_url`, `verified_on`). Each offer has its tiers, its
  requirement (direct deposits, a deposit, or card spend, within a window), when it pays, how long
  to keep the account, fees, whether it is taxed, who counts as new (`new_to`, `lookback_months`),
  the states it is open to, the check opening it runs (ChexSystems or a hard credit pull) and the
  last day to open it. What forum readers report (Doctor of Credit, r/churning and similar: what
  counts as a direct deposit, issuer rules like Chase's 5/24) sits apart in `community`, shown as
  theirs with its link, and never changes a number. No offer pays Tidysum, and nothing ranks by a
  referral (decision 0002, principle 5).
- **Priced after tax and every cost, once** (`src/bonuses/find.ts`): the bonus less income tax at
  the owner's marginal rate (from their recorded workplace plan, else an assumed 22%, said so),
  monthly fees the requirement doesn't waive, a card's first-year fee, and the rewards given up by
  putting spending on the new card instead of the best one held. Card bonuses earned by spending
  are treated as a rebate and not taxed. The finding's `annual_cost` is that net, received within
  the year, and its inputs say `one_time`, so the page reads "once", not "a year".
- **Only what fits the owner's own money.** Bank bonuses ride on paychecks the owner already gets:
  the paycheck pattern Tidysum sees landing (or the recorded salary) must reach a tier inside the
  window, and only the part of each paycheck the bonus needs is split off, so the main bank keeps
  getting its direct deposit. Card bonuses need the minimum spend from the last year's card-payable
  spending, nothing extra, and none for a money style that avoids credit cards. Brokerage bonuses
  use only cash above the buffer and only for users with investing enabled. An owner who already
  has the account (by `new_to`), had it before (recorded), or lives outside its states is told why.
- **Paced and never in the way.** A bonus under way keeps the paychecks it needs: no new direct
  deposit bonus starts until its requirement is met. At most two bank bonuses run at once and their
  splits must fit one paycheck; cards and brokerage bonuses go one at a time. An offer that can't
  start before it ends says so. When the pay schedule is known, each bank bonus names the paycheck
  it splits and the day to open the account by (a week before it), and two bonuses never split the
  same paycheck; only when the next free one comes after an offer ends do two share one.
- **Every downside, plainly.** Each offer lists the credit or ChexSystems check, the tax in
  dollars, fees, how long to keep it open, early-close fees and clawbacks, who isn't eligible, the
  payroll changes or money moved, rewards given up, and that the provider can deny or end it. The
  agent's instructions say to show the downsides with the value every time.
- **Findings and actions.** Bonuses under way and the next ones to do (starting within 30 days)
  are findings (`welcome_bonus:<offer>`, category cash, card or securities) and drafted actions:
  the agent opens the account or fills the application, the owner does identity checks and presses
  submit, the agent splits the paycheck, sweeps deposits back, undoes the split, checks the payout
  and, after the keep-open day, moves the money back and closes the account with the owner's OK.
  The rest wait on the Bonuses page.
- **Following each bonus**: table `bonus_claim` (started, met, paid, forfeited, closed, and
  `had_before` for accounts the owner had), written by the owner (`tidysum bonus record`) or the
  agent (`record_bonus`, always marked as the agent's). Tidysum watches the bonus account for
  paychecks, and every account at the provider for the payout: a credit named as a bonus, else a
  hint for a bank bonus, for the agent to confirm (a credit of about a tier's amount that isn't a
  paycheck or a transfer, or a bank balance that rose by about that much with no transaction of
  that size beside it, which is the only sign a link that shares balances alone gives).
  `todays_work` lists the bonuses that need the agent: a payout seen or hinted, the requirement's last two weeks and the payout window (every few days, counted from
  the last time the agent recorded the bonus), a late payout, an account that can be wound down.
  A hint covers only what happened after the bonus was last recorded, so one the agent looked
  into doesn't come back. A card bonus is looked for on the card alone, and accounts another bonus
  is followed on are left out. The agent finds out on the provider's own site and asks the owner
  only when it can't get in: the owner never has to report a bonus. Recording a bonus as paid ends
  every hold on that account's cash and paycheck, unless the offer has a keep-open term or one was
  recorded by hand (the paid-by day it held to before no longer means anything). A paid bonus
  resolves the finding as acted on, with the amount paid, after the same tax and costs, as its
  realized value. The owner's US state lives in `bonus_profile` (`tidysum bonus state`, or the
  agent's `set_home_state`, which can't override the owner's); when neither set it, it's the state
  where most of the last six months' in-person purchases happened (`transaction.region`, from the
  bank feed's location), if one clearly stands out.
- **Existing customers**: a bank or brokerage bonus is never offered where the owner already has
  a bank or brokerage account (a credit card from that bank doesn't count). Some banks show only
  balances through the bank feed, so paychecks landing there can't be relied on to tell. A bonus
  the owner is already working on is recorded as a claim and shows as in progress, and other bank
  bonuses wait until its requirement is met, so its paychecks aren't split elsewhere.
- **Where it shows**: its own page, **Bonuses** (called Extras
  until 2026-12-12, when the owner asked for the plainer name: it only holds bonuses), a tab
  between Spending and Accounts that shows once there is a bonus plan. An early user (2026-12-04) found
  bonuses noise among the regular actions and wanted sign-up bonuses and similar optional
  "gaming the system" plays on a page of their own; later plays of that kind (card churning, say)
  go there too. Under the page title, one line says what the ones that fit are worth after tax
  (no lead sentence or second heading since 2026-12-12, when the owner found the top unclean), then
  bank, card and brokerage bonuses together, each with what it takes and when, what's left after
  tax and costs, an Approve button while its action waits, its downsides and forum reports one
  fold away, and a fold with the ones that don't fit and why. Bonus actions waiting for approval
  stay out of the main queue, its headline total, the tab badge and Spending's total, and
  Actions doesn't mention them at all (a pointer line there still read as noise, the same early
  user said): the Bonuses tab is how they're found. The actions API, `list_actions` and
  `tidysum actions` keep them in their own `extras` list, never in `queue` or its order. Once
  approved, a bonus's steps show
  under In progress or Scheduled like any other action. Links to a bonus go to `#bonuses` (old
  `#extras` links too). `list_bonuses` gives agents the same plan; `tidysum bonuses` prints it.
- **Kept current** by the weekly catalog research job: it checks each offer's page, adds new
  offers from the providers' pages, and reads forums for new offers and gotchas.

## Not done

- Business accounts, credit union bonuses that need membership, and points valued above their cash
  value (transfers to airlines) are left out.
- Tidysum can't see closed accounts or past bonuses; they are known only as recorded.
- Issuer rules that depend on the owner's whole credit history (Chase 5/24) are shown as forum
  reports, not checked.

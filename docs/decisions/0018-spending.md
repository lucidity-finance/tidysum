# 0018: A Spending page, and repeating charges that cost more than they need to

Date: 2026-12-03
Status: accepted (the owner: "move spending to a different tab and have an analysis of spending
to see if there's things that can be improved or canceled ... subscriptions that can be canceled
or just spending patterns that can be improved. And then cards are their own tab, but maybe they
can refer to the spending tab")

## Context

"Where you spend" was a section at the bottom of the Cards page, framed by card categories and
only there to explain the card advice. Nothing looked at what keeps charging: subscriptions,
bills, prices that crept up, a service paid twice. Those are money in the wrong place like any
other (decision 0003), and the agent-driven model (decision 0006) means the owner's agent, not the
owner, should go through them.

## Decision

- **A Spending tab**, between Investments and Cards. It shows: what fixing its findings would
  keep a year, with the biggest one and its action; **What keeps charging**, subscriptions and
  bills with each one's charge and yearly cost; **Where you spend**, the year by category as
  monthly averages split between cards and bank. The Cards page keeps the card advice and links
  here for the spending behind it. Its own category set (rent, bills, groceries, eating out ...)
  is how people think about spending; the card catalog keeps its reward categories.
- **A category's change** holds the median of its last three full months against the median of
  the same months a year earlier (seasons cancel out), or, until the linked history reaches two
  years, of the nine full months before. The month under way is left out: rent and bills land on
  fixed days, so a few days of a month read as a drop or a spike, and scaling it up assumes even
  spending. Medians keep one big purchase from reading as a trend.
- **Repeating charges are found in code** (`src/spending/spending.ts`): the same payee, by its
  lowercased words, paid about monthly, quarterly or yearly, with a fixed price or billed like a
  bill. Ordinary shopping that happens monthly moves in amount and day, so it isn't one. Nor is
  anything bought in person (Plaid's hair and beauty, food and drink, fuel, rides, stores) or a
  charge that comes whenever rather than on a schedule (its gaps stray more than four days from
  the usual one): a barbershop about monthly at about the same price was listed as an autopay
  (the owner: "who autopays their barbershop??"). The screen check
  `spending.autopays_are_autopays` catches one that slips through.
- **Category "spending"**, with four detectors (`src/spending/findings.ts`):
  - `price_increase`: a fixed price that rose in the last year, priced at the rise times charges
    a year. Rent rises are shown, not found: they come with a lease. The action has the agent ask
    for the old price or a plan that costs no more, checking with the owner before any change.
  - `duplicate_recurring`: one payee charged to two accounts, priced at the cheaper copies.
  - `recurring_cancel` and `recurring_cheaper`: the owner's agent judged a charge not worth it,
    or worth less. Whether someone still uses a subscription isn't in the transactions, so it is
    a judgment, made where judgment lives: the agent's daily check-in reviews each charge it
    hasn't seen, or whose price moved (`get_spending`, `review_recurring`, table
    `recurring_review`, written by the proposer role, always as the agent's; an owner-written
    review is never overwritten). A fresh keep also quiets a price rise.
- Each becomes an action like any other: the owner approves, the agent cancels or negotiates on
  the provider's own site, and a later sync confirms it (the charge stopped, got cheaper or moved
  to one account).

## Not chosen

- Pricing "spend less on eating out" as a finding. A change in a category is shown on the page,
  but no action can carry out a habit, and a dollar figure for it would be a guess.
- A bank-fee detector: maintenance and overdraft fees are already priced by `deposit_rate`.
- The owner marking charges keep or cancel on the page. The agent proposes; the owner approves
  or says no on the action, which keeps one way to decide each thing.

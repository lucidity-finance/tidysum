# 0021: One picture of your money

Date: 2026-12-03
Status: accepted (the owner: "why doesn't the investments page consider the cash page when
determining current allocation and target allocation?", then "like everything across this tool
should be unified actually", "it's a holistic look at everything")

## Context

Each page had grown its own sums. Investments counted only investment accounts, so checking and
savings never showed in the mix however much sat there. The Cash page priced each account on its
90-day average balance, while the policy check the agent reads (`check_policy`) compared today's
balance with the buffer, so on the same day one could say there was cash above the buffer and the
other that there wasn't. The policy engine's allocation check measured the buckets with its own loop next
to the report's, and the spare-cash finding summed the balances a third time.

## Decision

- **One cash position** (`src/policy/cash.ts`): which accounts are cash, what they hold today and
  on average over 90 days (`src/policy/balances.ts`, the average the Cash page shows), the buffer,
  and the cash above it. Above the buffer means above it both today and on average: a paycheck
  that landed yesterday is about to pay bills, and an average that was just spent isn't there to
  move. Short of the buffer is the same the other way round. The buffer check, the extra-payment
  check, the spare-cash finding, the Cash page and the mix all read it.
- **The buffer stays out of the mix, cash above it is in**, the way an adviser counts a client's
  money: the emergency fund isn't an investment, and money above it is the portfolio's cash.
  `investableHoldings` adds it as one holding of class `cash` ("Bank cash above your buffer"), so
  the mix, the new-money split, the research sleeve's cap, drift pricing and every action built on
  them see it. It lands in the bucket that holds cash (`bonds_and_cash`), next to brokerage cash,
  money market funds and bonds or Treasuries entered by hand. A target with no cash bucket counts
  no bank cash.
- **One mix measurement** (`measureMix` in `src/portfolio/allocation.ts`): the allocation report
  and the policy engine's allocation check both read it, so `get_allocation`, `check_policy`, the
  Investments page and the actions give the same percentages.
- **Both pages say so.** Investments says the buffer stays outside the mix and how much of the mix
  is bank cash above it (a percent, an amount only with amounts on). Cash says the buffer stays
  there and what above it counts in the mix. `get_allocation` carries `bank_cash`.
- **The buffer's months of spending are the Spending page's spending** (`readMonthlySpending` in
  `src/spending/spending.ts`, added the same day at the owner's request): cards and bank accounts,
  refunds netted, transfers, income and fees left out, over the last three full months, plus
  payments on loans other than cards, which the Spending page leaves out because they aren't
  spending but an emergency still has to cover. Before, the buffer counted every dollar that left
  any account and didn't net refunds, so it ran higher than the spending the owner could see.

## Not unified, on purpose

- **Proposal limits use today's balance only**: an approved move can't take money that isn't there
  today, whatever the average says.
- **Yearly interest on the Cash page uses the 90-day average**, not today's balance, so a paycheck
  that just landed doesn't inflate it. The page shows today's balance and the average beside it.

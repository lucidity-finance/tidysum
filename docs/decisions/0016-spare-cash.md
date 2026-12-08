# 0016: Cash above the buffer goes where it earns most

Date: 2026-12-03
Status: accepted (the owner, 2026-12-03, looking at "SoFi Savings, your pick, pays 3.30%" next to
a Treasury bill fund paying about 4.22%: "shouldn't that recommend i move the cash somewhere
paying even more? there are better options for parking money").

## Context

`deposit_rate` compares each bank account with the savings products in the catalog, and once the
owner picks a bank for their spare cash it stops offering others (the pick is theirs). It prices
the whole balance at that bank's rate. But a bank is only the best home for the money that needs
a bank: the buffer, which has to be there the same day and is FDIC insured. Money above the
buffer doesn't need either, and a Treasury bill fund in a brokerage pays about the 3-month bill
yield less a small fee, which is usually more than any savings account (4.22% against 3.30% when
this was written). `brokerage_cash` already priced idle cash inside a brokerage against that fund;
nothing priced idle cash in the bank above the buffer the same way, and `not_covered` said so.

## Decision

1. **The buffer stays in the bank; what's above it is priced against a Treasury bill fund.** A new
   detector, `spare_cash` (src/portfolio/spareCash.ts), takes the cash accounts' 90-day average
   balances (a paycheck that landed yesterday isn't spare), less the policy's buffer. Above the
   tolerance, that money is priced at the market's Treasury bill fund (SGOV in the US, the same
   fund and yardstick `brokerage_cash` uses), less its fee, over what it would earn in the bank.
2. **It is the step after `deposit_rate`, never on top of it.** The bank rate it starts from is
   each account's rate once `deposit_rate`'s move is made (to the owner's pick, or the best
   bank). So 0% in checking → 3.30% at the pick is `deposit_rate`'s; 3.30% → 4.22% on the part
   above the buffer is `spare_cash`'s. Nothing is counted twice. The money is taken from what
   earns least after those moves, and money in a bank that already pays the fund's yield stays.
3. **Owner picks still hold.** The pick is where the buffer lives (the action says so); no other
   bank is offered for it.
4. **Investment advice, so only with investing enabled.** A fund is a security (decision 0002).
   Without investing, `deposit_rate` alone prices the cash, as before.
5. **New money, when there is a target mix.** With an allocation in the policy, the action moves
   the money to the owner's biggest taxable brokerage account and invests it the way the
   new-money action splits each paycheck, keeping in the fund only what should stay cash, like
   `brokerage_cash`. It is still priced at the fund's yield, never at a forecast of stocks. With
   no taxable brokerage linked, the first step is opening one.
   Since 2026-12-08 (owner: "the investing stuff should be an action ... it shouldn't be
   automatic") the action only moves the money and says not to invest it. Once the cash lands,
   the broker's uninvested cash is a `brokerage_cash` finding with its own action, invested only
   after the owner approves that one.
6. **Debt comes first.** When an `extra_payment` finding claims the spare cash, `spare_cash`
   doesn't run.
7. **The trade-offs are stated where the owner decides**: the fund sells in market hours and the
   money reaches the bank a business day or two later; it holds Treasury bills, so its price
   barely moves, but it isn't FDIC insured; its income is free of state income tax.

## Consequences

- The Cash page's headline adds this step to what the cash could earn, with one sentence under
  the bank move and a link to its action.
- A finding that goes away counts as acted on when the cash above the buffer fell below half of
  what it was (`holdings.spare_cash`); otherwise the rates moved and it is withdrawn.
- Promotional boosts stay out, as for `deposit_rate`: an owner whose bank pays a temporary boost
  above the fund's yield sees a gain that only starts when the boost ends.

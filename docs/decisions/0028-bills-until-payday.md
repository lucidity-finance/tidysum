# 0028: A cash buffer of the bills until payday, plus a margin

Date: 2026-12-04
Status: accepted (the owner: "cash in my actual bank account should only cover expected autopays
and then maybe another $1000 or something")

## Context

The cash buffer was a fixed amount or months of spending (three for "Adviser standard"). That is
the classic emergency fund, and it suits someone whose only reserve is the bank. An owner with a
deeper reserve elsewhere (Treasuries, I bonds, a brokerage's cash fund) and money to invest wants
the bank to hold only what is about to leave it, so the rest can be invested.

Months of spending was also measured the careful way, above the buffer both today and on its
90-day average, so a paycheck that had just landed wasn't counted as spare while its bills were
still to come. With a small buffer that rule held a paycheck's leftover back for months.

## Decision

- **A third buffer rule**, `{ "bills_until_payday": true, "plus": "1000.00" }`: the bills paid
  from the cash accounts from today through the next payday, plus a margin for anything else.
  The bills are the Spending page's autopays and bills paid by hand, each on its next date, from
  the account it's paid from next (so a move to a bank that shares no transactions still counts),
  and every card statement falling due by then (what's still owed on it, or what's on the card
  now when its known due date has passed). A card's payment the bank shows is left out when the
  card is linked, since its statement says what's due. Autopays charged to a card are left out:
  the card's statement pays them.
- **The next payday** comes from a recorded workplace plan's pay schedule, else from paychecks
  seen landing in a bank account (Plaid's `INCOME_WAGES`, the payer seen most often, at a steady
  gap), else it isn't known and the buffer covers a month of bills. Within two days of a payday
  the paycheck may already be in (some banks pay early), so the buffer covers the bills after it.
  Bills due after payday wait for the paycheck: an owner who wants a margin for a late paycheck
  sets `late_days` (`tidysum policy buffer bills --late-days <n>`, none by default; it was two days
  until an early user asked why a statement due after payday was held).
- **A payment that already left counts once** (2026-12-23). A bank's balance falls the day an
  autopay goes out and its transaction can come in a day later, so the same dollars were gone from
  the account and still held for the bill. A fall that comes as a bill is due, and that no
  transaction, approved move or rise in another account explains, comes off that bill when it is
  the bill's amount, or its charge is pending, or nothing but bills leaves that account
  (`src/policy/billsLeft.ts`). Anything less sure stays held: a day too long beats a bill short.
- **Measured against today's balance alone.** The buffer already holds the dated bills a fresh
  paycheck is about to pay, which is what the 90-day average stood in for. Above the buffer is
  `today - buffer`; short is `buffer - today`. The Cash page, the investment mix, `spare_cash`
  and `check_policy` all read it from `cashPosition`, so they agree. `spare_cash` takes from what
  each account holds today too (less any floor its job keeps), not its 90-day average.
- **One move per dollar.** Spare cash goes straight from the account it sits in to the fund, so
  it is priced from what it earns there now, and the bank move deposit_rate would suggest covers
  only what stays behind (`withSpareCash`, used by deposit_rate, the Cash page, `compare_products`
  and the screen checks). Before, the same Chase dollars were headed to SoFi and to the brokerage
  at once. If the owner dismisses the spare-cash move, the bank moves stand on their own again.
- **Where spare cash goes**: the brokerage account the owner picked (`cash.spare_cash_to`, set
  with `tidysum policy spare-to <account_id>`), else the biggest taxable one, as before.
- **The owner sets it**: `tidysum policy buffer bills [--plus <amount>]` (or `months <n>`,
  `amount <amount>`) changes only the buffer. A policy filled from a money style keeps its style
  label and shows the buffer as the owner's own change. No style uses this rule.
- The Cash page says what the buffer covers ("the bills due by your Dec 15 paycheck, plus
  $1,000") with a fold listing each bill.

## Not chosen

- **Bills over a whole month regardless of payday.** Simpler, but it keeps half a month's bills
  idle for someone paid twice a month.
- **Per-account buffers.** Bills are paid from one account or another, but money moves between
  the owner's banks in a day; one total keeps the rule explainable.
- **Leaving the average in.** It would keep the paycheck's leftover in the bank, the opposite of
  what this buffer is for.

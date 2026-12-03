# 0021: Autopays, and moving one to another account

Date: 2026-12-03
Status: accepted (the owner: "i want to be able to see all of my autopays so i can easily decide
to switch them to a different account")

## Context

The Spending page listed what keeps charging (decision 0018), but only purchases: what leaves a
bank account on a schedule without buying anything (a card's autopay, a loan, a transfer into
investing) wasn't there, and nothing said which account pays each one or offered to move it.
Moving bills is a real job: a new bank that pays more needs the paycheck and the bills with it,
and an account being emptied must stop paying anything first. Doing it by hand means signing in
to every payee, which is the manual work Tidysum's agent is for.

## Decision

- **One list of autopays** on the Spending page, in place of "What keeps charging": subscriptions,
  bills, card and loan payments, investing. The payments come from the same repeat detection as
  the charges (`repeating` in `src/spending/spending.ts`), over bank-account outflows Plaid
  categorises as `LOAN_PAYMENTS*` or `TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS`, priced like
  bills (their amount moves) and kept out of spending totals and spending findings. Their payee is
  cleaned of the bank's reference ids before it's keyed, so each month's payment is one series.
  Payments under $1 (interest swept around a cash account) aren't autopays.
- **Each row says where it's paid from** and when the next one is due (one cadence after the
  last). Buttons above the list show one account's autopays at a time, so emptying an account
  starts with seeing everything it pays.
- **Changing the account is the owner's yes.** The pick becomes an action, source `owner`,
  approved at once through `approveProposal` (the same check every approval gets), with steps
  for the owner's agent: change the payment method on the payee's own site, stopping for the
  sign-in and any card or account number. Its key, `autopay_switch:<payee key>:<account id>`,
  names the move; no new table. Picking the account it's paid from now takes back a move that
  hasn't been done; picking another replaces it.
- **The agent may suggest a move** (`suggest_autopay_switch`, proposer role): it waits for the
  owner's approval like any suggestion, and a move the owner picked is never second-guessed.
- **Confirmed by the data**: after each sync, a move is confirmed when a charge from that payee
  comes from the new account after the yes, or, once the agent finished, when the old account
  missed the next charge by 15 days (some banks, like SoFi through Plaid, share no transactions).

## Not chosen

- A finding per autopay. Where a bill is paid from isn't money in the wrong place by itself, and a
  finding needs a yearly cost; the owner's own pick is the reason. Where it is (a bill from the
  bank that a card would earn on) `card_usage` already prices it.
- Telling an autopay apart from a payment made by hand each month. The transactions only show
  that it repeats; the agent finds out on the payee's site.
- Moving every autopay off one account in one step. Each payee is its own sign-in, so each move is
  its own action the agent can report on and the owner can take back.

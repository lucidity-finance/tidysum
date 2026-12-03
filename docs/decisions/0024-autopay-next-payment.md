# 0024: Where an autopay's next payment comes from

Date: 2026-12-03
Status: accepted (the owner, on the Autopays list after moving his bills to a new bank: "these
autopays now appear out of date.. maybe we display it as 'last payment from' and then 'next
payment from'?")

## Context

Autopays (decision 0021) said where each is paid from by the account its latest charge came from.
That goes stale the day an autopay moves: the owner's agent moved the bills to a bank that shares
no transactions (only balances), so nothing new ever lands, and the list kept saying the old
checking account. Rent moved to being paid by hand, which the data can't tell either. Once the
old charges age past their cadence, such an autopay would even drop off the list as if it had
stopped.

## Decision

- **Paid by hand isn't an autopay.** A repeating bill the owner pays by hand each time (rent)
  leaves the Autopays list for its own short list under it, "Paid by hand": where it comes from
  and when it was last paid, with no Change button, since there is no autopay to move. (It
  first showed in Autopays as "By hand from SoFi Savings"; the owner: "why is modera rent in
  autopays if it's not an autopay?")
- **Paying off a card isn't a bill.** A card's payment from a bank account shows by its card on
  the Cards page ("Paid off from SoFi Savings", with Change), not among the Spending page's
  autopays; the owner: "i'm just paying off my card balance like my other credit cards..
  shouldn't that be under 'cards'?" It is named by its issuer ("Gemini card payment", never the
  bank's "GEMINI CARDPYMT") and matched to the one held card from that issuer; with two cards
  from one issuer it isn't shown, since the bank's words can't tell which. Agents still get it in
  `get_spending`'s payments.
- **A varying charge's month is its average.** A bill or card payment that moves from charge to
  charge shows its average a month, the figure its yearly cost is priced at, not its latest.
- **Two facts, shown apart.** Each autopay has `next_from`: the account its next payment comes
  from, with its basis. `last_charge` while nothing says it moved, and the row reads as before
  ("From Chase Total Checking"). Once it moved, the row reads "Next from SoFi Savings" with "Last
  paid Nov 6 from Chase Total Checking" beside it, and the account buttons above the list count
  it under its new account.
- **What says it moved.** A move the owner's agent finished (an autopay switch action in `done`,
  basis `switch`), or a record in the new table `autopay_source` made since the latest charge
  (basis `recorded`). Tidysum writes one when it confirms a switch. The owner's agent writes one
  with `record_autopay_source` when it moved an autopay inside a bigger action ("switch the bills
  to SoFi") or the owner told it they pay one by hand (`by_hand`, with the account when known). A record moves no money; it is only what the page says.
- **The data still wins.** A newer charge from another account than the recorded one undoes the
  record. An autopay moved to an account whose charges can't be seen (no transactions lately, or
  paid by hand) stays on the list with its next date rolled forward; one moved to an account that
  shares transactions gets a cadence and a grace to show its first charge there.
- **Reasons follow the move.** A record newer than the agent's review marks that review stale, so
  its reason (which may name the old account) leaves the page and the agent reviews it again in
  its next check-in. Reviews are written to the owner ("you"), one short sentence, with no
  questions in them: questions go in the agent's summary.
- **Who writes it.** `tidysum_proposer` inserts and updates records as the agent's only, and never
  over one marked the owner's; `tidysum_agent` reads them.

## Not done

- No owner control for "I pay it by hand", or to set one up as an autopay again: the owner tells
  their agent, which records it or suggests the switch.

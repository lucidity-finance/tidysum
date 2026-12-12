# 0017: Add and remove cards; linked cards are identified for the owner

Date: 2026-12-03
Status: accepted (the owner: "you should just be able to add a new one and then you see it in the
list and you can remove it but not change it")

## Context

The Cards page listed only linked card accounts, each with a dropdown to say which catalog card
it is, next to the bank's own name for it. It looked busy, a card the owner has at an unlinked
bank couldn't be counted at all, nothing could be removed, and only the owner could say which
card an account is: the agent could only read it. Generic bank names ("CREDIT CARD") also put a
"Which card is it?" question in Your turn.

## Decision

- **Your cards = linked cards + cards added by hand.** **Add card** on the Cards page picks a
  catalog card the owner doesn't have yet (`added_card`). It counts in every card answer (which
  card to use, which new cards would pay for themselves, findings) like a linked card, but has no
  transactions. Each row has a remove button and nothing else: no card is edited in place. A
  wrong one is removed and the right one added.
- **Removing a linked card** (`removed_card`) only stops it counting as one of the owner's cards:
  the bank stays linked and its purchases still count as spending (a removed debit card's
  purchases count as bank spending again). Adding the same card back restores the linked account
  instead of adding an unlinked copy.
- **Linked cards are identified for the owner.** The reported name identifies most. When it
  doesn't, the card counts as 1% back, `todays_work` lists it under `cards_to_identify`, and the
  owner's agent records which card it is with `identify_card` (`card_assignment.set_by`). The page
  says the agent will work it out; Your turn no longer asks the owner.
- **The agent can do everything the owner can** with cards, over MCP: `list_cards` (their cards
  and the catalog), `add_card`, `remove_card`, `identify_card`. The proposer role may write these
  three tables for its own user only, and a restrictive row-level policy makes every row it
  writes say `agent`. Every change is an audit event (`card.added`, `card.restored`,
  `card.removed`, `card.identified`) and shows in the Agent page's history (Everything).
- The CLI matches: `card-add <card_id>`, `card-remove <id>`, `card-set <account_id> <card_id|none>`.
- Cards are only as good as the catalog: a card it doesn't have can't be added until someone adds
  its terms to `catalog/credit-cards.json` from the issuer's own page.

## Consequences

Findings and actions follow a change made on the page at once; a change made by the agent shows
in card answers at once and in findings on Tidysum's next refresh. The localStorage memory of
"it's not on this list" answers is gone with the dropdown.

## Update (2026-12-12): no Add card on the page

The owner asked why the Spending page offered "Add a card you have" when accounts are added on
the Accounts page: two ways in for a card read as duplication. The page no longer has it (and
`/api/cards/add` is gone): cards come in through Accounts, and a card no bank link can show is
added by the owner's agent with `add_card` (or `card-add` from a terminal), which also brings back
a linked card the owner removed. Removing a card on the page is unchanged.

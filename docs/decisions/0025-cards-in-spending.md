# 0025: Cards is a section of Spending

Date: 2026-12-03
Status: accepted (the owner, after card payoffs moved by their cards: "i guess there's some
overlap between spending and cards. not sure if those two sections need to be integrated..",
then "doesn't that make sense?")

## Context

Spending (decision 0018) and Cards both sliced the same year of purchases. Spending showed where
the money goes and a cards-versus-bank bar per category; Cards repeated the total on cards, the
rewards, and linked back to Spending for the categories its advice rested on. A card's payoff
(decision 0024) belonged to both: it leaves a bank account like an autopay, and it is about one
card. Tidysum is meant to be one picture of the owner's money, not pages that each count it.

## Decision

- **One page.** The Cards tab is gone. The Spending page reads top to bottom as what the money
  goes to (Autopays, Paid by hand, Where you spend) and then how it's paid: **Paying with the
  right card**. `#cards` links (finding buttons, old bookmarks) open Spending at that section.
- **One headline.** The summary's "You could keep about $X more a year" sums the open spending
  and card findings, the same ones the Actions page counts, and leads with the biggest of
  either kind. It names what the cards earn back now in its second line; the old Cards summary
  and its "Spent on cards" figure are gone, since Where you spend already splits every category
  between cards and bank. (Replaced 2026-12-11, decision 0027: each half of the page, Your
  spending and Your cards, has its own You could keep.)
- **Which card where.** Each card in the section says what to use it for: the spending it earns
  the most on among the cards held, biggest first, with its rate ("Use it for Groceries 5% ·
  Everything else 1.5%"). `compare_cards` and `GET /api/cards` carry it as `use_for` on each
  held card, from the same allocation the rewards are priced with.
- **Paid off from.** A card's payoff (decision 0024) stays on its row, with Change.
- **Your cards, then new ones.** The owner's cards sit under their own small head, "Your cards"
  with their count (and Add card, until 2026-12-12: see decision 0017), so they never read as suggestions (the owner: "it's not clear
  that those are my cards"). **New cards that would pay you more** follow the owner's cards, each with a link to its action when
  one is waiting. Other card findings (bills paid from the bank, foreign fees) show as one line
  each above the cards, unless the summary already leads with it. Interest charged shows first.
- The no-referral disclosure shows under Spending now that it ranks cards.

Decision 0027 folds each section to one line and moves card findings to the page's top.

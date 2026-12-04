# 0027: The Spending page folds to what needs you

Date: 2026-12-04
Status: accepted (the owner: "i feel like the spending page has a lot on it and you can't really
review it elegantly ... maybe make sections collapsible or something? or split out into different
pages?", then "yes" to keeping one page that folds)

## Context

Once Cards became a section of Spending (decision 0025), the page held autopays, bills paid by
hand, a year of categories, the owner's cards and card suggestions, each fully drawn. Reviewing
it meant scrolling past everything to find the few things that wanted a decision. Splitting it
into pages again would undo the one picture 0025 made.

## Decision

- **The top says what you could save, and the moves that get you there.** Under "You could keep
  about $X more a year", each open spending and card finding is one line, biggest first: what to
  do, what it's worth a year, and where its action stands ("Waiting for your approval"). Each
  links to Actions. Past five, one line counts the rest. Card findings no longer repeat as
  lines in the card section.
- **Every section folds to one line with its headline**: Autopays ("9 autopays · $55,639 a
  year"), Paid by hand, Where you spend ("About $4,607 a month", and how many categories moved),
  Your cards ("2 cards · $404 a year back"), New cards that would pay you more ("Best adds $203 a
  year").
- **A section opens by itself only when something in it needs the owner**: a finding with no
  action yet or one waiting for approval, an autopay move the agent suggests, interest charged on
  a card, no cards at all, or a new card whose action waits for approval. Everything else stays
  folded. Opening or closing one is remembered while the page is open; `#cards` opens Your cards.

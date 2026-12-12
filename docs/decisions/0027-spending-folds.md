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

## Update (2026-12-11)

The owner, on the folded page: "why are cards split between three sections here? i feel like my
cards and their limits should be in one spot", and of Autopays and Paid by hand: "maybe this can
be consolidated into like recurring payments". So:

- **Recurring payments** is one section for autopays and bills paid by hand ("2 autopays, 1 paid
  by hand · $13,177 a year"). Each row says "Autopay" or "Paid by hand"; only an autopay has
  **Change**. A by-hand bill sits in the Bills group.
- **Cards** is one section for your cards, their credit and new cards. Each card's row ends on its
  limit and how much of it you use (decision 0034), cards only your credit report shows follow
  yours, one quiet line says what the report adds (with the action that reads it, while one is
  open), then **Cards that would pay you more** under a small head. The headline joins them ("4 cards · $324 a year back · best new card adds $122").
  It opens by itself for anything either old section opened for. `#cards` and `#credit` open
  it.

Later the same day, of the strip of figures at the top: "the spending part at the top relates to
where you spend and then recurring is a part of that. the card thing is a separate thing." So the
page is two halves, each with its own heading, figure and moves (since 2026-12-12 only Your
cards has a heading, see below):

- **Your spending**: You spend $X a month, You could keep (spending findings only) with their
  moves, then Where you spend ("Most on rent and groceries") and Recurring payments.
- **Your cards**: Your cards earn back $X a year, You could keep (card findings only) with their
  moves, then your card list (no Add row since 2026-12-12, see decision 0017), the credit line, and
  **Cards that would pay you more** under it (open since 2026-12-12, see below).
- **One head, not two** (2026-12-12). The owner asked whether the page needs both "Spending" and
  "Your spending": it doesn't. The first half starts right under the page title with its figures;
  only Your cards has a head. When a half has nothing to keep, a quiet line with a check ("Your
  spending looks right") stands where a big grey "Nothing more" used to.

## Update (2026-12-12)

The owner, looking at a bare "Cards that would pay you more" heading: "why isn't it expanded?".
The fold was closed, and its summary sat at the far right of the row, out of sight. So:

- **Cards that would pay you more shows open** whenever a card Tidysum knows would add at least a
  dollar a year. The owner can still fold it. One quiet line says each figure is that card on its
  own, so the figures don't add up.
- **With none, the section isn't there**, and the Your cards figure says "Your cards are the right
  ones". It no longer says that beside a list of cards that would pay more.
- **The list follows the owner's choices** like the findings do: a style that steers away from
  credit cards shows no list, and with crypto left out a crypto-reward card earns nothing.

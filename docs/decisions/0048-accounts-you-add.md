# 0048: Any account can be added in the app, and files fill in linked ones

Date: 2027-01-02
Status: accepted, but your agent does the adding now, not a form
([0051](0051-your-agent-adds-accounts.md)) (people expected to add any account in the app)

## Context

Accounts came in through a link, or from a terminal: `import-csv` for transactions and
`manual-holding` for an investment. The page had no way to add a bank Plaid can't reach, a 401(k), a
loan or a house. What the terminal took was also thin. A balance was saved as today's however old it
was, a loan had no rate or payment, a 401(k) without holdings stayed out of the mix, and a card's
older history could only become a second account, with every overlapping purchase counted twice.

## Decision

1. **One button, Add accounts.** It offers the links first, because they stay current, and "Add one
   yourself" last. That takes what the account is, its balance and the day it's from. The rest is
   optional and depends on the kind: a file of transactions, a loan's rate, payment and due date,
   the rate savings pay, or what an investment account holds. (src/addedAccounts.ts)
2. **Same tables as linked accounts.** An added account sits under an item with source `csv` and no
   login, with Plaid's types and subtypes, so every page and check counts it with no special case.
   Homes, vehicles and life insurance use Plaid's `other` type: part of net worth, never of cash or
   the investment mix.
3. **A balance has a day.** It's saved on the day the owner gives, or the file's. After 45 days the
   account is listed as out of date. An added account never reads as synced.
4. **What isn't known isn't guessed.** Savings added without a rate are left out of rate
   comparisons rather than taken to earn nothing. A fund whose ticker and name don't say what it
   is needs the owner to. Holdings must add up to the balance.
5. **Holdings live in `manual_holding`, tied to the account.** On a shared server `security` is the
   same for everyone and people can't write to it. One subquery (src/portfolio/held.ts) joins both
   kinds. A new balance moves the holdings in proportion.
6. **The file says what it is.** The reader works out the separator, columns, date order, decimal
   comma and which way money went, and the page shows a few rows and the totals before anything is
   saved, with one button to swap in and out. (src/ingest/statement.ts)
7. **On a linked account the link wins.** Rows from before its first day are added. After that, a row
   with the same amount within 5 days, matched one to one, is already there. Any other row is left
   out unless the owner ticks a box. If the link later sends a transaction the file brought, the
   file's copy is dropped. A file never changes a linked account's balance.

## Consequences

- Nothing updates an added account but the owner, so the page says how old each balance is.
- Agents read these accounts like any other, and can add and update them
  ([decision 0049](0049-three-questions.md)).
- A due date comes round monthly from the day entered; a loan paid on another rhythm shows wrong.

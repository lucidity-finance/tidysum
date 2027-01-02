# 0051: Your agent adds accounts and files; there is no form

Date: 2027-01-02
Status: accepted (replaces the form in [0048](0048-accounts-you-add.md) and
[0049](0049-three-questions.md); their rules on what counts, and how, stay)

## Context

Tidysum's pages show where things stand, and the owner's agent is how things get done. A form for
adding accounts sat badly with that: however few questions it asked, most of it was wrong for most
accounts, while "add my car loan, I owe $9,000" says it all, and an agent asks for what's missing.
An agent could add an account already, but a bank's file of transactions still needed the form or a
terminal.

## Decision

1. **The form goes**, with "Update" and "Add older transactions". What stays on the Accounts page is
   linking a bank, which happens in the bank's own window; removing a bank, linked or not; and what
   each account is for. One line there says what to tell your agent.
2. **`import_transactions` takes a bank's file**, for an account the owner added or a linked one.
   The agent looks at the file and decides which account it's for. Tidysum does what has to come out
   the same every time: it works out the columns, the dates and the signs, skips what an earlier file
   or the link already has, sorts rows into categories, and dates a balance by its own day.
3. **The agent gives the file's location or its text.** On the owner's computer Tidysum opens the
   CSV at that location, because an agent retyping a thousand rows is slow and gets some wrong. Text
   is for everything else: a file dropped into a chat, the hosted service, or rows the agent read
   off a PDF statement. Nothing in the file is hidden from the agent.
4. **One call when all is clear; a question when it isn't.** Nothing is saved when the file doesn't
   say which way money went, or when none of its rows match what a linked account shows for the same
   days (likely the wrong account), or when they are there the other way round. The answer shows the
   first rows as they were read, and the agent settles it. Rows that may be there already in other
   words are left out and listed: ones the link should have but doesn't, and ones another file has
   with the same day and amount, such as a PDF statement the agent typed in before the bank's CSV.
5. **Every import can be taken back** (`undo_import`): its transactions and the balance it brought,
   nothing else.
6. **An agent can also rename and remove an account the owner added** (`update_account`,
   `remove_account`), and replace a balance that was entered wrong. Removing one that an action names
   is left to the owner.
7. **The database sets the limits**, not the tools. On a linked account an agent can add rows marked
   as from a file and delete only those: never what the link sent, its balance or its debts.
8. **Taking data out is never a saving.** A finding whose account was removed, or whose import was
   taken back, is withdrawn, not counted as fixed.

## Consequences

- Someone with no agent connected can link accounts but not add others, except with `import-csv`.
  Tidysum already needs an agent to carry anything out.
- Tidysum opens only files ending in .csv or .tsv, up to 4 MB, and answers with their rows only when
  they read as transactions.
- On a Mac, Tidysum may not be allowed into a folder such as Downloads. It says so, and the agent
  passes the text instead.

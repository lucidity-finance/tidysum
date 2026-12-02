# 0015: Agent instructions and account jobs replace the Plan page

Date: 2026-12-02
Status: accepted (the owner: "the plan section is kind of like a grab bag of various stuff ... We
want them to be categorized and put in the right place.")

## Context

The Plan page held three unrelated things: the money style (decision 0009), the owner's written
plan (Markdown loaded from a file with `tidysum plan set`, read by agents with `get_plan`), and,
inside that plan, a table of each account's job. Connections, where accounts live, was reachable
only through the "Synced 7 hours ago" chip in the corner. The written plan could only change by
editing a file and reloading it, and every deploy reloaded the file over whatever was stored.

Coding agents already have a well-understood answer for "how do I tell my agent how I work":
a free-text file every session reads first (AGENTS.md, CLAUDE.md, a project's instructions).

## Decision

Each piece goes where it belongs, and the Plan page goes away.

- **Agent page (`#agent`): instructions.** The written plan becomes the owner's _instructions for
  their agent_, free Markdown edited on the page, like an AGENTS.md: what the money is for, goals,
  where each dollar goes, rules, how they like to work. Agents read it with `get_instructions`
  (renamed from `get_plan`; the tidysum-actions skill reads it first). The page lays it out in
  folds and Edit turns it into a plain textarea (100,000 characters). `tidysum instructions
  set|show|clear` does the same from a terminal; `plan` still works as the old name. A deploy loads
  `TIDYSUM_PLAN_FILE` only while nothing is stored (`--if-missing`), so the page is the source of
  truth and an edit is never overwritten. The agent connection panel moves here too. Storage stays
  in `financial_plan`.
- **Accounts page (`#accounts`, renamed from Connections): accounts and their jobs.** A tab of its
  own. Each institution lists its accounts, and each account has an optional one-line job in the
  owner's words (`account.job`, at most 200 characters), edited in place. Agents get it in
  `list_accounts`; `tidysum account job <account_id> <text>` sets it. The corner still says how
  fresh the data is, quietly, and the Accounts tab shows a dot when a connection needs the owner.
- **Investments page: money style.** The style sets the target mix, cash buffer and card rules,
  and its main picture is the mix, so it sits under "Your mix". It shows there even for an owner
  with investing turned off.

Old `#plan` and `#connections` links land on Agent and Accounts.

## Consequences

- Nothing structured moved into free text: Tidysum still enforces only the policy. Instructions
  guide agents; they are not checked by the policy engine.
- An owner's existing written plan becomes their instructions unchanged. Its target-mix and
  account-job sections now repeat what the money style and the Accounts page hold, and can be
  deleted from the text once the jobs are filled in.

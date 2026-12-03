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
  (renamed from `get_plan`; the tidysum-actions skill reads it first). The page lays it out like a
  README (headings, lists, quotes, tables; links open only for web and mail addresses), and Edit
  (or a click on the text) turns it into a plain-text textarea (100,000 characters). `tidysum instructions
  set|show|clear` does the same from a terminal; `plan` still works as the old name. A deploy loads
  `TIDYSUM_PLAN_FILE` only while nothing is stored (`--if-missing`), so the page is the source of
  truth and an edit is never overwritten. The agent connection panel moves here too. Storage stays
  in `financial_plan`.
  Since the Agent page was made to read at a glance, the instructions start folded to one line per
  main section (its heading and first line); a section, or Show all, opens the full text there.
- **Accounts page (`#accounts`, renamed from Connections): accounts and their jobs.** A tab of its
  own. Each institution lists its accounts, and each account has a one-line job (`account.job`, at
  most 200 characters). The owner's agent writes them by default: `todays_work` lists accounts
  with none, and `set_account_job` fills them in from the account's data and the instructions,
  and keeps its own current. The owner can rewrite any in place (or `tidysum account job
  <account_id> <text>`); `account.job_by` then says `owner`, and a restrictive row-level policy
  keeps the agent role off it. Clearing one hands it back to the agent. Agents read jobs with
  `list_accounts`. The Accounts tab carries a small light, green while every connection works and
  amber when one needs the owner; the top bar no longer says when things synced, and the
  theme is a quiet icon at its right end that opens System, Light and Dark. System, the default,
  follows the computer.
- **Investments page: money style.** The style sets the target mix, cash buffer and card rules.
  The page tells one story: the target (from the style), what you have now, and how each
  paycheck you invest is split, with a plain reason for each part (below target, capped, or held
  in other accounts per `taxable_new_money`, which the report now names as `new_money.kept_out`).
  The money style sits right under it. It shows there even for an owner
  with investing turned off.

Old `#plan` and `#connections` links land on Agent and Accounts.

## Consequences

- Nothing structured moved into free text: Tidysum still enforces only the policy. Instructions
  guide agents; they are not checked by the policy engine.
- An owner's existing written plan becomes their instructions unchanged. Its target-mix and
  account-job sections now repeat what the money style and the Accounts page hold, and can be
  deleted from the text once the jobs are filled in.

# 0026: The pages stay right without the owner pointing it out

Date: 2026-12-04
Status: accepted (the owner: "i feel like i've often had to prompt you to ensure that things in
the UI are up to date and the data in the different screens is kind of synced and coordinates
holistically. is there a way we can improve our architecture such that i don't need to prompt
you for this stuff but rather the agent reviews stuff")

## Context

In one day the owner had to point out: autopays still showing the account they were paid from
before the agent moved them; the Agent page's history not showing the agent's work; a card's
payoff listed as an autopay, with a month and a year that disagreed; rent, which he pays by hand,
listed as an autopay; bank cash left out of the investment mix; and an action asking him to check
his email himself. Each was fixed once he said so (decisions 0021, 0024, 0025), but nothing would
have caught the next one. The causes were the same three every time:

- **Nobody checked that pages agree.** Each page drew its own numbers, and some of what a row
  shows (which list an autopay is in, what one charge shows as) was decided in the browser, where
  no test or agent sees it.
- **Nobody looked at the pages after a change.** The agent's daily check-in read actions, facts
  and repeating charges, never what the pages said, so a change it made in the owner's browser
  (moving bills to a bank that shares no transactions) could leave a page stale with nothing to
  notice it.
- **Open pages didn't refresh.** Only the Agent page asked for news, and only for its history;
  every other page waited until the owner left the tab for a minute.

## Decision

- **Screen checks** (`src/screens/checks.ts`). One list of named rules over the data the pages
  are drawn from: a repeating payment's charge times its charges a year is its yearly cost; a
  card's payment and a bill paid by hand never sit in Autopays; an autopay a finished move took
  elsewhere says its next payment comes from there; the bank cash on Cash is the bank cash the
  mix counts; the mix and its target each add up to 100%; Done holds only what the owner approved;
  an action whose problem went away over a day ago no longer waits; no action leaves the owner a
  step that only looks something up (an email, a statement, a balance), since their agent does
  those; every amount on an action reads as money ("$9.57", never a bare "9.57"); what the open
  actions take from the bank now fits in the cash above the buffer (a Roth IRA contribution takes
  it first, spare cash the rest); a sale's steps never name a dollar amount its position is no
  longer worth (one asked for the whole position says "all shares", at today's value); every linked connection works and synced in the last three days; the agent's last
  check-in finished. Each problem says, to the owner, what is wrong, which page, and who can fix
  it: the agent with its tools, or a change to Tidysum.
- **They run three ways.** In the tests, on the demo household through the real sync, detectors
  and drafts: a change that makes two pages disagree fails before it is published, which is the
  only gate before the owner's computer runs it. In `serve`, after every sync and every hour, on
  the owner's real data: a `screens.checked` audit event records each problem when it starts and
  when it clears, and the Agent page's history shows both ("Tidysum found a page getting
  something wrong"). And for the agent, below. `tidysum screens` runs them on demand.
- **The page decides less.** What a row shows that a check needs is worked out on the server:
  each repeating payment has `list` (`autopays`, `by_hand` or `cards`) and `per_charge` (its
  latest for a subscription, its average for what moves from charge to charge). The page only
  draws them. New derived figures go the same way.
- **The agent reviews the pages.** The MCP tool `review_screens` gives what each page shows, in
  its own terms (the actions as their cards read, with steps left to the owner; cash and the
  buffer; the mix; every autopay with where its next and last payments come from; bills paid by
  hand; card payments; connections and when each synced; the last check-in), with the failing
  checks and the problems already reported. The daily check-in has a step for it: read it as the
  owner would, next to what the agent knows (what the owner told it, what it did in their
  browser), fix what its tools can (`record_autopay_source`, `reword_action`, `revise_action`,
  `withdraw_action`, `stop_action`,
  `set_account_job`), and report the rest with `report_problem`. A report says its kind (the
  owner, the next day: "maybe everything is actually category 1, and can be fixed in tidysum
  itself?"). Most are `code`: Tidysum works something out, lists or words it wrong, and a change
  to its rules, pages or prompts fixes it for every user. A few are `data`: only this owner's own
  data, which the agent can't put right with its tools (a bank that stopped sharing transactions,
  a fact only the owner knows), for the owner or the agent to settle. A data problem that keeps
  coming back is a code problem: Tidysum should handle it. Reports are audit events
  (`screens.problem`), shown in the Agent page's history; `close_problem` (the agent) or
  `tidysum problems close <id> [note]` (whoever changed Tidysum) closes one with what changed.
  It works with any agent: plain MCP tools, and the same words in the skill and the server's
  instructions.
- **Open pages keep up.** `GET /api/changes` returns a version that moves whenever a sync lands
  or anyone writes anything (the agent, Tidysum's own passes, another tab), except an agent's
  reads. Every open page asks every 15 seconds and fetches its data again only when it moved,
  never while the owner is typing or has paged back through older history. This replaces the
  Agent page's own 30-second history check.

## Not done

- **Moving every page's logic to the server.** The browser still lays out most of what it shows.
  The rule from now on: anything a check or the agent needs to see goes to the server first.
- **Fixing code by itself.** Tidysum can't change its own code. Failing checks and reported
  problems of kind `code` wait in the history (and `tidysum screens --json`) for whoever maintains
  the install; a maintainer can run their own agent over that list on a schedule.

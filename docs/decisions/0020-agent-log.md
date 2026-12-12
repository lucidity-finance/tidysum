# 0020: The agent's activity log

Date: 2026-12-03
Status: accepted (the owner: "we need some way of seeing what the agent has reviewed and done.. like
an audit trail. including what things it has reordered, and added/removed and actions it has
taken.. like everything basically")

## Context

Since decision 0006 the owner's agent drives: it checks in every day, orders the actions waiting
for approval, writes account jobs, saves and works on the owner's notes, reviews repeating charges,
checks rates and carries out approved actions. Its changes were audit events, but only some of them
showed anywhere (an action's own log, the short "Lately" feed), and nothing it read was recorded, so
the owner couldn't tell what a check-in had looked at, or whether it had used Tidysum at all. The
Agent page's "Last reported" came from the newest of the last 30 feed events, so a quiet week of
Tidysum's own drafts pushed the agent out of it and it read days old.

## Decision

- **Every tool call is logged at the MCP layer.** `logToolCalls` (`src/mcp/callLog.ts`) wraps the
  server's `registerTool` before any tool is registered, so no tool can leave it out, whichever
  client calls it. A read writes `agent.looked` {tool, args} once it answered; any call that fails
  (Tidysum refused it) writes `agent.refused` {tool, args, error}. Writes keep their own events
  (action.\*, proposal.created, actions.ordered, owner.note\*, card.\*, recurring.reviewed), and the
  two that had none now write one: `account.job_set` and `fact.checked`. A review keeps its reason.
- **Arguments are kept short**: scalars as given (text cut at 80 characters, runs of six or more
  digits masked, ids and dates kept), short lists of scalars, the length of anything bigger.
- **A read-only server logs nothing**: it may not write, by design.
- **The Agent page shows it** (`GET /api/agent/log`, `agentLog` in `src/actions/agentLog.ts`), by
  day, one card per check-in Tidysum started (from `agent.woken` to `agent.run_ended`, with how long
  it took and what it said at the end) and per session the agent started itself (calls less than
  half an hour apart). Reads between two changes fold into one "Looked at ..." line that opens to
  each call; each change says what happened and the reason the agent gave. A check-in that called
  no tool says so. "Everything" adds Tidysum's own changes and the owner's, bursts of drafts and
  findings as one line. 400 events a page, then Show earlier.
  Each check-in is one line (what it was, when, how much it did, and the first line of what it
  said at the end) that opens to the rest; the latest four show, then Show more.
- **One history.** The Actions page's short "Lately" feed showed the same events as "Everything"
  here, so it is gone: Actions keeps one line that opens this history with Everything on.
- **Work outside Tidysum** (2026-12-03). The history only knew Tidysum's tool calls, so an agent's
  work in the owner's browser (checking a bank's fees, switching an autopay) left no trace and the
  page looked stale while the agent was busy. `log_work` (MCP, a write) records one report,
  `agent.worked` {note, where}, as the calling agent; `tidysum agent did <text> --where --as` does
  the same for an agent that can't reach Tidysum's tools. The page checks for new history every
  30 seconds while it's open and changes nothing on screen until there is some.
- **No notes section** (2026-12-03). "What you told your agent" listed the notes separately, but
  the owner talks to the agent in its own app; the notes and the agent's follow-ups show in this
  history only (`save_owner_note` and `update_owner_note` are unchanged).
- **One timeline: "You and your agent"** (2026-12-03). The owner asked why what they told the agent
  and what it did were apart. Each note is now one entry in the history, at its latest activity:
  what the owner said, then the agent's latest reply (earlier replies fold), or that the agent
  works on it at its next check-in. Rows say what changed in words ("Approved 2 actions, worked on
  chase.com") or what the agent said at the end, with markdown stripped. Sessions that only read
  show under Everything. API responses carry the page's build (`X-Tidysum-Page`); a tab open
  across a deploy reloads itself at its next view change or when it comes back into focus, unless
  something is being typed.
- **Called "Audit log"** (2026-12-12). The owner asked to rename "You and your agent": the
  section is the record of what was asked and what the agent did, and "Audit log" says so.
- "Last used Tidysum" on the agent card is the newest event any agent wrote, reads included.
- **No "Your agent / Everything" toggle** (2026-12-11). The owner found the filter unnecessary: the
  history always shows everything (Tidysum's and the owner's changes, and sessions that only
  read), and the Actions page's "See full history" link just opens it.

## Not covered

What the agent does on other websites shows only as the steps it reports. A command-line write
can't be told apart from the owner's own, so it isn't the agent's in the log. Over the HTTP
transport each request gets a fresh server, so the client's name is unknown there and the log says
"Your agent".

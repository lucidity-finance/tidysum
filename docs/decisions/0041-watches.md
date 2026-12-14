# 0041: Watches: something the owner is waiting for, looked at once a day

Date: 2026-12-14
Status: accepted (the owner's 401(k) provider took its sites down after a cyber attack, so its bank
link couldn't be repaired; he asked for a daily look until it was back, as something Tidysum and
its MCP server do rather than a reminder in one agent's own app)

## Context

Some things the owner waits for can only be seen outside Tidysum: a provider's site back after an
outage, a card taking applications again, a bank's offer returning. An agent can set itself a
reminder in its own app, but then only that agent knows about it, the owner can't see it in
Tidysum, and another agent (or a fresh check-in session) never checks it. Owner notes (decision
0006, item 12) are worked on at every check-in but have no "look once a day, say nothing until it
happens, then tell me" shape: each look would be a reply in the timeline.

## Decision

**A watch: what the owner is waiting for, how to check, and what to do afterwards. Each daily
check-in looks once and stays quiet; the look that finds it happened ends the watch, and Tidysum
tells the owner.** (src/actions/watches.ts)

- **Stored as audit events**, like owner notes: `watch.added` {what, how, afterwards},
  `watch.checked` {id, text, happened}, `watch.stopped` {id, why}, `watch.told` {id}. No new table.
- **Agents (MCP):** `add_watch` (refuses a second open watch with the same words, and more than 20
  open), `list_watches` (open ones and ones that ended in the last two weeks; `due` = open ones
  not looked at in the last 20 hours, by the clock, so time zones and a check-in a little earlier
  than yesterday's don't skip a day), `check_watch` (happened: true ends it), `stop_watch` (with
  why). The daily check-in request (`agentPrompt`, also what `start_check_in` returns) has the
  step: what "afterwards" says is acted on like a note (propose an action or say it in the
  summary), an agent that can't open web pages records no look and says so once, and a look with
  nothing new stays out of the summary. Whichever comes first, a stop or the look that saw it
  happen, ends a watch.
- **Telling the owner:** `serve`'s hourly pass (and the ones after an approval or waking) sends one
  notification per watch that happened, with the agent's own text ("…are back: reconnect it on the
  Accounts page"), and records `watch.told` first, so a failed notification is missed rather than
  repeated every hour. Only watches that happened in the last two weeks are told, so turning
  notifications on later doesn't bring up old news. Without notifications set up, the Agent page
  and the agent's summary say it.
- **Agent page:** a "Watching" section between the instructions and the tools, only while
  something is watched or one happened in the last two weeks: what, when it was last looked at and
  what was found, a Stop button (`POST /api/watches/:id/stop`, actor `admin`). The audit log shows
  each start, stop, the look that saw it happen and the notification among the agent's other work;
  the quiet daily looks stay out of it, since the Watching section shows the latest.

## Not chosen

- A reminder in the agent's own app (a scheduled task): only that agent sees it, and Tidysum
  stays agent-agnostic.
- Owner notes with a flag: their timeline thread would gain a reply every day.
- Tidysum checking websites itself: what counts as "back" needs reading a page the way a person
  does, which is the agent's job; Tidysum only keeps the list and tells the owner.

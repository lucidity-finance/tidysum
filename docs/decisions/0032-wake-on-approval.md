# 0032: Wake an agent on its own schedule when the owner approves

Date: 2026-12-04
Status: accepted

## Context

An agent that checks in on its own schedule (decision 0031) gets to an approved action only at its
next check-in, which can be hours away. When Tidysum starts the agent itself
(`TIDYSUM_AGENT_COMMAND`), it already starts it a few minutes after an approval (decision 0006). An
early user approved two cash moves and asked why their agent couldn't start on them right away.
Most agent apps that run scheduled tasks can also be started from an address: a webhook, or a
Claude Code scheduled task's API trigger (a POST to its `/fire` URL with a bearer token and the
request as `text`). Tidysum is bring your own agent, so the hook has to be a plain address that any
scheduler can offer, not one product's API.

## Decision

1. `TIDYSUM_AGENT_WAKE_URL` (and an optional `TIDYSUM_AGENT_WAKE_TOKEN`) is where Tidysum wakes an
   agent on its own schedule. `serve` reads both afresh, like the other agent settings. With
   `TIDYSUM_AGENT_COMMAND` set, Tidysum starts the agent itself and the address isn't used.
2. An approval starts the same short delay as for an agent Tidysum starts (`APPROVAL_DELAY_MS`;
   each approval pushes it back, so several make one wake). Then, inside the agent's hours, if
   something is ready for the agent now, Tidysum sends one POST: JSON `{text, reason: "approved",
   action_ids}`, the token as `Authorization: Bearer`, and an `anthropic-version` header the
   Claude Code trigger needs (other receivers ignore it). Nothing ready, or outside the hours:
   nothing is sent, and the next check-in gets to it. It is sent only when one of the ready actions
   is new to the agent: not handed to it (`proposal.dispatched`) and not woken for since the owner
   approved it. While the agent is on a check-in of its own (opened in the last 3 hours, not
   finished), or was woken in the last 15 minutes and hasn't opened one yet, Tidysum waits another
   delay and tries again, so two sessions never work the same actions. The delay lives in
   memory, as for the command: a restart inside it drops the wake, and the next check-in gets to
   the work.
3. `text` names the actions by id only and asks the agent to open a check-in with
   `start_check_in`. Titles stay out: they can carry someone else's text, and a woken agent reads
   the real request from Tidysum anyway.
4. Each try is kept in the audit log as `agent.pinged` (`ok`, HTTP status or the kind of error,
   the ids), as actor `tidysum`. The address and token are not: the token is a secret, and an
   address can carry one; a short hash of them (`key`) is, so `/api/agent` gives the last try as
   `last_wake` only while the address and token are the ones it went to. When it failed, the
   Actions and Agent pages say Tidysum couldn't wake the agent and how to check the address. A
   redirect counts as a failure: it could lead somewhere the https rule refuses.
5. `tidysum agent wake <address>` sets the address and asks for the token without echoing it (never
   on the command line, where shell history would keep it); `off` clears both, `test` sends one,
   no argument shows where it points (origin only). Addresses must be https, or http only to this
   computer, with no user, password, spaces or quotes in them; one typed into `.env` by hand that
   breaks these rules is ignored, with one warning that doesn't repeat the address.
6. `/api/agent` says `wakes_on_approval`. The Actions page then says Tidysum wakes the agent a few
   minutes after an approval, the Agent page lists "Woken a few minutes after you approve", and the
   approval message says when. For an agent on its own schedule, the Agent page's connect help
   has a row for `tidysum agent wake <address>`.

7. `TIDYSUM_AGENT_WAKE_COMMAND` is the other way to wake it: a command on this computer, run
   like the daily run's (`TIDYSUM_AGENT_PROMPT`, `TIDYSUM_ACTION_IDS`, the actions handed over and
   the run kept as `agent.run_ended`), under the same rules (delay, hours, only new work, not while
   a run or check-in is going). It comes before the address. It exists because a Claude Code
   scheduled task's API trigger starts a fresh cloud session every time: one without the owner's
   memory or access to their computer, which can't hand the wake to the session that has them. A
   run Tidysum starts this way is not the agent's own check-in: `own_schedule` still counts only
   check-ins the agent opened.

Setting it up still takes one step from the owner where the agent app issues the token only in its
own settings (Claude Code's scheduled tasks do): Tidysum can't create that token for them.

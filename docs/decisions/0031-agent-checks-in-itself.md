# 0031: An agent can check in on its own schedule

Date: 2026-12-04
Status: accepted

## Context

Tidysum's daily check-in (decision 0006) starts the owner's agent with `TIDYSUM_AGENT_COMMAND`: a
fresh, headless session that knows only Tidysum's instructions and the notes saved in it. An early
user talks to their agent in its own app all day, and decides things about their money there: how
much cash to keep, where the rest goes. Their agent app can run scheduled tasks itself, with those
chats and its memory at hand. With both, the owner had two agents: the one they talk to and the one
Tidysum starts, and the second missed what they had just decided with the first. Tidysum is bring
your own agent, so the agent the owner talks to should be the one doing the work.

## Decision

1. An agent on its own schedule opens the day's check-in with the MCP tool `start_check_in`. It
   records `agent.woken` with `by: "agent"`, as the calling agent, and returns the same request a
   check-in Tidysum starts gets (`agentPrompt`), with the approved actions ready for it. Each of
   those is recorded as handed over that day (`proposal.dispatched`, `by: "agent"`), so its log
   says the agent took it up.
2. It closes the check-in with `finish_check_in` and its summary, recorded as `agent.run_ended`
   (same shape as a run Tidysum started, output masked the same way). A finish needs an open start
   from the same agent in the last 3 hours, as long as the Agent page's history keeps a check-in
   open.
3. Tidysum counts that check-in, and its hand-overs, as the day's: with `TIDYSUM_AGENT_COMMAND`
   set too, it doesn't start a second one that day.
4. `TIDYSUM_AGENT_COMMAND=off` says the owner's agent runs on its own schedule: Tidysum starts
   nothing, and `tidysum agent setup` leaves it off instead of filling in a command (an empty value
   it fills in, as before).
5. With no command and a check-in from the agent in the last 30 days, `/api/agent` says
   `own_schedule: true`. The Agent page then says "Checks in on its own schedule" with the last
   check-in, or "No check-in since ..." once a day's is missed; the Actions page says the same and
   that approved actions are carried out at the next check-in. There is no "Wake agent now":
   Tidysum can't start an agent it doesn't run.
6. The skill and server instructions ask an agent that hears the owner decide something about their
   money to write it into Tidysum (instructions or an owner note), so the pages and any other agent
   work from the same facts.

`TIDYSUM_AGENT_COMMAND` stays the default for agents that can't schedule themselves; nothing about it
changes.

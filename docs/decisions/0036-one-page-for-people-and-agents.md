# 0036: Approved actions are carried out on the same page by people and browser agents

Date: 2026-12-10
Status: accepted

## Context

An approved action is carried out by the owner's agent over MCP (decision 0005): `start_action`,
`report_step`, `finish_action`, `stop_action`. Some agents people already have can use a browser
on their own computer but can't connect to an MCP server, such as a chat app's built-in browser
agent. They could read the Actions page,
but nothing on it let them, or the owner doing the steps by hand, say how far an action had got:
the only button was "It's done" for the whole action. An early user asked whether a clean page for
people wouldn't be enough for an agent too. It is, with two things added to the action rows, and
it keeps one page to maintain instead of a second one for agents.

## Decision

1. Each step of an approved action under Working on it (once called In progress) is a tick box: its round mark, labelled by
   the step's own words, so a browser agent finds "Move about $9,000 from Checking into it" as a
   checkbox. Ticking it records `action.step_done`; unticking a step ticked on the page by mistake
   records `action.step_undone`. A step an MCP agent reported stays ticked (its box is disabled),
   and so does a backdoor Roth's contribution step, since ticking it records the contribution. A
   step unticked again no longer counts as money on its way.
2. "Can't finish" opens one line for what's in the way and records `action.stopped` with it. The
   action stays approved, the row says why, and ticking the remaining steps carries on.
3. The page can't tell the owner from an agent using their browser, so these are the owner's
   reports (actor `admin`, as every decision made on the page), shown as "ticked here". Only MCP
   calls count as the agent having been in touch. A "can't finish", or a tick on a run an agent
   stopped or paused, makes the run the page's, so a row never says an agent is working or
   stopped when it isn't. Ticked and unticked again with nothing else said is no run at all.
4. The page needs no start: its first tick begins the run. Ticked steps are the owner's word and
   stay done when an MCP agent starts or takes over the run (which otherwise starts afresh), until
   the approval is withdrawn or the action is revised. A run the page took over keeps every step
   done in it, the agent's included, when an agent starts it again. An action with page ticks and some of the
   agent's steps left counts as ready for the owner's agent; with all of them ticked, the owner
   presses It's done.
5. The Actions page carries the rules an MCP agent gets from `start_action` (`AGENT_RULES`), in
   the page's words: read the instructions on the Agent page first, check the figures, do the
   steps in order on the named sites only, tick each step, leave sign-ins, codes, identity checks
   and the final Submit on a trade to the owner, never approve. Steps that record something in
   Tidysum, or pause to look again later, need the MCP tools: a browser agent leaves them. An agent
   that has the MCP tools uses them, not the page.
6. The rules are for agents, so people don't see them (changed 2026-12-14; they were a fold under
   In progress, which the owner found odd to be shown). They sit in the Actions page out of sight
   but in its text and accessibility tree, which agents that read the page get, and on a page of
   their own at `#for-agents` that no tab leads to, for agents that only look at screenshots. The
   message the approval notice copies names both ("Carry out my approved Tidysum actions at
   http://127.0.0.1:8080/. Read http://127.0.0.1:8080/#for-agents first."), and the Agent page's
   connect fold says a browser agent can work from the pages without MCP. Nothing is approved any
   other way: a browser agent on the page has the owner's buttons, and only the rules keep it off
   Approve, which the Agent page says plainly. A screen reader reads the hidden rules too, under a
   heading that says they are for an agent.

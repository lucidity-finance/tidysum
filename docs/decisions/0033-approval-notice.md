# 0033: After an approval, a notice says what to tell the agent

Date: 2026-12-05
Status: accepted

## Context

Decision 0032 let an agent on its own schedule be started right after the owner approves
something, from an address or a command (`TIDYSUM_AGENT_WAKE_URL`, `TIDYSUM_AGENT_WAKE_COMMAND`).
The run it starts is a fresh session: it has Tidysum's instructions, decisions and notes, but not
the owner's chats with their agent. An early user who talks to one agent about their money all
day didn't want a different session doing the work on its own, and asked to go back to telling
their own agent, with Tidysum reminding them when something is waiting.

Decision 0006 (item 10) says the agent drives and the owner only approves, with no "ask your
agent" buttons that make the owner do the agent's job. This is a deliberate exception: after the
owner approves, they are the one who knows which agent and which chat should carry it out.

## Decision

1. After the owner approves an action their agent carries out, a notice appears in the bottom
   right of every page: how many approved actions wait for the agent, and the message to tell it
   ("Carry out my approved Tidysum actions."), with a button that copies it. It shows when the
   approval returns no `agent_at` (nothing starts the agent right after) and Tidysum doesn't run
   the agent's daily check-in itself (`TIDYSUM_AGENT_COMMAND`), which would get to it at its next
   pass even outside its hours. This covers approvals on Actions, the Cash plan's "Approve all"
   and an autopay change on Spending; an action approved for a later day doesn't count.
2. The notice stays, across pages and reloads, until the agent starts on every one of those
   actions (or they're stopped, done or no longer in progress), or the owner hides it. It's kept
   in the browser (localStorage), not on the server: it's a reminder for the person who just
   approved, and the server already knows what's waiting (`/api/agent` `ready`).
3. Waking on approval (decision 0032) stays, off unless the owner sets it, for people who want an
   agent started for them. When it is set, or Tidysum starts the agent itself, the notice doesn't
   show: the approval's message says when the agent starts instead.
4. Scheduled check-ins (decision 0031) are unchanged: an agent on its own schedule still gets to
   anything waiting at its next check-in, so a notice the owner ignores loses nothing.

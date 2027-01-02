# 0046: Tidysum is the one record the owner and their agents share

Date: 2027-01-01
Status: accepted (the owner: "we want tidysum to be the source of truth for the agent and human",
"we want all agents to respect this", "there's some stuff that i tell you here but isn't reflected
through tidysum and then other stuff that i approve in tidysum and there's like a split source of
truth")

## Context

The owner talks to their agent in its own app and clicks in Tidysum. Say they tell the agent to go
ahead with a suggestion, and to remind them of a phone call later in the month. In Tidysum the
action still read "Needs your approval", with nothing about the yes. The reminder lived in the
agent's app, or reached Tidysum as one more action to approve, without the phone number, which the
note filter took for an account number. An agent had no MCP tool to
record a decision at all: only the command line could. In the other direction, an agent working from
its own memory of a chat missed what the owner had since approved on the page.

## Decision

1. **Start from Tidysum, write back to it.** Every connected agent gets the same rule, in the MCP
   server's instructions, the daily check-in's request, the rules `start_action` returns and the
   packaged skill: call `catch_up` at the start of a conversation about the owner's money, treat Tidysum
   as right where its own memory differs, and write what was new back in the same turn. The
   check-in also writes down anything from earlier chats that isn't there yet.
2. **`catch_up`** is one read: what the owner decided, what they did on the pages lately (with why
   they said no), what waits for approval with what was said about it, work in progress and
   scheduled, reminders, watches and open notes. (src/actions/catchUp.ts)
3. **`record_decision`** adds a dated line under "What I decided" in the owner's instructions. The
   agent role still can't write the instructions: a database function adds the line and can do nothing
   else (migration 0072). Saving an edit on the Agent page keeps a decision recorded while the
   editor was open.
4. **`note_on_action`** puts the conversation on the action it is about: the owner's own words and
   the agent's line on where it stands. The card shows the latest of each, and the history all of them.
   (src/actions/said.ts, `action.said`)
5. **A yes in chat is shown, not counted** (the owner picked this over letting an agent mark an
   action approved by quoting them). `said_yes` moves the action to the top of the list, with their
   words and one click left to do, until the list is put in another order. It lapses when the action is no
   longer what they said yes to (its title and steps are kept with the yes, and may drift only as far
   as an approval lets them) or the owner takes an approval back. Tidysum can't check an agent's word that the owner said yes, so decision 0005 stands: only the owner's
   click approves.
6. **A reminder the owner asked for needs no approval.** `add_reminder` puts it straight under
   Scheduled; on its day it moves to For you and Tidysum sends a notification, at the time they
   named. It moves no money and gives no agent work; anything that does is still an action. The
   owner ends it with "I did it" or Remove, or tells their agent, who records the outcome with
   `update_reminder`. (src/actions/reminders.ts, `reminder.*` events, no new table) The
   owner can change one's day, time and details on the page too.
7. Every note may hold a phone number and a date. Codes, Social Security numbers and account numbers are
   still refused. Until 2027-01-02 only reminders and steps could hold a phone number, and only a
   North American one, so an agent couldn't hand over a call with the number to ring.

## Not chosen

- **An "Add a reminder" button on the Actions page.** It was there for a day (2027-01-02) until the
  owner had it removed: with a button for reminders, "why don't we have add an action?" The owner
  talks to their agent to get things done, and Tidysum is where both see where things stand. A form
  for each kind of thing is how a page bloats. Ticking off, changing or removing what is already
  there stays on the page.
- **Letting an agent approve by quoting the owner.** Text on a website can steer an agent, and the quote would
  be its only proof.
- **A chat in Tidysum.** The owner already has one, in their agent's app (decision 0005). What
  belongs in Tidysum is what the chat decided, on the thing it is about.
- **Keeping whole conversations.** Long, private, and no help to an owner who scans the page.
- **Refusing tools until `catch_up` was called.** A stateless client can't show that it did, and a
  refusal would break agents that only read.

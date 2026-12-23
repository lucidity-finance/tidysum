# 0006: Actions with a day: approve ahead, Tidysum watches the date

Date: 2026-11-14
Status: accepted (the owner: "how can we build that into TidySum when there's like actions that need to
be taken ... at a certain date in the future ... to ensure that we don't miss that stuff", then
"you should be able to monitor my principal ... to see whether it actually had an effect with my
next paycheck ... and we should see these scheduled tasks in TidySum").

## Context

On 2026-11-14 the owner's agent raised his 401(k) to 28% for the last 2026 paychecks. Two things
then had to happen later: check the late-November paystub to see payroll applied it (and raise
December's rate if it didn't), and lower the rate again before the first 2027 paycheck so the
match lasts all year. Neither can be done now, and nothing in Tidysum held a date. Agents act only
when asked (decision 0005), so a step due in January would rely on someone remembering.

Yearly steps already have a home: a detector notices them each year (the backdoor Roth, next
year's 401(k) percent). This is about one-off steps tied to a day, and about giving detectors'
actions a day when the fix has one.

## Decision

1. **An action can have two days.** `not_before`: the first day it may be carried out. `due_by`:
   the last day it still does its job. Either or both. They are columns on `proposal`, so a
   scheduled action is an ordinary action: same states, same approval, same audit log. A follow-up
   check is an action too; its steps can say what to do if the check fails ("if the paystub
   doesn't show 28%, set the whole percent that reaches the limit in December"), so one approval
   covers the fix.
2. **Approve ahead; the yes holds.** The owner can approve a scheduled action as soon as it's
   drafted. It then waits under **Scheduled** on the Actions page until `not_before`, and moves to
   In progress that day. It does not ask again on the day: asking twice is the manual work the
   owner wants gone, and the owner can withdraw the approval at any time before. `start_action`
   refuses it before its day, so no agent can run it early.
3. **Who creates them.** Detectors set the days when they know them: `retirement_rate` puts next
   year's percent in a window from the day after this year's last payday to the first payday of
   next year less the payroll cutoff (`inputs.window`). The owner's agent adds one with the MCP tool
   `schedule_action` (a suggestion, like `create_proposal`; the proposer role may now insert a
   proposal's steps and days). The owner adds one with `tidysum action schedule <file>`. A
   scheduled action may name the finding key it is about even before the detector finds it, so
   that when the detector does, the owner's version stands instead of a second draft, and the key's
   detector decides who carries it out (`carriedBy`).
4. **Tidysum watches the date, not an agent.** `tidysum serve` checks the days every hour
   (`checkSchedule`). It notes in the audit log, once each, when an action comes due
   (`proposal.due`), the day before its last day while it isn't done (`proposal.due_soon`), and when
   it is past due (`proposal.overdue`), and tells the owner each time with a notification on their
   computer (macOS by default). The activity feed shows the same lines.
5. **It can start the owner's agent.** Bring your own agent still holds: there is no Tidysum
   agent. But if the owner sets `TIDYSUM_AGENT_COMMAND` (their own agent's command line, such as
   Claude Code with its browser), Tidysum runs it on an approved, due action no agent has started,
   with the action's id. That is the owner's agent, set up by the owner, working an action the
   owner approved, with the same skill, rules and hand-overs for sign-ins and codes. It runs only
   in waking hours (`TIDYSUM_AGENT_HOURS`, default 8 to 21), at most once a day and three times per
   action, and never once an agent has started the action. Without it, the owner is told and asks
   their agent as usual.

6. **A change no sync can see is confirmed by its check** (owner, 2026-11-14: "why has this been
   stuck in progress for so long?"). A 401(k) election shows in no account until a paycheck lands,
   so its action sat as "waiting for a sync". A follow-up check names the action it checks
   (`follow_up_of`, `follows_up` when scheduling); when the agent finishes the check (and fixes
   what it found, as its steps say), the action it checked is confirmed. Until then the action
   says when Tidysum checks it. An agent's finished action is marked done when the Actions page
   loads and on the hourly pass, not only after the next sync, and the agent's closing note (what
   it actually did, say 28% where the draft said 21%) shows on the action.
7. **A card says what happens next, and an action can wait part way** (owner, 2026-11-20: an action
   for a card whose waitlist the owner had already joined still read "ready for your agent", where it
   should have become a scheduled "check up on waitlist status"; and a scheduled "Checking earns
   nothing" whose real job that day was to check the paycheck had landed). Once the owner has approved an action, the problem
   it fixes is settled; what they need to see is the next thing that happens. So an approved
   action about a finding that waits for a day, or is part done, leads its card with its next
   open step (`headline`, its first sentence when that fits a headline), with the finding
   underneath. An action with its own title keeps it: that title already says what to do.
   And the owner's agent can pause a run part way with `pause_action`: the step that waits, the
   day to look again (`until`, at most 92 days ahead and not after `due_by`) and what happens
   then (`next`, "Check for a card invite"). It is an audit event like every other
   report, so it needs no new column or grant. The action goes back under Scheduled with `next` as
   its headline until that day (`starts_on`), then Tidysum notes it due again, tells the owner
   and starts their agent if they set one up; `start_action` resumes the run with its done steps
   kept. A wait of unknown length (a waitlist) is a pause every week or two until it's over.

8. **A daily run of the owner's agent, for everything approved** (owner, 2026-12-02: "a generic
   wakeup that runs every day and has tidysum agent do whatever is approved and whatever is
   scheduled. shouldn't be specific to any single AI agent or harness"). Item 5 started the
   agent only on a scheduled action the day it came due, one run per action; an approved action
   with no day waited until the owner thought to ask, which is the manual work Tidysum is meant
   to take away. Now Tidysum hands the owner's agent the day's work in one run: every approved
   action it carries out that is ready (`todays_work` over MCP, `tidysum work` on the command
   line), scheduled ones that came due, ones back from a pause, and ones a run left part done and
   went quiet on for six hours. Not ones waiting for the owner (`your_turn`), stopped with a
   reason, or past their last day (2026-12-23: unless the owner approved it on that day or later;
   it then goes to the agent with a check to do first). The hourly pass starts it in the first of the agent's hours,
   and again that day only when something it hasn't had today becomes ready (approved, or come
   due), never while a run it started is still going; each action still goes to it at most three
   times between pauses. Each hand-over is the same `proposal.dispatched` audit event.
   It stays any agent's: `TIDYSUM_AGENT_COMMAND` is a shell command, the request is in
   `TIDYSUM_AGENT_PROMPT` and the ids in `TIDYSUM_ACTION_IDS` (`TIDYSUM_ACTION_PROMPT` and
   `TIDYSUM_ACTION_ID` still work for commands written before), and the request names only ids
   and Tidysum's own tools and skill. So it works out of the box, `tidysum agent setup` sets the
   command for the first agent it connects that runs without a window (its full path, and only
   Tidysum's tools allowed; decision 0019) when none is set, and serve reads the agent settings from `.env` afresh every hour,
   so neither setup nor an edit needs a restart. The Actions page shows when the agent last ran and when
   Tidysum next starts it, and the owner can wake it on everything ready with one button (owner,
   2026-12-02: "if i want to do it now, i should be able to just click a button there"); that
   hand-over is marked as the owner's and doesn't count toward the three.
9. **What the agent did, under each action** (owner, 2026-12-02, after three runs on an action
   left nothing to look at: "you bring your own agent but you should be able to see it's stuff in
   the tidysum UI along with whatever other UI you use for it"). An approved action's card has
   "What your agent did": every hand-over, every report the agent sent over MCP (all its runs,
   not just the latest), and how each run Tidysum started ended (`agent.run_ended`: how long, ok,
   failed or stopped at the time limit, and the end of what it printed, digit runs masked). It's
   the same for any agent: reports come over MCP whatever the harness, and Tidysum keeps the
   output of the command it ran without reading the agent's own history. A hand-over nothing came
   back from says so. `GET /api/actions/:id/log` serves it.
10. **The agent drives, the owner approves** (owner, 2026-12-02: "my agent should automatically
    order the actions list. there shouldn't be an 'ask your agent which first' button. we are
    moving to this concept of the agent being woken up regularly to take a look at everything
    and update things as needed"; "the agent drives everything and the human just approves stuff
    and can ask the agent clarifying questions and communicate with them if something is
    uncertain"). The daily run is now a check-in that happens every day, work or not: the agent
    looks everything over, checks stale facts, puts the actions waiting for approval in order
    with `order_actions` (it writes `action_order` as the proposer role, the same table the
    owner's drags write, and an `actions.ordered` audit event with its reason), carries out
    what's ready, and says in its summary what it's unsure of. Each start is an `agent.woken`
    audit event; the agent card shows the last check-in, what the agent printed, and the next
    one, and Wake agent now works with nothing ready. The "Ask your agent which first" button is
    gone.
11. **Soon after an approval, and after a sleep** (owner, 2026-12-02, asked whether to run more
    often: one check-in each morning plus a run soon after an approval; "if the mac was asleep
    during the scheduled run, it should just run for that day once the mac wakes up"). Approving
    an action, or moving one up to today, starts a schedule pass five minutes later, pushed back
    by each further approval so several in a row make one run; the pass keeps every rule (the
    agent's hours, one run at a time, three tries), and the page says when the agent starts. The
    check-in was already the first pass in the agent's hours on a day without one, so a morning
    the computer slept through is caught up that day; serve now notices a sleep (a minute timer
    that finds far more than a minute passed) and runs the pass at once instead of up to an hour
    later. Not chosen: several fixed check-ins a day (each costs a full look-over, and nothing
    changes between them that an approval or a sync doesn't already start).
12. **What the owner tells their agent, remembered** (owner, 2026-12-02: "the human can bring
    up worries or ideas and have the agent work on those if necessary"; 2026-12-03: "people will
    mostly control this interface by directly talking to their agent through the existing agent
    interface"). The owner talks to their agent in its own app, not in Tidysum. What Tidysum adds is
    memory: the daily check-in is a fresh session that knows nothing of those chats. So when the
    owner mentions a worry, an idea, a plan or a fact that matters later, the agent saves it with
    the MCP tool `save_owner_note` (an `owner.note` audit event, in the owner's words). Every
    check-in reads them (`owner_notes`), works on the open ones, and records what it found or did
    with `update_owner_note` (`owner.note_update`; `done: true` settles the note). Both are checked
    like the agent's other notes: no account numbers or codes. The Agent page shows the notes and
    the agent's updates read-only, under the instructions; the owner can only mark one done
    (`owner.note_closed`), and the Agent tab shows a dot while there's an update they haven't seen.
    The agent's questions reach the owner in its run summary, and they answer in their agent's app.
    Not chosen: a box in Tidysum to write to the agent (built, then dropped before release: it
    would be a second place to talk to the agent, beside the app people already use).
13. **A check-in that didn't take is tried again** (owner, 2026-12-03: "why aren't the 'to approve'
    stuff ordered by the agent?"). The first check-in after item 10 shipped started an agent that
    couldn't reach Tidysum (its tools didn't start under launchd), so it ordered nothing, yet it
    counted as the day's check-in and nothing tried again. Now, while two or more actions wait for
    approval, the day's check-in counts only once the agent ordered them (`actions.ordered`) since
    its first start that day; the hourly pass starts it again until then, three starts a day at
    most, and the agent card shows the next try.

## Not chosen

- **Re-approval on the day.** Safer in theory, but it turns every scheduled step into two
  decisions, and the owner can already withdraw approval before the day. Detector-drafted actions
  still withdraw themselves if their finding goes away before they're approved.
- **A separate reminders table.** A scheduled action would then need its own approval, audit and
  progress; keeping it a proposal reuses all of that.
- **Scheduling through the agent's host** (a cloud cron that wakes an assistant). It works only
  for one agent product and keeps the date outside Tidysum, where the owner can't see it.
- **A system scheduler entry (launchd, systemd timer, cron) for the daily run.** `tidysum serve`
  already runs as a service and checks every hour, and a second scheduler would be one more thing
  to install and keep in step on each platform. The hourly check also catches a computer that was
  asleep at the start of the agent's hours.
- **Waking the agent every day even with nothing to do.** It would spend the owner's AI usage
  to find an empty list; Tidysum knows the list, so it starts the agent only when there is work.

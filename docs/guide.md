# Tidysum guide

The full reference: every command, detector and rule, and how Tidysum runs. Start with the
[README](../README.md) for what Tidysum is and how to set it up, and read
[DISCLAIMER.md](../DISCLAIMER.md) before relying on anything here.

## The demo

`tidysum demo` (`pnpm demo` in a checkout) starts a Postgres of its own in `~/.tidysum/demo`
(Tidysum's own Postgres, below), stopped again when the demo ends: it resets that database, makes up a household
(`src/demo/household.ts`: two years of checking, savings, two cards, a brokerage and a 401(k),
ending today), links and syncs it through `DemoPlaid` instead of Plaid, records a 401(k) plan, an
IRA year, a policy and `docs/instructions.example.md`, runs every detector, drafts the actions and serves
the page on http://127.0.0.1:8090 with a "Demo" bar. It prints an MCP address and a one-run token
for your agent.

The demo never reads `.env` or `DATABASE_URL`. It only resets a database named `tidysum_demo`, and
refuses when that Postgres server holds any other database or Tidysum's tables, so it can't reach
real data. Linking or removing institutions is refused on the demo page.
`TIDYSUM_DEMO_DATABASE_URL` (for example docker-compose.yml's `demo-db`) and `TIDYSUM_DEMO_PORT`
change where it runs.

`tidysum demo --static <dir>` writes the online demo instead of serving: the same page with a
snapshot of every API response it reads, and a small loader (`static.js`) that answers from the
snapshot. Approve, No thanks, reordering and picking a money style work in the visitor's tab only,
so the whole flow can be tried; nothing is saved and a reload starts over. Each style has a snapshot
of its own, in `api/<style>/`, and one that keeps the mix or cushion it finds has one for each style
picked before it, in `api/<before>/<style>/`. Other changes are refused. It shows less than `tidysum demo`, so a
first-time visitor sees how Tidysum works: a few strong findings, and no Bonuses or Agent page
(`SHOWN` and `trimForVisitors` in `src/demo/site.ts`). `.github/workflows/pages.yml` builds the website from `site/`,
`docs/assets/` and that snapshot from the newest `dev` commit whose ci passed (the installer
from `main`, so only released scripts are offered), after every such commit, every release and
weekly so the demo's dates stay current, and deploys it to
https://lucidity-finance.github.io/tidysum/.

## Linking real accounts

`pnpm tidysum serve` runs the admin page, Plaid's webhook endpoint and the scheduled sync in one
process. Open it (on the default loopback `HOST` there is no sign-in; bound to any other address
it asks for any username and `TIDYSUM_ADMIN_TOKEN` as the password), and click
**Add accounts**. One Link session can add several banks and brokerages in a row (Plaid's
Multi-Item Link), so Plaid's phone code is entered once per session rather than once per bank;
Tidysum registers the user with Plaid (`/user/create`) the first time and falls back to one
institution per session if Plaid refuses. Items that need re-authentication show a **Reconnect**
button, which opens Plaid Link in update mode. Link asks Plaid for 730 days of history.

Webhooks need `TIDYSUM_PUBLIC_URL` (https). Every webhook must carry a valid `Plaid-Verification`
JWT (ES256, body hash, at most 5 minutes old) or it is rejected with 401.

## Outside the US

`tidysum user country <code>` sets where the user lives (US by default): the currency Tidysum
counts in, which countries Plaid Link offers banks from, which catalog products and money-style
funds they see, and whether US-only checks run. Canada works with Plaid's free plan; UK and EU banks
connect through Enable Banking (`src/enableBanking/`, `ENABLE_BANKING_*` in `.env`), or through
Plaid with `PLAID_EUROPE=true` for a Plaid team with European access. Funds and the cash
yardstick follow the country too: UCITS ETFs and SONIA in the UK, Xetra-listed UCITS ETFs and €STR
in the EU. Fee swaps stay inside the owner's own market (a UK owner is offered ISF for VUKE, never a
US ETF), and ISAs, SIPPs, TFSAs and RRSPs count as tax-sheltered.
See [decision 0011](decisions/0011-countries.md) for what each country still needs.

## SimpleFIN Bridge

A second way to connect US accounts, with no keys to set up ([decision 0013](decisions/0013-simplefin.md),
`src/simplefin/`). The person pastes a SimpleFIN setup token on the Accounts page or runs
`tidysum simplefin -`; Tidysum claims an access URL (stored encrypted in `item_secret`), makes one
item per bank (`item.source = 'simplefin'`), and syncs through the same gateway as Plaid. Requests
are shared between the banks of one access URL and capped at 20 a day. Account kinds and categories
are inferred (`src/simplefin/categories.ts`); there are no liabilities.

## Institutions Plaid can't reach

Tell your agent: "I have $2,400 in savings at my credit union", "add my 401(k), it's about $80,000".
It asks for what's missing and adds the account
([how](connect-your-accounts.md#accounts-that-wont-link), decisions
[0048](decisions/0048-accounts-you-add.md) and [0051](decisions/0051-your-agent-adds-accounts.md)).
Its tools are `add_account`, `update_account` and `remove_account`. These accounts count everywhere
linked ones do. After 45 days without an update, Tidysum says the balance is old.

Give it a bank's file or statement and it adds the transactions, to one of those accounts or to a
linked one whose bank shares only its last few months (`import_transactions`). Rows from before the
link's first day are added, rows already there are skipped, and rows that may be there
already in other words are left out and listed. `undo_import` takes an import back.

The same import works from a terminal:

```sh
pnpm tidysum import-csv apple-card.csv --institution Apple --account "Apple Card" \
  --type credit --date-col "Transaction Date" --amount-col "Amount (USD)"
```

Re-importing an overlapping export only adds the new rows. Tidysum stores amounts as positive =
money out. Leave the column options out and it works out the columns and the sign itself;
with them, pass `--flip-sign` for exports where purchases are negative.
`--swap` turns around what it worked out, and `--out negative` or `--out positive` says which sign
money out has in the file; neither goes with named columns.
`--balance 1234.56 --as-of 2026-06-30` records a balance and the day it's from (without `--as-of`,
the file's newest transaction day). `--into <account_id>` adds the file to a linked account.

## Agents (MCP)

Tidysum's MCP server gives agents read-only tools: `list_accounts`, `query_transactions`,
`get_holdings`, `get_liabilities`, `cash_flow_summary`, `net_worth_history`,
`compare_products`, `compare_cards`, `best_card_for_purchase`, `get_allocation`,
`fund_fees`, `card_terms`, `benchmark_rates`, `get_credit` and `list_stale_facts` (and
`get_research_candidates` when `TIDYSUM_MINER_DIR` is set)
(see [Where the numbers come from](#where-the-numbers-come-from)). Every query
runs as the `tidysum_agent` role in a read-only session, so agents never see Plaid tokens or
cursors and cannot write. Money comes back as decimal strings.

Locally, over stdio, with any MCP client ([decision 0019](decisions/0019-any-agent.md)). The owner
runs one command, once:

```sh
pnpm tidysum agent setup        # --dry-run shows what it would change; or name agents: ... setup codex
```

It finds the agents on the computer (Claude Code, Codex, Gemini CLI, Antigravity, Claude Desktop,
Cursor) and, for each, adds the MCP server to its own settings (`claude mcp add --scope user`,
`~/.codex/config.toml`, an `mcpServers` JSON file), links the
[tidysum-actions skill](../skills/tidysum-actions/SKILL.md) into the folder it reads skills from,
and lets Tidysum's tools run without asking where the agent's settings allow it: for Claude Code,
two rules in `~/.claude/settings.json`, `mcp__tidysum` (Tidysum's MCP tools) and
`Bash(pnpm -C <repo> -s tidysum:*)` (its command line); for Codex,
`default_tools_approval_mode = "approve"` on Tidysum's server; for Gemini CLI, `trust: true`.
Without them, an agent's permission checks stop it at each step, and an agent can't grant itself
permissions, so the owner runs this themselves. The Claude app and Antigravity also get Playwright's
MCP server in extension mode (`npx @playwright/mcp@latest --extension`, started with Tidysum's own
Node), a browser in the owner's own Chrome, unless one of their servers is a browser already
(`--no-browser` leaves it out). None of Tidysum's tools can move money: only the owner approves
actions, on the Actions page, and the owner presses Submit on every trade. Claude Code runs
Tidysum commands in exactly that form, `pnpm -C <repo> -s tidysum <command>`. Setup also sets
`TIDYSUM_AGENT_COMMAND` in `.env`, when it isn't set, to the first connected agent that can run
without a window, for [the daily run](#the-daily-run) (`--daily <agent>` picks it, `--no-daily`
leaves it out). `tidysum agent list` shows which agents are connected and prints the server's
settings for any other MCP client.

### Your agent's other tools

The Agent page lists the MCP servers for money the owner's agents have besides Tidysum's
([decision 0023](decisions/0023-agent-tools.md)): browsers (one row), Robinhood's trading server,
and so on, with each agent that has it, any problem it reported, and, for a tool that can trade or pay,
whether the service itself makes the owner confirm each order (Robinhood's Trade approvals).
Tidysum reads the agents' own settings files on this computer (names and hosts only, never keys)
and the agent tells it the rest with `report_tools` at each check-in. Tidysum never connects to
those servers. A broker's trading tools are used only for an approved action's order, as a limit
order, and only while the broker makes the owner place each order; otherwise the agent prepares
it on the website. For Robinhood:
`claude mcp add --transport http --scope user robinhood-trading https://agent.robinhood.com/mcp/trading`
(or `codex mcp add robinhood-trading --url ...`), sign in from the agent (`/mcp`), and turn on
Trade approvals in the Robinhood app.

When `TIDYSUM_MCP_TOKEN` is set, `tidysum serve` also exposes the same tools at `/mcp`
(Streamable HTTP, stateless) behind `Authorization: Bearer <TIDYSUM_MCP_TOKEN>`. That token is
separate from the admin password and only opens `/mcp`.

## Your agent carries out approved actions

Tidysum has no agent of its own ([decision 0005](decisions/0005-actions.md)). Once the owner
approves an action on the Actions page, their own agent can carry it out with its own browser
tools: `start_action` (returns the steps, the sites involved and the rules), `report_step` (a
step done, or `your_turn` when only the owner can do it: identity checks, codes, signatures),
`finish_action` (with `done_as` when what it did isn't what the title says, such as another rate:
the Done list then leads with it, and the title shows as what was planned), `stop_action`, and `pause_action` for a step that can only go on later (a
waitlist invite, a paycheck that has to land): the action waits under Scheduled until the day
it names, with what happens then as its headline. Only an approved action can be started. Trades, the
new-money action and 401(k) fund exchanges are the agent's to prepare, never to place: it fills
in the order on the broker's or plan's site up to the final review screen and hands over with
`your_turn` ("Review the order and press Submit"), and the owner presses Submit. 401(k)
contribution elections are the agent's to do. An investing action with no steps for an agent is
refused; it waits for Tidysum's own trading (Phase 4). Reports are append-only audit events
written as `tidysum_proposer`, and the Actions page shows where the agent is and what it needs.
A finished action is marked done on the next tick, and a later sync confirms it. When the owner
says they already did an action themselves, approved or not, the agent closes it with
`owner_did_action` and a line on what they did; it is marked done the same way.

The workflow and rules ship as a skill, [skills/tidysum-actions](../skills/tidysum-actions/SKILL.md),
and as the MCP prompt `carry_out_action` for agents without skills. `pnpm tidysum agent setup`
links it into each agent's skills folder (a link, not a copy, so a pull updates it).

Then ask it to "carry out my approved Tidysum actions", or let Tidysum start it once a day
([the daily run](#the-daily-run)).

### Actions stay current

Every action Tidysum drafts is checked against fresh data after each sync and every hour
([decision 0014](decisions/0014-actions-stay-current.md)), approved ones too, as long as no agent
is part way through them. What the owner approved is redrawn from the finding as it stood then
(`proposal.drafted_from`), so a reworded step in a new version isn't a change:

- **Still the same, or amounts within 5%:** nothing changes. The yearly value always follows.
- **Amounts moved further, but none up by more than 10%:** the steps follow and the approval
  holds (`proposal.refreshed`). So do new days.
- **Anything else** (a different percent, fund, product or step, or much more money): the action
  goes back to the owner with the new numbers and says so on its card (`proposal.revised`). A run
  an agent stopped before doing any step starts over once it's approved again.
- **What it fixes went away** for a day (or the owner dismissed it): the approved action is
  withdrawn.

Figures recorded by hand (a 401(k) year-to-date total, an IRA year) can only be as fresh as the
last time someone recorded them, so the agent checks what an action rests on against the site
each time it starts one. If something changed, it records the fresh figure and stops, and the
hourly pass redoes the action from it.

## Actions with a day

Some fixes have a date ([decision 0006](decisions/0006-scheduled-actions.md)): next year's
401(k) percent can only be set after this year's last payday, and a paystub can only be checked
once it's out. An action can carry `not_before` (the first day it may be carried out) and `due_by`
(the last day it still does its job). Past that day it isn't handed to the owner's agent, unless
the owner approved it on that day or later: they saw the day had gone and want it anyway, so the
agent gets it with `check_first`, to see that it still does its job before anything else. The owner approves it on the Actions page whenever they
like, ahead of time included; an approved one waits under **Scheduled** until its day, then moves
to In progress, and `start_action` refuses it before then. Detectors set the days when they know
them (`retirement_rate` does for next year's percent). Agents add one with the MCP tool
`schedule_action`, typically a follow-up check after a change (`follows_up` names the action it
checks, and finishing the check confirms that action: no sync can see a 401(k) election); the
owner adds one with
`pnpm tidysum action schedule <file>` (see `scheduled-action.example.json`). `pnpm tidysum
actions` lists the queue with the days. When what an action waits for comes early (a paycheck
that lands before payday), **Start now** on its Scheduled card, or `pnpm tidysum action
start-now <id>`, moves its day to today (logged as `proposal.started_early`); an approved one is
then due, and Tidysum starts the owner's agent on it at its next hourly check.

An action can also wait for calm markets ([decision 0008](decisions/0008-calm-markets.md)):
`wait_for: "calm_markets"`, for a sale whose money goes straight back into the market. While
`tidysum serve` runs it records past VIX closes from FRED (`VIXCLS`) at most every twelve hours
and today's level from Cboe's delayed quote every hour, into `market_reading`. Markets are calm
when the last five closes are each at or below 20, none of the last fifteen is above 25, and the
newest is at most four days old. Until then an approved one waits under **Scheduled**; the first
calm hour it turns due, the owner is notified, and an agent action goes to the owner's agent. If
markets turn jumpy before it's done, it waits again and the owner is told. The brokerage-window
move waits this way.

While `serve` runs it checks the days every hour (`pnpm tidysum due` runs the check once): it notes
in the audit log, and tells the owner with a notification (`TIDYSUM_NOTIFY`), when an action comes
due, the day before its last day, and when it's past due. Sign-up bonuses never notify: they are
optional, and wait on the Bonuses page until the owner looks. On a Mac the notification comes from
Tidysum.app when it is installed (its icon, and a click opens the page), else from `osascript`.

### The daily run

If `TIDYSUM_AGENT_COMMAND` is set, Tidysum also wakes the owner's own agent once a day for a
check-in: the agent drives, the owner approves. It looks everything over (stale product facts,
then the actions), puts the actions waiting for approval in the order the owner should decide
them (the MCP tool `order_actions`; the Actions page says so under the list, with the agent's
reason), rewords any agent-suggested action that reads badly (`reword_action`: title and
rationale only, while it waits for the owner; the old words stay in the audit log), changes or
takes back one that no longer fits (`revise_action`, `withdraw_action`: only an agent's own
suggestion, only while it waits, and the owner sees why), and carries out everything they approved that is ready for it: actions with no day,
scheduled ones that came due, ones back from a pause, ones a run left part done, and ones they
approved on or after the last day. `pnpm tidysum
work` (or the MCP tool `todays_work`) shows that list. The check-in starts in the first of
`TIDYSUM_AGENT_HOURS` (default 8 to 21) while Tidysum is running, every day, ready work or not; it
runs again that day only when something new is ready (an action approved or come due since),
never while its last run is still going, and hands one action over at most three times between
pauses. Approving an action starts the agent on it five minutes later (several approvals in a
row make one run), within its hours. If the computer slept through the morning check-in, it runs
as the computer wakes, still once a day. A check-in that didn't put the waiting actions in order
(its agent couldn't reach Tidysum, say) is started again on the next hourly pass, up to three times
a day. The Actions page shows when the agent last checked in
and checks in next, what it said last time, and a **Wake agent now** button that starts a
check-in at once, whatever the hour (`POST /api/agent/wake`; it doesn't use up the three tries).

An agent that runs on a schedule of its own instead (a scheduled task in its own app, which keeps
the owner's chats with it) sets `TIDYSUM_AGENT_COMMAND=off` and opens each check-in itself with
the MCP tool `start_check_in`, which returns the same request, then closes it with
`finish_check_in` and its summary (decision 0031). The Agent page shows those check-ins like the
ones Tidysum starts and says it checks in on its own schedule; there is no Wake button, since
Tidysum doesn't run that agent. So the owner needn't wait for its next check-in, such an agent can
give Tidysum an address that starts it (`tidysum agent wake <address>`, decision 0032): a few
minutes after the owner approves something ready for it, within its hours, Tidysum POSTs the
request and the actions' ids there (a Claude Code scheduled task's API trigger takes it as is) and
keeps each try in the log as `agent.pinged`. The agent then opens a check-in as usual.
With no daily run that Tidysum starts and no wake address or command, approving an action for the
agent brings up a notice in the bottom right of
the page (decision 0033): how many approved actions wait for the agent and the message to tell it,
with a button that copies it. It stays until the agent starts on them or the owner hides it.

The owner and their agents share one record, Tidysum ([decision
0046](decisions/0046-one-record.md)). Every connected agent is told to start a conversation about
the owner's money with `catch_up` (decisions, what the owner did on the pages, what waits, what's
scheduled, reminders) and to write back what was new in the same turn: `record_decision` adds a
dated line under "What I decided" in the instructions, `note_on_action` puts the owner's words and
where things stand on the action's card, and `add_reminder` puts something the owner asked to be reminded of
straight under Scheduled, with no approval (the page has no form to add one; the owner can change or
remove it there). A yes in chat shows on the card but approves nothing: only the owner's click does.

The owner talks to their agent in its own app. When they mention a worry, an idea, a plan or a
fact that matters later ("my rent goes up in March"), the agent saves it to Tidysum with the MCP
tool `save_owner_note`, because the daily check-in is a fresh session that remembers nothing of
that chat. Each check-in works on the open notes (`owner_notes`) and records what it did with
`update_owner_note`. The owner talks to the agent in its own app, so Tidysum shows no separate list
of notes: the Agent page's timeline, "Audit log", shows each note the agent saved with its
replies beneath it, among the check-ins and the agent's other work.
When the owner asks the agent to keep an eye on something only a look outside Tidysum can tell (a
provider's site back after an outage, an offer returning), the agent starts a watch (`add_watch`,
decision 0041). Each daily check-in looks once (`list_watches`, `check_watch`) and says nothing
while nothing changed; the look that finds it happened ends the watch, and Tidysum's next hourly
pass sends the owner a notification with what the agent found. The Agent page lists what is
watched under "Watching", with a Stop button.
Work an agent does outside Tidysum's tools (a check in the owner's browser, a setting changed at a
bank) shows there too once it reports it: the MCP tool `log_work`, or `tidysum agent did "<what
it did>" --where <site> --as <agent>` for an agent that can't call Tidysum's tools. Every open
page asks for news every 15 seconds (`GET /api/changes`) and fetches its data again when a sync
landed or anyone wrote something.

The check-in also looks the pages over ([decision 0026](decisions/0026-pages-stay-right.md)):
`review_screens` gives what each page shows and what Tidysum's own screen checks found wrong; the
agent fixes what its tools can and reports the rest with `report_problem`, which shows in the
Agent page's history until it is closed (`close_problem`, or `tidysum problems close <id>`). The
screen checks are rules every page keeps: a charge agrees with its yearly cost, a card's payment
or a bill paid by hand isn't listed as an autopay, an autopay that moved shows its new account,
Cash and Investments count the same bank cash, Done holds only what the owner approved, no action
leaves the owner a look-up their agent can do, every connection synced lately. `serve` runs them
after every sync and hourly and records each problem as it starts and clears; `tidysum screens`
runs them now. The tests run them on the demo household, so a change that breaks one never ships.

The check-in also weighs ideas, the way an adviser would ([decision
0042](decisions/0042-ideas-for-the-agent.md)). Tidysum's own checks only turn what they find into
actions; what it sees but leaves to judgment is in `list_ideas`: a cash account that adds $50 a year
or more on the bank cash that stays in the bank, even beside the account you picked, or one whose
best rate needs your paycheck moved. The agent suggests the ones that fit you (`suggest_idea`, with
Tidysum's own steps and value and its reason beside them, and a later first day when it should
wait) or passes for now with why (`pass_on_idea`). The Cash page shows that reason beside the
option, and the idea comes back on the day the agent named, or sooner once it is worth $50 a year
more.

The command is any agent's: Tidysum runs it with `/bin/sh` and passes the request in
`TIDYSUM_AGENT_PROMPT` and the actions' ids in `TIDYSUM_ACTION_IDS`. The request asks for today's
work through `todays_work` and the tidysum-actions skill (or the `carry_out_action` prompt), and
says nobody is watching, so the agent hands every sign-in, code and Submit button over with
`your_turn` and goes on to the next action. `tidysum agent setup` sets the command for the first
connected agent that has one, when none is set; `.env.example` has examples. Give any other agent Tidysum's MCP server
and a browser, allowed to run without asking. `serve` reads both settings from `.env` afresh every
hour, so changing them needs no restart.

Each action's card on the Actions page has **What your agent did**: every time Tidysum handed it
over, every report the agent sent (all its runs), and how each run Tidysum started ended, with the
end of what the agent printed (most agents print a summary when they finish). The agent's own app
still has the whole conversation; this is the part that matters for the action, in one place.

## Workplace retirement plans

Plaid shows a 401(k)'s holdings but not the elections behind them. Record what the plan's site
shows with `pnpm tidysum workplace set <account_id> <file>` (`workplace.example.json` is the
shape: pay, contribution percents and year-to-date total, the match, where each paycheck is
invested, and every fund in the plan with its yearly cost). Keep the real file as `workplace.json`,
which git ignores. With investing enabled, three detectors price it:

- **retirement_rate:** contributions that fall short of the year's IRS limit (pre-tax money saves
  tax only in its own year), or that reach it before the last paycheck (later paychecks get no
  match unless the plan trues up). In the last two paychecks of a year it looks at next year,
  and that action waits until the day after this year's last payday. Paydays are the usual ones
  (the 15th and the last day, or the last day, moved back to the Friday before a weekend) unless
  `pay.pay_dates` lists them; pay every one or two weeks needs `pay.last_pay_date`, and
  `pay.cutoff_days` is how far ahead of a payday payroll needs a change. When the plan elects bonus
  pay separately (`contributions.bonus`), next year's action keeps the bonus at the match's
  percent and fills the limit with base pay (less the bonus's share when `pay.bonus` is known), so
  an early bonus of any size can't reach the limit before the last paycheck; after the bonus is
  paid, record the year-to-date total again and the this-year check sets base pay to land on it.
- **fund_fee:** a plan fund that costs more than a faithful copy of it in the plan's own index
  funds (decision 0007). The copy is built from what the fund actually holds: its lineup `mix`,
  by sleeve (`us_stocks.large`, `us_stocks.small_mid`, `intl_stocks`, `bonds`), and for a
  target-date or other several-sleeve fund the fact sheet it came from (`mix_source`) and its date
  (`mix_as_of`, re-read after about a year). Each sleeve goes to the cheapest plan fund holding
  exactly that sleeve. No recorded mix means no swap and a note asking for the fact sheet; a
  sleeve the plan has no fund for means no swap either. The action shows the fund's holdings and
  the copy side by side, then swaps it inside the plan.
- **brokerage_window:** money in the plan's brokerage window (Schwab PCRA and the like, linked as
  its own account and paired with the plan's lump by `src/portfolio/overlap.ts`). Each fund in it
  is copied the same way, from its `mix` in `catalog/securities.json` (an S&P 500 fund is
  `us_stocks.large`); a fund the plan can't copy (a real estate fund, with no real estate fund in
  the plan) stays in the window, unless the owner lists its ticker in `window_also_sell`: then it
  is sold too and its money goes in the same split as the rest. It's priced as what the moved funds cost (`expense_ratio` in the
  catalog) over their copy; the bigger reason is nothing to trade by hand. The action sells the
  funds that can be copied and puts the cash back into the plan's index funds, tax-free inside
  the plan. While the plan still reports money in its window but no linked account matches it
  (the two are priced on different days and drift apart in a fast market), the finding is left
  as it is: only the window's funds leaving counts as the move being made.

Plaid sometimes reports a ticker-less plan fund under an unrelated security (a 401(k)'s large-cap
index fund showing up as a small mining stock with its ticker). List each one in
`holding_names` as `{ "reported": "<name or ticker Plaid shows>", "fund": "<lineup name>" }`,
from what the plan's own site shows; Tidysum then reads that holding as the lineup fund everywhere.

The new-money action also says how each paycheck should be invested in the plan, in its cheapest
fund per bucket. `allocation.new_money_max_share` in the policy caps how much of each
contribution one bucket takes while the mix catches up (once on target, contributions follow the
targets uncapped). A bucket with `taxable_new_money: false` (asset location, such as bonds) is left
out of the new-money split, which is what a taxable brokerage buys; the accounts that hold it, such
as a 401(k) mirroring a target-date fund, fill it. An owner who wants paychecks to match one
of the plan's funds instead sets `paychecks_mirror` to its name: paychecks then copy its recorded
mix sleeve by sleeve (decision 0007), and the window's paycheck share goes there too, as does
the money moved out of the window (decision 0008). Limits live in `src/retirement/limits.ts`, to be
updated each November from the IRS's news release; the screen check `actions.irs_limits_are_current`
fails from December 1 while next year's are missing or still a projection.

## IRAs

With investing enabled, **roth_ira** prices unused Roth IRA room for each tax year still open
(the year itself, and last year until April 15): the tax its growth would pay in a taxable
account, at an assumed 7% a year and the federal capital gains rate. Above the Roth IRA income
limit (estimated from the workplace plan's pay, or recorded) the action is a backdoor Roth:
contribute to a traditional IRA, convert it to Roth, and keep no pre-tax IRA money on December 31
(pre-tax money found in a traditional, SEP or SIMPLE IRA is rolled into the 401(k) first). The
owner's agent carries it out. Plaid can't say which tax year a contribution counts for, so a
finished IRA action records itself in `ira_year`; record other contributions with
`pnpm tidysum ira set <file>` (`ira.example.json` is the shape). Its `traditional_contributed` is money
on its way to a Roth, so leave a deductible contribution you mean to keep there out of it.

Some brokerages match IRA contributions with their own money (`src/retirement/iraMatch.ts`, with
the terms' source and the day they were checked). When the IRA the contribution lands in is at one,
the finding adds the match to its cost, at the better of the free rate and a paid membership's
rate less a year of the membership. In a backdoor Roth the match arrives in the traditional IRA
as earnings, so the action waits for it and converts it too, and its tax is counted. Robinhood:
1% for everyone, 3% with Gold ($50 a year or $5 a month, kept a year after the first Gold
match), only on contributions from a linked bank, credited within about a week, and charged back
if the money leaves Robinhood within 5 years. A membership the owner already pays for
(`memberships` in the IRA year, like `["Robinhood Gold"]`) isn't counted against the match, and
the action doesn't ask to turn it on.

## Instructions for your agent

The policy is the numbers; instructions are the why, in your words, like an AGENTS.md for your
money: what it is for, goals, where each dollar goes, the rules you keep and how you like to work.
Write and edit them on the Agent page (Markdown). Agents read them with `get_instructions` before
they suggest or do anything, and follow them. [instructions.example.md](instructions.example.md)
shows the shape. The target mix and cash buffer come from your money style (Investments page), and
what each account is for is its job on the Accounts page, so neither needs repeating there. Your
agent writes those jobs (`set_account_job`, on its daily run) and keeps them current; rewrite any
on the page, or with `tidysum account job <account_id> <text>`, and the agent leaves yours alone.

An everyday account you keep open on purpose, say a checking account at a big bank, can keep a
floor with its job: the money to leave there. Your agent sets it from the bank's own fee page and
your account's waiver status (enough to waive the monthly fee, or what the card payments and
bills drawn from it need) and says why in the job. Tidysum then suggests moving only what is above
the floor, never the whole account, and the Accounts page shows "Keeps $1,500" next to the job. To
set it yourself: `tidysum account job <account_id> <text> --keep 1500` (`--keep none` removes it).

From the command line: `pnpm tidysum instructions set <file>`, `show` and `clear` (`plan` is the
old name and still works). With `TIDYSUM_PLAN_FILE` in `.env`, `deploy/macos-setup.sh` loads that
file only while nothing is stored yet, so edits on the page are never overwritten by a deploy.

## Research sleeve (investment-miner)

A small, capped slice of the portfolio for picks from investment-miner, a separate research tool
the owner runs (Python, SQLite), kept apart from the core allocation. Add it to the policy:

```json
"research_sleeve": { "cap": "0.05", "tickers": ["TICKER"] }
```

`cap` is the most of investable assets (every investment account, plus holdings entered by hand)
the sleeve may hold, at most 0.25. `tickers` are the positions held as sleeve picks: they count
toward the cap and are left out of the core buckets, and a ticker can't be in both. Investment
advice, so all of it only runs for users with investing enabled.

Tidysum never reads the miner's database. Set `TIDYSUM_MINER_DIR` to its directory and
`tidysum research import` (and `serve`, every `TIDYSUM_MINER_INTERVAL_HOURS`, default 1) reads its
runs through its own read-only CLI: `list-runs`, then `export --run <id> --format json` for each
watchlist's newest current run. Only export `schema_version: 2` is accepted. A run is current when
it **completed**, or when it is **partial** but fetched at least 90% of its sources (the export's
`run.coverage.ratio`): the miner marks a run partial when even a few of its hundreds of price
fetches fail, which is most institutional runs. Thinner partial runs and failed, running or legacy
runs never are; the next older usable run is shown instead, and the page says why. Each run's id,
as-of time, status, share fetched, scoring version and limitations are kept with its top 50
candidates and a short evidence summary for each. Institutional lists also show their biggest
drops: of those top 50 conviction picks, the ones furthest below their 52-week high.

**Scan now.** The Investments page's _Scan now_ button (and `tidysum research scan`) asks the
miner's own API (`TIDYSUM_MINER_URL`, default `http://127.0.0.1:8000`) to scan every
institutional watchlist, signing in with the `AUTH_PASSWORD` in the miner's `.env`. The miner runs
one scan per product at a time, so a press during a scheduled scan just shows that scan's
progress. When no scan is left running, Tidysum imports the new runs. Scans take about 15
minutes; `tidysum research scan assets` scans the asset watchlist instead.

Without `TIDYSUM_MINER_DIR` none of this shows: the Investments page has no research section, and
agents get neither `get_research_candidates` nor the research part of the server's instructions.

`tidysum research`, the MCP tool `get_research_candidates` and the Investments page show the
sleeve against its cap and the ranked candidates, with the run's age and a warning when the newest
run is over two weeks old. A ticker the owner already holds shows once, tagged. A miner score is
research evidence, not a target weight or an instruction to trade, and `check_policy` and the
tool both say so. Proposals may buy into the sleeve only with new money (a proposal that also
sells is blocked) and only up to the cap, counting the buy itself; a buy of a ticker the miner ranks
and no bucket lists counts as a sleeve buy.

On a Mac, `deploy/macos-setup.sh` also runs the miner's API server on 127.0.0.1:8000 as a launchd
agent when `TIDYSUM_MINER_DIR` is set. Its built-in scheduler runs the scans in the miner's
`config.yaml` (weekdays after the US close, UTC); only run one scheduler per miner database, so
stop the agent before running the miner's own `just serve`. The miner drops a scheduled scan it
missed by more than an hour, which happens whenever the computer is asleep at that time. So
`serve` checks every hour and as the computer wakes: when the latest weekday's scan time passed
over 70 minutes ago and a watchlist that ran in the two weeks before has had no scan since (a
failed or interrupted one doesn't count), it
asks the miner's API for that evening's scans, assets then institutional, once per missed
evening. It reads the times from the miner's `config.yaml` and leaves the timing alone when the
miner's scheduler is off or uses another time zone or other days. A deploy restarts the miner's
agent only when its agent file, its code (git `HEAD`) or its dependencies changed, since a restart
interrupts a running scan. The first time, it backs the miner's
database up to `~/Library/Application Support/tidysum/investment-miner-backups/`, since the
miner upgrades an older database on start.

## Policy and proposals

Your rules are a policy: cash buffer, card payoff, extra debt payments, target allocation,
Robinhood agentic funding, and optional hard caps. Write one as JSON (start from
`cp policy.example.json policy.json`, git-ignored) and load it with `pnpm tidysum policy set
policy.json`. Policies are stored per user in the database; each distinct content gets a version
id (sha256), the latest one set is active, and every proposal records the version it was checked
against.

```sh
pnpm tidysum policy show  # the active policy
pnpm tidysum check        # deterministic checks: cash vs buffer, card statements, allocation drift
pnpm tidysum proposals    # what agents have proposed
```

The cash buffer is a fixed amount, months of spending, or the bills due before your next paycheck
plus a margin (decision 0028), and you can change it alone, keeping the rest of your rules:

```sh
pnpm tidysum policy buffer bills --plus 1000  # upcoming bills + $1,000 cushion
pnpm tidysum policy buffer months 3           # three months of spending
pnpm tidysum policy spare-to <account_id>     # where cash above it goes (default: biggest taxable brokerage)
```

A paycheck counts as possibly in from two bank days before payday (some banks pay early), and from
then on the buffer covers the bills until the payday after. Everything expected over the next two
months is in one ledger ([decision 0040](decisions/0040-upcoming-money.md)): paychecks, autopays,
bills paid by hand, card statements, and one-offs you or your agent write down (a trip, a tax bill).
The buffer holds the one-offs going out before the next paycheck; agents read it with
`get_upcoming_money` and write with `add_upcoming_money`.

```sh
pnpm tidysum upcoming                                         # the ledger and how low bank cash gets
pnpm tidysum upcoming add 2027-01-05 1200 out "Flights home"  # a one-off the buffer then holds
pnpm tidysum upcoming remove <id>
```

### Money styles

A money style fills the policy from a well-known way of running money (decision 0009): its cash
buffer, card and debt rules and target mix replace yours where it has a view, and your accounts,
limits, research sleeve and asset location stay. The policy records which style it came from
(`style`), and the Investments page and `get_policy` say what you changed since.

```sh
pnpm tidysum policy styles [--age 35]                 # every style and what it would change
pnpm tidysum policy style adviser_standard --age 35 --dry-run
pnpm tidysum policy style debt_free_first             # fill the policy from it
```

Styles use three policy rules that hand-written policies can use too: `debt.extra_payments:
"smallest_balance"` (the debt snowball, mortgages left out), `cash.buffer_while_in_debt` (a
smaller buffer while there is consumer debt, so spare cash goes to it), and
`cards.avoid_credit_cards` (no suggestions to open cards or move bills onto them).

Apart from any style, `preferences.no_crypto` leaves crypto out (decision 0022): cards paying
rewards in crypto count as earning nothing and are never suggested, and proposals to buy coins or
crypto funds are blocked. Styles keep it. It has no switch on the page: tell your agent, which
turns it on with `pnpm tidysum policy prefer no-crypto on` (or run that yourself).

`preferences.own_picks` is for owners who pick their own investments (decision 0043). There is no
target mix: no drift finding, no split for new money, no moves, and no fund named as the place for
idle cash. The Cash page shows all the cash there is, and agents get `free_to_invest` from
`get_allocation`: how much
cash could be invested today and where it is (bank cash above the buffer, uninvested brokerage
cash, funds that hold only cash). Turn it on with `pnpm tidysum policy prefer own-picks on`; picking
a money style with a mix turns it off.

Agents get `get_policy`, `check_policy`, `list_styles`, `list_proposals` and `create_proposal` over
MCP. Only the owner switches styles.
`create_proposal`, the reports on approved actions above and the record they share with the owner
are the writes an agent can do. They run as `tidysum_proposer`, a role that can insert proposals and audit events,
add a line to "What I decided" through one database function, and write the few facts the owner tells
their agent (cards, upcoming money, accounts with no link, transactions from a bank's file), and the policy engine stores a proposal
that breaks a limit (cash buffer, caps, overpaying a card) as `blocked` with the reasons. The
admin page shows each proposal on the finding it fixes (by `finding_key`), where the owner can
approve or dismiss it. Approving checks the proposal again against the active policy and the
latest data, records `approved` with that evidence, and executes nothing. `audit_event` is
append-only, enforced by a trigger, and has no foreign keys, so it outlives what it logs.
Execution is Phase 4, and must check once more before moving anything.

Leaving is one step (decision 0002, principle 9). `tidysum item remove <item_id>`, or Remove on the
admin page, revokes a connection at Plaid and deletes its accounts and everything synced from
them, along with proposals that named those accounts; findings that relied on them are
withdrawn, never counted as fixed. `tidysum user delete <user_id> --yes` does that for every
connection and then deletes the user. Audit events stay for at least 7 years.

Each proposal also records its category (`cash`, `card`, `debt`, `securities` or `spending`), the
`check_policy` finding it fixes and what it should save or earn per year, and its audit event
keeps the exact data it was checked against. Allocation checks and trade proposals are
investment advice, so they only run for users with `investing_enabled` (the operator; `tidysum
user add <name> --investing` for someone managing their own money).

## Better accounts

`pnpm tidysum products` (and **Cash accounts** on the admin page, and the
`compare_products` MCP tool) compares every checking, savings, money market and cash management
account with the products in `catalog/deposit-products.json` and says how much not switching
costs per year.

- **What you earn now is observed, not assumed.** Interest is the account's own
  `INCOME_INTEREST_EARNED` credits over the last 365 days; fees are its maintenance, overdraft
  and NSF fees. Less history is annualized. The balance is the average of the last 90 days of
  daily balances, rebuilt from transactions (see below) when they cover all 90 days, otherwise
  from the snapshots synced so far. One exception: an account Tidysum recognizes as a catalog
  product (same bank, same kind) earns at least that product's published rate, so a new account
  isn't taken to pay nothing before its first interest posts.
- **The bank you picked stays picked.** When you pick a product for an account's spare cash
  (SoFi, because it takes your paycheck, say), an account you hold at that product counts at its
  direct-deposit rate and is never told to move somewhere else.
- **What you could earn comes from the catalog.** Each product has its APY tiers, any condition
  for a higher rate (direct deposit, say), fees, the provider's page as `source_url`, the bank's
  printed `rates_as_of` date and the `verified_on` date someone last checked that page. A rate
  more than 30 days past `verified_on` is flagged stale. Promotional boosts and sign-up bonuses
  are left out.
- **Updating rates:** your agent does it (see [Where the numbers come from](#where-the-numbers-come-from)),
  or edit the file: open each `source_url`, change the numbers and both dates, and commit. The
  catalog is read on every request, so `tidysum serve` picks it up without a restart.
  `TIDYSUM_PRODUCTS_FILE` points at a different file.

- **All your cash is on the page.** Under the bank accounts, the Cash page lists the cash outside
  them, and its total counts both: uninvested cash and money market funds in brokerage accounts and
  IRAs, funds that hold only cash, and payment app balances. They are the amounts Investments and
  `free_to_invest` use (`cashInAccounts` in `src/portfolio/freeToInvest.ts`), plus backdoor Roth
  money waiting to be converted, which is cash but not free. A workplace plan's cash stays out, and
  so do CDs and HSAs; the buffer is measured on the bank accounts alone. `compare_products` has it as `elsewhere`.
- **Money on its way counts once.** A brokerage often shows a transfer days before the bank does.
  Until the bank shows it leaving, the Cash page takes it off the bank account and says how much is
  on its way out. Tidysum knows of it from an action reported done (for up to 10 days), or, when
  you moved an account's whole balance yourself, from a brokerage's cash rising by exactly that
  (`src/policy/arrivals.ts`, for up to 7 days). Any other rise in a brokerage's cash
  could be a sale or a paycheck, so Tidysum doesn't guess: part of a balance or a round amount
  moved by hand counts in both places until your bank shows it leaving. If an action suggested the
  move, telling your agent you made it, or ticking its step, settles it at once.

The headline is the best gain per account summed, with conditions met; a second total uses only
rates that need no conditions. Figures are before tax.

## What idle cash has already cost

`pnpm tidysum cash-history` (also `idle_cash_history` over MCP and **What idle cash has cost you**
on the Cash page) looks back instead of forward: what the cash above your buffer lost, day by day,
over up to the last 730 days.

- **Balances are rebuilt, not fetched.** Plaid has no balance history, so the balance at the end
  of each day is the latest synced balance plus every posted transaction after that day. Balance
  snapshots synced earlier are compared with the rebuilt series, and a difference over $1 is
  flagged, since it means a transaction is missing. A snapshot may match the day before instead,
  because banks often add a deposit to the balance a day after its date.
- **Idle is above the buffer.** Each day, the total across the policy's cash accounts minus the
  policy's cash buffer. With no policy there is no buffer.
- **The benchmark is the catalog.** Every savings and cash management product in
  `catalog/deposit-products.json`, at today's rate with no conditions, compounded daily. Rates
  were higher in 2024 and 2025, so the loss further back errs low. Interest actually credited on
  the cash accounts is subtracted.

## Credit cards

`pnpm tidysum cards` (also `compare_cards` over MCP and **Credit cards** on the admin page) takes
the last 365 days of purchases from linked cards and bank accounts, works out what your cards
earn on them, and ranks every card in `catalog/credit-cards.json` you don't have by what it would
add per year after its annual fee. It also picks the best set of cards to add, one at a time
while each still pays for itself. `pnpm tidysum card-for --merchant "Whole Foods" --amount 80`
(`best_card_for_purchase` over MCP) says which of your cards to use; the category comes from your
past purchases at that merchant, or pass `--category`.

- Spending categories are Tidysum's own (dining, groceries) and map to each data source's codes
  under `codes`; today that is Plaid's personal finance categories, which read straight off
  synced transactions. Transfers, loan and card payments, income and bank
  fees are not spending. Rent, taxes and donations only count for cards with a rate for them.
- Points are valued at their cash or statement-credit value. Portal-only rates, rotating
  quarterly categories and welcome bonuses are left out. Caps are honoured.
- Your cards are the linked card accounts plus any you add by hand (decision 0017). Linked cards
  are matched to the catalog by the name the bank reports. When that name is too generic, the
  card counts as 1% back until your agent works out which card it is (`todays_work` lists it,
  `identify_card` records it in `card_assignment`; `pnpm tidysum card-set <account_id> <card_id>`
  does the same from a terminal). `--card <account_id>=<card_id>` (or `cards` over MCP)
  overrides it for one run.
- Cards come in on the Accounts page, like every account. A card no bank link can show is added
  by your agent (`add_card`, or `pnpm tidysum card-add <card_id>` from a terminal): tell it which
  card you have. It counts for which card to use and which new cards would pay for themselves,
  but brings no transactions. Remove any card with its trash button, `pnpm tidysum card-remove
  <id>` or `remove_card`: a card added by hand is deleted, and a linked one stops counting as a
  card while the bank stays linked and its spending still counts. Nobody edits a card in place; a
  wrong one is removed and the right one added (adding a linked card you removed brings it back).
- Purchases on cards that aren't linked can't be seen, so link every card you use.
- When cards charged interest in the last year, the report says so first: interest on a carried
  balance outweighs any rewards.

Every product and card answer carries the same disclosure: Tidysum takes no referral or affiliate
money, and rankings use only what a product would gain you.

### Your credit

`pnpm tidysum credit` (`get_credit` over MCP, each card's row in **Cards** on the Spending page) shows how much
of your card limits you use, each card's share and what closing it would do to the total
([decision 0034](decisions/0034-credit-report.md)). Limits come from linked cards (Plaid's
balances.limit), balances from each card's last statement where the bank reports one, since that
is what the bureaus see. Tidysum never pulls credit itself: your agent reads your own free report
from a site you're signed in to (a bureau's free account, annualcreditreport.com, a card issuer's
credit page) and records it with `record_credit_report`, or you record one with
`pnpm tidysum credit record report.json` (the same JSON). The report adds what Plaid can't see:
when each account was opened, open cards at banks you haven't linked, cards opened in the last 24
months, hard inquiries, late payments and the score. `todays_work` asks the agent for a new one
every 90 days; when it needs you to sign in, it says so with `credit_report_waiting` and the
Actions page shows it under Your turn (from the day it can be done, when the agent names a later
one, and not while an action for the report is open: the action brings it up on its day). Only the score, dates, limits, balances and the last digits
of each account are kept: never an SSN, an address or a full account number.

## Spending

The Spending page shows where the money went over the last year, and what keeps charging
(decision 0018), then how you pay for it: **Cards** lists your cards, the spending each one earns
the most on, where each balance gets paid off from, its limit and how much of it you use, then
cards that would pay you more, all in one section (decision 0025; there is no separate Cards
page, and `#cards` and `#credit` links land there).
The page has two halves, your spending (right under the page title) and Your cards; each starts
with its figure, what you could save and the moves that get you there, or one quiet line when
there's nothing to change. Each section below folds to one line with its
headline and opens by itself only when something in it needs you (decision 0027). Cards that
would pay you more shows open whenever a card would add money, and isn't there when none would. It reads synced purchases on cards and bank accounts alike; transfers, card and
loan payments, pay and bank fees aren't spending. One place decides that for every page and the
cash buffer (`src/spending/counts.ts`, decision 0047):

- A purchase the bank gave no category (an imported file, a bank that sends none) counts, under
  **No category yet**. What its description plainly says is money moving (a card payment, a
  transfer, pay) is left out as if the bank had said so.
- A payment the bank sent back is left out with the credit that returned it: same account, same
  amount, and the credit says it's a return or is filed as a bank fee with no such fee before it.
- **Change** beside any payee files it under another category, or as not spending. It goes for
  every payment to them, past and coming, and no sync undoes it. That is also how a transfer that
  was really spending (rent by Zelle, a sitter on Venmo) starts to count; money back from that
  payee then comes off it. Your agent can file one too (`set_payee_category`), never over yours.
  Where a payee covers different things (some banks call every Venmo payment just "Venmo"), pick
  one payment in the same dialog to file it by itself (decision 0050). Your agent can do that from
  a receipt, and say who it went to (`set_payment_category`).
- **Not counted as spending**, under the categories, lists what was left out with totals:
  transfers, card and loan payments, bank fees, payments sent back.
- When you paid a card before its purchases here begin (some banks share only 90 days), or pay a
  card that isn't linked, those purchases can't be shown. What you paid the card counts instead,
  as **Purchases not shown here**, so the total is close; it can include interest or an older
  balance. The page names the card and the amount, and lists every account that starts late.

- **Where you spend**: the year by category (rent apart from bills, groceries apart from eating
  out), each as a monthly average split between cards and bank, with its top payees. A category
  says it moved when its last three full months (never the month under way, which is still being
  spent) differ by at least $25 a month and a fifth from the same three months a year earlier, or,
  without two years of history, from the nine full months before them, and each of the three
  months is on that side. Each side is its median month, so one big purchase doesn't move it.
  It says so only when the whole span can be seen: not for a category bought partly on an account
  that starts later or has gone quiet, and for none while a card's purchases aren't here, since paying with another
  card would look like a change in spending. Travel, rent, taxes and giving come
  in lumps and never say so. The card section further down the same page works from the same purchases.
- **What keeps charging**: payees paid about every month, three months or year (three charges,
  two for yearly), as subscriptions or bills. A fixed price is priced a year at its latest
  charge; a bill that moves, like electricity, at its recent average, and a card's payment at
  its last three. Ones that stopped in the
  last four months are listed as stopped.
- Tidysum finds two things on its own, each a finding with a yearly cost and an action for your
  agent: a price that went up in the last year (`price_increase`, not rent), and the same service
  charged to two accounts (`duplicate_recurring`).
- Whether a subscription is still worth it is your agent's call. In its daily check-in it calls
  `get_spending` and reviews each charge it hasn't seen, or whose price moved, with
  `review_recurring`: keep, cancel (`recurring_cancel`) or cheaper with what it saves a year
  (`recurring_cheaper`). Its reason shows beside the charge. Cancel and cheaper become actions
  you approve on the Actions page; nothing is cancelled before that, and **No thanks**
  keeps it. A review you wrote yourself is never overwritten.
- A finding counts as acted on when the charge stops, gets cheaper or drops to one account.
- **Recurring payments** (decision 0021): that list is every autopay, with what leaves a bank
  account the same way without buying anything added in its own groups: a loan, a transfer into
  investing, and the bills you pay by hand each time. Each row says which it is ("Autopay" or
  "Paid by hand").
  Paying off a card shows by its card under **Cards** instead ("Paid off from ...", decision
  0024). Each row says the account it's paid from and when the next one is due; the
  buttons above the list show one account's payments at a time. **Change** picks another linked
  bank account or card (a card can't pay a card, a loan or an investing transfer). That pick is
  your yes: it becomes an approved action at once, your agent changes the payment method on the
  payee's own site, stopping for the sign-in or the card's number, and Tidysum confirms it when a
  charge comes from the new account (or, after the agent finished, when the charges stop on the
  old one, for banks that share no transactions). Picking the account it's paid from now takes
  back a move that hasn't happened yet. Your agent can suggest a move too
  (`suggest_autopay_switch`, from `get_spending`'s `pay_from`); that waits for your approval.
- Once an autopay moved, its row says where the **next** payment comes from and where the last one
  came from (decision 0024): a move your agent finished, or one it recorded with
  `record_autopay_source` because the data can't show it (a bank that shares no transactions, a
  move inside a bigger action). A newer charge from another account wins. A bill you pay by hand
  each time (your agent records that too) isn't an autopay: its row says "Paid by hand" and has
  no **Change**.

## Where the numbers come from

Every rate, fee and APR Tidysum shows comes from the provider itself or from US government data.
No comparison site, aggregator or referral feed is ever the source: those are paid when you open
an account, which bends what they list.

**Public data, fetched by itself.** `tidysum serve` fetches each source when it's due (`pnpm
tidysum facts refresh` does it now; `pnpm tidysum facts` says when each last arrived). All three
are free, need no key, and may be shipped with an open-source tool.

- **What funds charge:** the SEC's [prospectus risk/return data
  sets](https://www.sec.gov/data-research/sec-markets-data/mutual-fund-prospectus-riskreturn-summary-data-sets),
  every mutual fund's and ETF's fee table, monthly. The last 13 months cover about 26,000 share
  classes with tickers (a first fetch is about 200 MB; later ones a file a month). The fee is the
  one after waivers, with the filing as its source. Unit trusts such as SPY and QQQ don't file
  it. `fund_fees` (MCP) and `pnpm tidysum fund-fees` price each held fund per year;
  `get_holdings` carries each position's expense ratio; and a catalog fund without an
  `expense_ratio` gets the SEC's. The SEC asks every request to name who is asking: set
  `TIDYSUM_SEC_USER_AGENT` to your name and email, or requests name the project's contact.
- **Card fees and APRs:** the CFPB's [Terms of Credit Card Plans
  survey](https://www.consumerfinance.gov/data-research/credit-card-data/terms-credit-card-plans-survey/),
  twice a year, about 660 cards from 150+ issuers: annual fee, purchase APRs, foreign transaction
  fee. It has the kinds of rewards but not their rates, and it is several months old when
  published. `card_terms` (MCP) searches it for any card, in the catalog or not.
- **A yardstick for cash:** the 13-week Treasury bill's yield from the [Treasury's daily bill
  rates](https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_bill_rates),
  the coupon-equivalent figure comparable to an APY. `benchmark_rates` (MCP) returns it.

**Catalog rates, kept current by your agent.** Bank APYs, card reward rates and brokerage terms
have no neutral free source, so they stay in the catalogs with the provider's page as
`source_url`. `list_stale_facts` (MCP) lists what to re-check: anything verified more than 30
days ago, and cards whose fees the CFPB's survey states differently. Your agent opens each page
itself and records what it found with `submit_fact_check`:

- `confirmed` (still right), `changed` (the new `apy`, `conditional_apy` or `monthly_fee`; a
  card's `annual_fee`, `foreign_transaction_fee` or `base_rate`) or `not_found`.
- The page must be on the provider's own site, and the agent quotes the sentence that states the
  numbers; Tidysum refuses a check whose quote doesn't contain each new value.
- Checks are stored in `fact_check` and laid over the catalog files wherever Tidysum uses them:
  `verified_on` moves to the day of the check and changed values replace the file's. A later edit
  to the file (a newer `verified_on`) wins. Product terms are public, so every user's
  recommendations use every check; row-level security records each as the agent's own user.

## Investments

`pnpm tidysum allocation` (also `get_allocation` over MCP and **Investments** on the admin page)
compares your holdings with the policy's target allocation and says where new money should go to
reach it, the way an adviser handles a client's contributions, without selling anything. It is in
percentages only: each bucket's share of the portfolio, how many points it is off target, and how
to split each new contribution. It never shows what anything is worth.

- **New money** goes only to the buckets under target, split so they reach their targets
  together: with new money worth n of today's portfolio, a bucket with target t and weight w gets
  t(1 + n) − w, where n = (their gap) / (1 − their targets). The split is in whole percents and
  says which fund to buy; `catch_up` is n, so "until about 38% more has gone in". Once nothing
  is under target, new money follows the targets. The report recomputes it on every sync, so the
  split shifts as markets move.
- **Bank cash counts above the buffer** (decision 0021). The buffer stays in the bank as
  emergency money, outside the mix. Cash above it, both today and on average over 90 days, counts
  in the bucket that holds cash, next to brokerage cash, money market funds and bonds; the page
  says how much of the mix it is, and the Cash page says the same from its side. The buffer check,
  the spare-cash finding and the mix all use this one amount (`src/policy/cash.ts`).
- **Holdings you enter by hand** cover what no data source reaches, such as Treasuries at
  TreasuryDirect. Each has a name, one asset class from the catalog and a value, per user, in
  `manual_holding`:

  ```sh
  pnpm tidysum manual set "TreasuryDirect" --class bonds --value 10000.00 [--as-of 2026-11-06]
  pnpm tidysum manual list            # names, classes and dates; values stay out
  pnpm tidysum manual remove "TreasuryDirect"
  ```

- **Holdings are put in buckets** by, in order: a ticker the bucket lists; what
  `catalog/securities.json` says the fund holds by asset class (a global ETF counts partly as US
  and partly as international stocks, from the issuer's country breakdown, with its source and
  date; a sleeve like `us_stocks.large` counts toward its class); a target-date fund by the year
  in its name, split along the catalog's glide path (plan funds like "The 2055 Retirement Fund"
  often have no ticker; an estimate for counting only, never for copying a fund, decision 0007);
  a cash equivalent; then a Plaid
  security type the bucket names. A bucket holds the
  asset classes in its name (`bonds_and_cash` holds bonds and cash) unless it lists
  `asset_classes`. Holdings that match no bucket are reported and left out of the percentages.
- **Money is counted once.** A 401(k) with a brokerage window (Schwab PCRA, Fidelity
  BrokerageLink) reports the window as one lump position, and the brokerage reports it again as
  its own account. A lump whose name says it's a brokerage window and whose value is within 3% of
  another investment account is left out, and that account's own funds are counted instead
  (`src/portfolio/overlap.ts`). The page says which account it counted once; `get_holdings` and
  `net_worth_history` leave the duplicate out too.
- **Selling to rebalance** is there for when you ask for it (`get_allocation`, the CLI), not on
  the page. **Moves** pair overweight buckets with underweight ones, largest gap first, once any bucket is
  outside `drift_band`. Each says which positions to sell, as a share of the position, from
  tax-advantaged accounts first, then losses before gains, smallest gain first, and what to buy
  in the same account: the first ticker the bucket lists that you already hold, else its first
  ticker, else the catalog's default fund for the class.
- It also shows how much is in single stocks and the largest holdings.
- **The admin page is calm on purpose**: where new money goes, then each bucket's share against
  its target, with no warning colours. It never names a position you hold, how much one is up or
  down, or anything to sell; `/api/allocation` leaves those fields out. The per-position detail is
  for `get_allocation` and the CLI.

Allocation is investment advice, so it only runs for users with `investing_enabled`. The Actions
page puts it to the owner as an action, with the split, when new money has somewhere to catch up.
`check_policy` reports the same drift, in points. Outside the drift band the drift is also a
ranked misallocation, `allocation_drift`, priced by risk (below).

## Brokerages and IRAs

Every investment account that isn't a workplace plan or its brokerage window gets three more
checks ([decision 0012](decisions/0012-brokerage-pricing.md)), with investing enabled:

- **holding_fee:** a fund that costs more than another fund holding the same thing. Only catalog
  funds with the same `tracks` count as the same thing (`sp500`: VOO, IVV, SPY ...; `nasdaq100`:
  QQQ, QQQM; `gold_bullion`: GLD, IAU, GLDM; `ftse_100`; `msci_world` ...), and only funds listed
  where you buy funds (UK-listed UCITS ETFs for a UK owner, ETFs rather than another family's
  mutual funds in the US). A theme or sector ETF that nothing else copies is never compared.
  In an IRA, ISA, SIPP, TFSA, RRSP or similar account the swap owes no tax; in a taxable account
  it is suggested below cost, or at a gain when the lower fee pays back the tax (15% federal
  long-term rate assumed) within two years. Otherwise the warning says to keep it and buy the
  cheaper fund with new money. No cost basis from the brokerage means no swap yet.
- **brokerage_cash:** cash sitting uninvested (Plaid's `CUR:USD`), priced as what the country's
  Treasury bill fund (SGOV; ZMMK, CSH2 or XEON elsewhere) pays at the cash yardstick, less its
  fee, over what the brokerage pays. Brokerage rates are in `brokerage_cash` in
  `catalog/securities.json` (Robinhood's rises with Robinhood Gold, which counts when the IRA facts
  list it under `memberships`). A money market fund used as the brokerage's cash (VMFXX, SPAXX)
  is a fund, not idle cash. The action invests the cash toward your target mix, keeping only
  what should stay cash in the Treasury bill fund.
- **spare_cash:** bank cash above your buffer (90-day average balances less the policy's
  buffer, beyond the tolerance), priced at the same Treasury bill fund over what the bank pays
  once `deposit_rate`'s move is made, so the two never count the same point twice. Your buffer
  stays at the bank you picked; the rest goes to your biggest taxable brokerage account and is
  invested toward your target mix like new money, with only what should stay cash in the fund.
  The fund takes a business day or two to get back and isn't FDIC insured. Skipped when an
  `extra_payment` claims the spare cash. Decision 0016.
- **allocation_drift:** a bucket outside the drift band, priced as the risk-adjusted return a mix
  you didn't choose gives up: ½·γ·dᵀΣd of what the buckets hold, with Σ from J.P. Morgan's
  long-run volatilities and correlations (`risk` in the catalog) and γ how much return your own
  target asks per unit of risk. It never predicts one class beating another, and the new-money
  action, which fixes it without selling, carries the price.

## Misallocations

`pnpm tidysum misallocations` (also `find_misallocations` over MCP and the top of the admin page)
runs every detector and lists what is costing you money, ranked by cost per year:

| Detector           | Category   | Finds                                                                                                                      |
| ------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| `deposit_rate`     | cash       | a cash account earning less than the best catalog product would                                                            |
| `card_wallet`      | card       | each card worth adding, priced by what it adds on top of the ones you'd have first                                         |
| `card_usage`       | card       | purchases paid from a bank account that would earn rewards on your best card                                               |
| `foreign_fees`     | card       | foreign transaction fees paid in the last year                                                                             |
| `card_statement`   | card       | a card statement due on a card that has charged interest (a year of its APR, or the interest charged, whichever is larger) |
| `extra_payment`    | debt       | spare cash above the buffer that could pay down the highest-APR debt                                                       |
| `holding_fee`      | securities | a brokerage or IRA fund that costs more than one holding the same index                                                    |
| `brokerage_cash`   | securities | uninvested brokerage cash earning less than a Treasury bill fund                                                           |
| `allocation_drift` | securities | a mix outside its drift band, priced as the risk you didn't choose                                                         |
| `spare_cash`       | securities | bank cash above the buffer earning less than a Treasury bill fund                                                          |

New cards count in the order you'd have them: ones you already applied for, approved ones you can get
now, suggestions you can get now, approved ones still waiting (for an invite, say), then the rest.
So two cards that pay on the same spending never both claim it, and a card you approved stays on the
list even when it adds almost nothing (`src/misallocation/cardPlan.ts`).

Each finding has a stable `key`, a `category` (`cash`, `card`, `debt`, `securities`, `spending`), the action
that fixes it, and the `inputs` it was priced from, including the sha256 of the catalog it used.
`not_covered` lists what isn't checked yet.

`tidysum serve` records findings in the `misallocation` table after every sync (the CLI command
does too). A finding is `open` while it is still found; `dismissed` when you say it isn't for
you (`pnpm tidysum misallocation dismiss <id>`, or the button on the admin page), which leaves it
out of the total; `resolved` when it goes away because you acted (you now hold the suggested
account or card, or the fee stopped); and `withdrawn` when it goes away for another reason. A
finding that comes back reopens. Every transition is an `audit_event`. For resolved findings,
`realized_annual_value` is what acting actually gained, where Tidysum can measure it: interest
the new bank paid since the switch, annualized, minus what the old account earned (from 30
days after the switch), or a fee that stopped. Card rewards aren't measured yet.
`list_misallocations` over MCP reads the record.

Generate `TIDYSUM_TOKEN_KEY` with `openssl rand -base64 32`. Plaid keys are on the Plaid
dashboard under Developers → Keys; [Connect your accounts](connect-your-accounts.md) walks through
the free Plaid account and linking step by step.

## Installed with install.sh

`curl -fsSL https://lucidity-finance.github.io/tidysum/install.sh | sh` installs everything in
`~/.tidysum` with no prerequisites ([decision 0012](decisions/0012-one-step-install.md)): its own
Node.js, Tidysum at one commit (`app/current`), Tidysum's own Postgres, your `.env` and the logs.
The `tidysum` command is linked into `~/.local/bin`, and every command above works as `tidysum
<command>` from any folder. On top of them:

| Command                  | What it does                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tidysum start [--open]` | Runs `serve` in the background, at login too (a launchd agent, `com.tidysum.app`, on a Mac; a systemd user service, `tidysum.service`, on Linux; else a plain background process), and waits for the page |
| `tidysum stop`           | Stops the page and its database, and keeps them stopped until `start`                                                                                                                                     |
| `tidysum restart`        | After changing `~/.tidysum/.env`                                                                                                                                                                          |
| `tidysum status`         | Whether the page and database run, then Items and balances                                                                                                                                                |
| `tidysum logs [-f]`      | The page's log, `~/.tidysum/logs/serve.log`                                                                                                                                                               |
| `tidysum upgrade`        | Updates to the newest release now (it happens by itself, below)                                                                                                                                           |
| `tidysum auto-update`    | `on` or `off`: whether Tidysum updates itself (on unless turned off)                                                                                                                                      |
| `tidysum uninstall`      | Removes the program and the service; your data stays in `~/.tidysum` until you delete it                                                                                                                  |

An installed Tidysum keeps itself on the newest release ([decision 0037](decisions/0037-automatic-updates.md)).
`serve` looks for one every hour, installs it next to the running version, waits until your agent
isn't at work, then switches: it copies the database first when the update changes it
(`~/.tidysum/backups`, the newest three), checks the new version answers, and goes back to the old
version and that copy if it doesn't (`~/.tidysum/logs/update.log`). `tidysum status` says what the
last update did. A git checkout never updates itself. An agent's app that was open during an update
moves on to the new version by itself about a minute later; it doesn't need a restart.

The installer's settings are environment variables, listed at the top of `install.sh`:
`TIDYSUM_HOME` (another folder), `TIDYSUM_REF` (a branch, tag or commit), `TIDYSUM_BIN_DIR`,
`TIDYSUM_NO_MODIFY_PATH=1`, `TIDYSUM_NO_START=1`, `TIDYSUM_SOURCE` (install a local checkout) and
`TIDYSUM_NO_APP=1`.

### Tidysum.app on a Mac

A first install on a Mac also puts `Tidysum.app` in `/Applications` (or `~/Applications`), from
the `mac-app` release ([decision 0038](decisions/0038-mac-app.md)). Double-clicking it opens the
page, starting Tidysum first if it is stopped; on a Mac without Tidysum, it runs the installer it
carries (`~/.tidysum/logs/app-install.log`). While it is open, its menu bar icon shows whether
Tidysum runs and has Start or Stop and Uninstall. It is `mac/Tidysum.swift`, built by
`mac/build.sh` (`mac/build.sh dist` on a Mac with the command line tools) and released by
`.github/workflows/mac-app.yml`, which signs and notarizes it and adds `Tidysum.dmg` once the
repository has a Developer ID's secrets. Change `mac/VERSION` with the app.

### Tidysum's own Postgres

With `DATABASE_URL` empty, every command uses a PostgreSQL 17 cluster in `$TIDYSUM_HOME/postgres`
(default `~/.tidysum/postgres`) and makes or starts it first if it has to (`src/db/localPostgres.ts`).
The binaries come with the install, from the `@embedded-postgres/<platform>` packages for macOS and
Linux. It listens only on a Unix socket in `postgres/run`, a folder only you can open, and never
on a network port. Its roles, grants, row-level security and `numeric` columns are the same as on
any other Postgres. `TIDYSUM_PG_BIN` points it at another PostgreSQL 17 `bin` folder; setting
`DATABASE_URL` uses that database instead, as a checkout with Docker does.

## Several people on one server

`tidysum host` serves several people from one machine, each with their own sign-in, accounts and
agent ([decision 0045](decisions/0045-several-people-one-server.md)). It needs `TIDYSUM_HOSTED_URL`
(its public https origin), `TIDYSUM_TOKEN_KEY`, a Postgres and a proxy in front that speaks https
and sets `X-Forwarded-For`; `deploy/hosted/compose.yml` is all of that behind Traefik.

`tidysum invite "Sam"` prints a link one person can join with, once. They choose a password, set up
an authenticator app, link banks through SimpleFIN Bridge, and give their agent the server's `/mcp`
address, which signs in through their browser. Whoever runs the server can read what is on it, and
answers for backups, security and the law where they and their people live.

## Running on your Mac from a checkout

Tidysum runs locally; there is no server deploy. `deploy/macos-setup.sh` starts Postgres in
Docker (restarts with Docker Desktop) and installs a launchd agent that runs `tidysum serve`
at login: the admin page on http://127.0.0.1:8080 and a Plaid sync every
`SYNC_INTERVAL_MINUTES`. A connection whose sync failed (a server error, the bank not answering,
no network) is tried again after `SYNC_RETRY_MINUTES`, then after twice as long for each failure in
a row (up to the interval), so one that keeps failing isn't retried and billed every half hour. Both go by the clock,
checked every minute, because a Mac's timers stop while it sleeps and a sync in a dark wake (lid
closed) has no network: when the Mac wakes, every connection older than the interval syncs right
away, and once more three minutes later in case the network was slow to come back. The page has no sign-in because it only listens on loopback, and it
refuses requests whose Host isn't loopback, so a web page can't reach it by DNS rebinding. It creates
`policy.json` from the example and loads it if you have no policy yet. Re-run it after pulling; logs go to
`~/Library/Logs/tidysum/serve.log`. `deploy/macos-setup.sh uninstall` removes the agents.

After that the Mac deploys itself. A second agent, `com.tidysum.auto-deploy`, runs
`deploy/auto-deploy.sh`, which checks GitHub every 15 seconds: when `main` has a commit the Mac
isn't running, it fast-forwards the clone, re-runs `deploy/macos-setup.sh` and waits for `/healthz`.
`TIDYSUM_DEPLOY_BRANCH=dev` in `.env` follows `dev` instead, where changes land before a release
moves them to `main`. When an update brings new migrations it first saves a copy of the database
(`pg_dump`) to `~/Library/Application Support/tidysum/db-backups/` (the newest ten are kept), and
it doesn't deploy if that copy fails. If the deploy fails it
puts the previous commit back, retries twice, and then shows a macOS notification. It won't touch a
clone that is on another branch or has local edits or commits, and it waits for Docker Desktop
after login. The last result is in `.deploy/status` in the clone, the full history in
`~/Library/Logs/tidysum/auto-deploy.log`. Set `TIDYSUM_AUTO_DEPLOY=off` in `.env` and re-run the
setup script to turn it off.

Without a public URL there are no Plaid webhooks, so Item errors show up at the next scheduled
sync instead of immediately.

## Layout

```
src/
  cli.ts                  migrate | link-sandbox | sync | serve | mcp | demo | check | proposals | products | cards | ...
  demo/                   the demo household (realWorld.ts: its real rates and sources), a Plaid stand-in that serves it, and the demo's seeding
  mcp/                    MCP server: tools, queries, tidysum_agent/tidysum_proposer connections
  policy/                 policy file schema, snapshot reads, deterministic checks, proposals
  products/               deposit and credit card catalogs, "what not switching costs" and card math
  server/                 Hono admin page + API, Plaid webhook endpoint
  ingest/csv.ts           CSV import with exact decimal parsing
  config.ts               env parsing (zod)
  crypto/tokenCipher.ts   AES-256-GCM for Plaid access tokens, bound to the item id
  db/schema.ts            Drizzle schema (source of truth for migrations)
  plaid/gateway.ts        the slice of Plaid Tidysum uses, in Tidysum's own types
  plaid/plaidApiGateway.ts  implementation over the official `plaid` client
  plaid/webhookVerifier.ts  Plaid-Verification JWT check
  sync/scheduler.ts       one sync at a time per Item, whoever asks
  sync/syncItem.ts        accounts + balances, /transactions/sync, holdings, liabilities
  portfolio/              allocation by target bucket, where new money goes, hand-entered holdings
catalog/                  deposit rates, card terms and fund asset-class splits, with sources
drizzle/                  generated + hand-written SQL migrations
test/                     vitest against a real Postgres (Testcontainers)
docs/                     decisions and spikes
```

## Design rules that already hold

- **No suggestion reasons alone** (decision 0030). Every finding passes the planner
  (`src/plan/`) before the owner sees it: a new detector says what it uses up (cash, a paycheck,
  a credit check, a new account) in `src/plan/claims.ts`, and the screen check
  `actions.fit_together` keeps the open list one plan. Preview a change on a copy of a real
  owner's data (`deploy/preview.sh`) before it reaches them.
- **What the owner decides reaches every agent.** A decision the owner makes outside Tidysum
  (with a person, or another assistant) is written into their instructions with
  `tidysum instructions decide "<their words>"`: a dated line under "What I decided", which
  every agent reads before it acts (`get_instructions`), the newer line winning.
- **Money is never a float.** Plaid's JSON numbers become decimal strings at the gateway
  edge and are stored as Postgres `numeric`.
- **Money is never added across currencies.** Each user has a country and home currency
  (`src/region.ts`, [decision 0011](decisions/0011-countries.md)); the policy snapshot leaves
  accounts in other currencies out, and findings are in the home currency.
- **US-only advice stays in the US.** Catalog entries carry a `country`, users see only their own,
  and US tax-law checks (401(k), IRA) run only for US users.
- **Amount sign follows Plaid:** positive is money out of the account, negative is money in.
- **Only the ingest side holds Plaid tokens.** They live encrypted in `item_secret`, which
  the `tidysum_agent` role is never granted. That role is read-only and table grants are
  explicit, so a new table stays invisible to agents until it is granted on purpose.
- **Transactions are never deleted.** Plaid removals set `removed_at`.
- **Sync is all-or-nothing per pagination run.** `/transactions/sync` pages are collected
  first and written in one database transaction with the new cursor; a mid-pagination
  mutation restarts from the original cursor, as Plaid requires.
- **Every record belongs to a user.** Personal tables carry `user_id`, and foreign keys
  include it, so a row can't point at another user's data. Agent connections set
  `tidysum.user_id` and row-level security limits them to that user's rows; with no user set they
  see nothing. On a shared server the pages do the same (`tidysum_tenant`, decision 0045), so a new
  table needs its policy and grants. Securities (market data) are shared. Commands act for `TIDYSUM_USER_ID`, or the only
  user when there is one.
- **Institution text is untrusted.** Transaction names and merchant names are data, never
  instructions, for any agent that reads them.
- **Pages agree, and checks say so.** Two pages never sum the same money their own way (decision
  0021), and what a row shows is worked out on the server, not in the browser, so the screen checks
  (`src/screens/checks.ts`, decision 0026) and the owner's agent see what the owner sees. A new
  page or figure that could disagree with another gets a check there.
- **Better means better.** A list whose heading promises something better than what the owner has
  (better accounts, cards that would pay more, bonuses worth doing) holds only what is: an account
  or a card by at least a dollar a year. The server picks them (`src/screens/better.ts`), and the
  screen check `lists.better_is_better` works each one out again. A preview with that check failing
  blocks the release, and `test/better.test.ts` fails when a new heading or fold makes such a
  promise.

## Development

```sh
pnpm typecheck
pnpm lint
pnpm test                 # starts a throwaway Postgres container
pnpm db:generate          # after editing src/db/schema.ts
```

Locally, tests use a Testcontainers Postgres (needs Docker). Without Docker, `TEST_PG=local pnpm
test` runs them on Tidysum's own Postgres in a temp directory, and `TEST_PG_BIN` set to a
PostgreSQL `bin` directory does the same with that Postgres. Postgres won't run as root, so run
these as a normal user.

`pnpm test:ahead` runs the same tests as if it were 400 days later, in the app and in the test
database (`test/clockAhead.ts`). It catches a test that has a coming date written into it, which would
pass today and fail once that date arrives. Count dates in tests from today instead.

Secrets stay in `.env` (git-ignored). A gitleaks pre-commit hook is configured in
`.pre-commit-config.yaml` and runs in CI.

## CI

CI (`.github/workflows/ci.yml`) runs typecheck, lint, the tests (today and 400 days ahead) and a
gitleaks scan of the whole history on GitHub-hosted runners, which are free for public repositories.
It runs on every push except to `main`, which only moves to commits that passed on `dev`, and on pull
requests from forks. A newer push never cancels an older one's run, because a cancelled check shows
as failed on its commit for good. Tests start a throwaway Postgres in Docker, as they do locally.

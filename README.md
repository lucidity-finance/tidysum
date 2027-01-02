<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="Tidysum logo">
</p>

<h1 align="center">Tidysum</h1>

<p align="center">
  <strong>Turn your AI agent into your wealth manager.</strong><br>
  Tidysum connects all your accounts and finds where your money is costing you and how much a year.<br>
  Your agent carries out the fixes you approve. You only step in to sign in or press Submit.<br>
  It's the playbook wealth managers charge about 1% a year for, free.
</p>

<p align="center">
  <strong>Bring your own AI.</strong> Tidysum has no model inside and works with any agent that speaks
  <a href="https://modelcontextprotocol.io">MCP</a>,<br>
  running whichever model you choose: Claude, ChatGPT/Codex, Gemini, or one on your own machine.<br>
  Any agent finds what to fix; <a href="#pick-your-agent">one that can use a browser</a> also does it for you.
</p>

<p align="center">
  <a href="https://lucidity-finance.github.io/tidysum/demo/"><strong>Live demo</strong></a> ·
  <a href="#why-tidysum">Why</a> ·
  <a href="#how-tidysum-compares">Compare</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/guide.md">Guide</a> ·
  <a href="DISCLAIMER.md">Disclaimer</a> ·
  <a href="LICENSE">MIT License</a>
</p>

<p align="center">
  <strong>AI agents:</strong> to install Tidysum for someone, follow
  <a href="docs/install-for-agents.md">docs/install-for-agents.md</a> instead of this page.
</p>

<p align="center">
  <a href="https://lucidity-finance.github.io/tidysum/#video">
    <img src="docs/assets/tidysum-video.gif" width="860" alt="A short tour of Tidysum: what a 1% fee costs, the simple playbook it pays for, your accounts connected, better moves priced in dollars a year, you approve one, your AI agent fills in the forms and you press Submit. Wealth management without the fee.">
  </a>
  <br>
  <sub><a href="https://lucidity-finance.github.io/tidysum/#video"><strong>Watch the video with sound (under a minute)</strong></a></sub>
  <br><br>
  <a href="https://lucidity-finance.github.io/tidysum/demo/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-actions-dark.png">
      <img src="docs/assets/screenshot-actions.png" width="860" alt="Tidysum's Actions page: 'Waiting for your approval: $3,936 a year', with the next change to approve and a queue of the rest">
    </picture>
  </a>
  <br>
  <sub>The demo household: A made-up person at real banks (Chase, Citi, Vanguard, Fidelity), with their public rates and fees as of November 2026. Tidysum isn't affiliated with any institution named. <a href="https://lucidity-finance.github.io/tidysum/demo/">Click through it live</a>.</sub>
</p>

---

> [!IMPORTANT]
> Tidysum is software you run yourself. It is not a financial adviser or a registered investment
> adviser, and nothing it shows or drafts is financial, tax or legal advice. You approve every
> action, your own AI agent carries it out, and you are responsible for both. Read the
> [disclaimer](DISCLAIMER.md) before you use it.

## Why Tidysum

Most people would rather not think about their money. The usual way out is to hire a financial
adviser or wealth manager, and most of them charge a percentage of everything you have, every
year: a median of about **1% on the first $1 million**, and more on smaller accounts
([Kitces Research, via SmartAsset](https://smartasset.com/financial-advisor/financial-advisor-cost)).
That sounds small. Compounded, it isn't:

| You start with | After 30 years, a 1% yearly fee has cost you |
| -------------- | -------------------------------------------- |
| $250,000       | about $351,000                               |
| $500,000       | about $701,000                               |
| $1,000,000     | about $1.4 million                           |

That is about a quarter of what you'd otherwise end up with. (6% a year before fees, the same
0.05% index funds either way, no new savings. The working, other fee models and sources are in
[What advice costs](docs/what-advice-costs.md).)

Much of what you'd pay for is a well-known playbook that most advisers share, because it works:
a broad, low-cost index-fund mix, an emergency fund, the full employer match, cash that earns a
real rate, the right card for how you spend. Tidysum runs that playbook for you with software and
the AI agent you already use, and shows its working in dollars. It suggests things like:

- _"Send your paycheck to a high-yield savings account instead of checking that pays 0%: about
  $1,100 a year more in interest."_
- _"With what you spend on groceries and dining, this card earns about $310 a year more than the
  one you use."_
- _"$18,000 is sitting above your cash cushion. Put it into your index-fund mix, here's the split."_
- _"Your 401(k) fund charges 0.65%. The plan's own index funds copy it for 0.04%."_

<sub>Illustrative examples. Real findings use your accounts, your rules and published rates.</sub>

Tidysum is for people who **don't want investing to be a second job**: who'd like their money looked
after the way a good adviser would, without watching markets, reading fund fact sheets, logging
in to six websites or handing over a percentage. It does the noticing, the arithmetic and, with
your agent, the legwork. You make the calls.

- **Everything in one place.** Connect your banks, cards, brokerages and retirement plans with a
  free Plaid account, and tell your agent about the ones that won't link. Your data stays in a
  Postgres database on your own computer.
- **Every finding has a price.** Not "your allocation drifted" but "this costs you $240 a year,
  and here is the fix".
- **One decision at a time.** Fixes arrive as plain action cards. Approve one, skip one, reorder
  them, or schedule one for a later date.
- **Your agent does the legwork.** Bring the AI agent you already use, with any model: Claude
  Code, Codex, Gemini CLI, Cursor or any other MCP client. Once you approve an action, it does the
  work in your browser, on the institution's own website: filling in the account application,
  moving the direct deposit, changing your 401(k) contribution, or preparing the trades that
  invest idle cash in your index funds or rebalance your 401(k). It takes each one as far as the final review screen and hands back to you
  only for what has to be you: signing in, a code, an identity check, and pressing **Submit**.
- **No percentage.** Tidysum is free, open-source software that runs on your computer. It takes no
  fee on your assets and no referral money from anyone it recommends.
- **Calm by design.** New money does the rebalancing, so nothing you own gets sold to chase a
  target. Moves that would take money out of the market wait for calm markets.

## How Tidysum compares

Financial advisers and wealth managers run the playbook for a share of everything you have.
Robo-advisers run it for the money you move into their account. Claude and ChatGPT can now read
your accounts but can't act on them, and Monarch shows you where your money went. Tidysum looks
at every account you have, prices each better move in dollars a year, and has your own AI agent
carry out the ones you approve, for free, on your own computer.

| Looking for                                                  | What it is                                                                          | How Tidysum differs                                                                                              | Read more                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| **A wealth manager without the 1% fee**                      | A person who manages your money for about 1% of it a year, more on smaller accounts | Free; covers every account you connect; you approve each move and your agent does it                             | [vs a financial adviser](docs/compare/financial-adviser.md)  |
| **A free alternative to Betterment or Wealthfront**          | Robo-advisers that invest what you move into their account, for about 0.25% a year  | Your money stays where it is; it also covers cash, cards and your 401(k); no tax-loss harvesting                 | [vs robo-advisers](docs/compare/robo-advisers.md)            |
| **Claude Personal Finance or ChatGPT Finances that can act** | Read-only views of your accounts inside Claude or ChatGPT, US only, on paid plans   | Your agent carries out what you approve; exact numbers from code; data on your computer; any AI, Claude included | [vs Claude and ChatGPT](docs/compare/ai-personal-finance.md) |
| **An open-source Monarch Money alternative**                 | A hosted budgeting and net worth app, $99.99 a year                                 | Free and self-hosted; not a budget, it finds what's costing you and fixes it with your approval                  | [vs Monarch Money](docs/compare/monarch-money.md)            |
| **An Open Net Worth alternative**                            | A self-hosted AGPL ledger, budget and portfolio app with its own built-in agent     | Findings priced per year, approved one at a time, carried out by the agent you already use; MIT                  | [vs Open Net Worth](docs/compare/open-net-worth.md)          |

Each page also says when the other option is the better pick: an adviser for tax, estate and a
person to call when markets fall, a robo-adviser for an account that invests itself with nothing
to run, Monarch for a budget and phone apps. All of them side by side:
[how Tidysum compares](docs/compare/README.md). Prices checked December 2026.

## What it looks for

| Area                    | What Tidysum checks                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------- |
| Cash                    | Cash above your buffer earning less than the best account you'd qualify for            |
| Idle cash, looking back | What that cash has already cost you, day by day, over up to two years                  |
| Credit cards            | Which card to use per spending category, cards missing from your wallet, foreign fees  |
| Card statements         | Statement balances that would cost interest if not paid in full by the due date        |
| Debt                    | Spare cash that would save more paying down the highest-APR debt                       |
| 401(k) contributions    | Missed match, room under the yearly limit, reaching the limit before the last paycheck |
| 401(k) funds            | Expensive funds that the plan's own index funds can copy exactly, sleeve by sleeve     |
| Brokerage windows       | Money in a plan's self-directed window that would be simpler and cheaper back inside   |
| IRAs                    | Unused Roth IRA room, including the backdoor Roth when income is over the limit        |
| Brokerage & IRA funds   | Funds that cost more than another fund holding the same index, with the tax on selling |
| Brokerage cash          | Cash left uninvested, against what a Treasury bill fund pays                           |
| Investments             | Where each new dollar should go to reach your target mix, and what drifting costs      |

Investment checks are off by default and only run for a user with investing turned on.

## How it works

Every feature is one step of a single loop ([decision 0003](docs/decisions/0003-misallocation-loop.md)):

<p align="center">
  <img src="docs/assets/how-it-works.svg" width="860" alt="One loop: Tidysum finds, prices and proposes; you approve, one at a time; your own AI agent acts in your browser; the next sync verifies the result, and the loop repeats every sync">
</p>

Tidysum itself is plain, deterministic code: the sync, the detectors, the math, your policy, the
approval gate and an append-only audit log. It has **no AI of its own**. The intelligence comes
from the agent you bring ([decision 0005](docs/decisions/0005-actions.md)):

| Tidysum does                                          | Your agent does                                        |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Syncs accounts and keeps the numbers exact            | Talks ideas through with you                           |
| Finds misallocations and prices them per year         | Reads your data through Tidysum's read-only MCP tools  |
| Checks every proposal against your hard limits        | Suggests fixes as proposals                            |
| Shows you one action at a time, and records your call | Carries out approved actions in your browser           |
| Confirms the result with the next sync                | Hands sign-ins, codes and the final Submit back to you |

### Built to be safe with your money

- **Nothing moves through Tidysum without your approval.** Agents can read and propose; only you
  approve, on Tidysum's own Actions page. There is no approve tool an agent could call. On a
  trade, your agent stops at the review screen and you press Submit yourself. What your agent
  does with your own sign-ins is up to that agent and how you set it up: see
  [what your approval covers](#what-your-approval-covers).
- **Agents can't see your secrets.** Agent queries run as a read-only Postgres role with
  row-level security. Plaid tokens are encrypted at rest and that role is never granted them.
- **Money is never a float.** Amounts are decimal strings in code and `numeric` in Postgres.
- **Everything is recorded.** Every proposal, approval and agent step is an append-only audit
  event, with the exact data it was checked against.
- **Bank text is data, never instructions.** Account and merchant names are marked untrusted for
  every agent that reads them.
- **No referral money.** Products are ranked only by what they'd gain you, from published terms.
  Rates come from each provider's own page, which your agent re-checks when they're a month old,
  and from US government data (SEC fund fees, CFPB card terms, Treasury yields) that Tidysum
  fetches by itself ([where the numbers come from](docs/guide.md#where-the-numbers-come-from)).
  Tidysum has no affiliate links and no payout fields.
- **Local first.** It runs on your computer, and by default the admin page listens only on
  loopback.

## Quick start

### Install

**Ask your agent.** Any AI agent that can run commands on your computer can do it. In the Claude app,
open the **Code** tab and choose **Local**. Paste:

```text
Install Tidysum on this computer and connect it to you, following
https://github.com/lucidity-finance/tidysum/blob/main/docs/install-for-agents.md
```

It [follows fixed steps](docs/install-for-agents.md): it installs Tidysum, asks before it connects
itself, and hands over to you to connect your accounts.

**Or do it yourself,** on a Mac or Linux (on Windows, inside WSL), in a terminal:

```sh
curl -fsSL https://lucidity-finance.github.io/tidysum/install.sh | sh
```

That's the whole install: no Node, Docker or database to set up first, and no sudo. It puts
Tidysum, its own Node.js and its own PostgreSQL in `~/.tidysum`, adds the `tidysum` command, starts
Tidysum in the background (and at every login) and opens it at http://127.0.0.1:8080. You can
[read the script](install.sh) before you run it. It keeps itself up to date: each new release
installs by itself, with a copy of your data first and a way back if anything goes wrong
(`tidysum auto-update off` stops that). `tidysum uninstall` removes it and keeps your data
([why it works this way](docs/decisions/0012-one-step-install.md)).

On a Mac it also adds **Tidysum.app** to Applications: double-click it to open Tidysum (it starts
Tidysum first if it was stopped), and while it is open its menu bar icon shows whether Tidysum is
running ([decision 0038](docs/decisions/0038-mac-app.md)).

### Try the demo first

See it working on a made-up household before you connect anything: no Plaid account, no keys.
The person is invented; their banks, cards, funds and rates are real.

```sh
tidysum demo                          # then open http://127.0.0.1:8090
```

It runs the real sync, detectors and pages on two years of ordinary life at real institutions
(checking and savings at Chase, a Citi card, a Vanguard brokerage account, a 401(k) at Fidelity),
with their real public rates, fees and funds, in a throwaway database of its own that never touches your real data. It also
prints an MCP address and token, so you can point your own agent at the demo and ask it what the
household's money is costing.

### Connect your own accounts

Tidysum connects to your banks, cards, brokerages and retirement plans through
[Plaid](https://plaid.com). **Anyone can make a free Plaid account**, and its free Trial plan
connects up to 10 real institutions with no company and no cost. That is the whole setup: install
Tidysum, make the Plaid account, paste two keys, and sign in to your banks.

**No Plaid account? Use SimpleFIN Bridge.** If you'd rather not sign up for Plaid, or Plaid won't
give you access, connect your banks at [SimpleFIN Bridge](https://bridge.simplefin.org) (about $15
a year, paid to them), make a setup token there and paste it on Tidysum's **Accounts** page.
Nothing goes in `.env`, so it works straight after the install
([SimpleFIN Bridge](docs/connect-your-accounts.md#without-plaid-simplefin-bridge)).

Your agent can go through it with you: ask it to _"help me connect my accounts to Tidysum"_. You only
step in for what is yours: your Plaid password and codes, Plaid's identity check and terms, and
signing in to each bank inside Plaid's window. Your bank passwords never pass through your agent or
Tidysum. Step by step:

1. **Make a free Plaid account** at [dashboard.plaid.com/signup](https://dashboard.plaid.com/signup)
   and choose **Personal use**. New U.S. and Canadian accounts start on the Trial plan, with real
   data included.
2. **Paste its two keys:** on Tidysum's **Accounts** page, click **Add accounts**, pick
   **Plaid**, and paste the client ID and the Production secret from **Developers → Keys** in the
   Plaid dashboard.
3. **Connect your accounts:** sign in to each bank, card and brokerage in Plaid's window, which
   opens next. Tidysum syncs two years of history right away, then every six hours.
4. **Keep a copy of `TIDYSUM_TOKEN_KEY`** from `~/.tidysum/.env` somewhere safe. The installer made
   it, and losing it means linking every account again.

**Outside the US?** Canada works with the same free Plaid account: run
`tidysum user country CA` before you link, and amounts, banks and funds follow. In the UK and
EU, Plaid's free plan can't reach your banks, so Tidysum connects them through Enable Banking's
free mode for your own accounts instead
([UK and EU banks](docs/connect-your-accounts.md#uk-and-eu-banks)).

[Connect your accounts](docs/connect-your-accounts.md) explains every step, what counts toward the
10 free connections, and how to try it first with Plaid's test bank. Institutions Plaid can't reach
can come in through SimpleFIN Bridge, or you can
[tell your agent about them](docs/connect-your-accounts.md#accounts-that-wont-link).

**Working on Tidysum itself?** Clone the repository, `pnpm install` (Node 22.19 or newer and
[pnpm](https://pnpm.io)), `cp .env.example .env`, and run any command as `pnpm tidysum <command>`;
it runs its own database there too, or uses Docker's with `docker compose up -d` and `DATABASE_URL`.
On a Mac, `deploy/macos-setup.sh` keeps a checkout running in the background
([guide](docs/guide.md#running-on-your-mac-from-a-checkout)).

### Pick your agent

Tidysum works with any AI agent, at two levels:

- **Any agent, free ones included:** it reads your numbers, finds what is costing you money, and
  tells you exactly what to change and where to click. You make the clicks.
- **An agent that can use a browser:** it also carries out the moves you approve, on each bank's
  own website. You step in only to sign in, and to press Submit on trades. This is where Tidysum
  saves you the most time.

Tidysum is at its best with a strong computer-use agent that you bring yourself: one that sees
your browser or screen and clicks through a bank's website quickly and reliably. These agents get
better every few months, so use the strongest one you trust; Tidysum doesn't depend on any of
them. One recent example is OpenAI's Skydive (December 2026, in the ChatGPT desktop app on Pro
plans), which drives your computer by voice much faster than ChatGPT's earlier computer use. An
agent that can't connect to Tidysum over MCP can still work from the Actions page in your
browser: it reads the approved action there and ticks off each step as it goes.

A few agents that can use a browser, and what that costs (US prices, checked December 2026; they
change often):

| Agent                      | How it uses websites                                                      | Cost                                 |
| -------------------------- | ------------------------------------------------------------------------- | ------------------------------------ |
| Claude app, free plan      | Playwright in your own Chrome, which `tidysum agent setup` adds           | Free, with usage limits              |
| Antigravity (Google)       | Playwright in your own Chrome, which setup adds (or its built-in browser) | Free, with weekly limits             |
| Claude                     | Claude in Chrome, in your own Chrome (with Claude Code or the Claude app) | Pro, $20 a month ($17 billed yearly) |
| Codex (ChatGPT)            | Computer use and its Chrome extension, where they're offered              | Plus, $20 a month                    |
| Any agent, with Playwright | Playwright's MCP server and its Chrome extension, in your own Chrome      | Free                                 |

**Completely free:** with Tidysum [installed](#install):

1. Install the [Claude app](https://claude.ai/download) (its free plan is enough) or
   [Antigravity](https://antigravity.google), and open it once.
2. Run `tidysum agent setup`. It connects the app to Tidysum and gives it Playwright's MCP server
   in extension mode, so your agent works in your own Chrome, where you are already signed in to
   your banks.
3. Add the
   [Playwright extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)
   to Chrome, then quit and reopen the app (on a Mac, Cmd+Q).

When the extension asks which tab to share, pick one. When the Claude app asks to use a tool,
choose Always allow: for Playwright, that lets your agent click in your signed-in Chrome without
asking each time, and Tidysum's rules tell it to work only on moves you approved. Free plans have
usage limits (the Claude app's reset every five hours and every week, Antigravity's every week),
and websites use them up fastest, so expect a bank task or two at a time.

For any other agent, add `npx @playwright/mcp@latest --extension` to it as an MCP server and
install the same extension.

All of them connect to Tidysum the same way (below), and so does Codex's free tier (with tight
limits), for the first level. The ChatGPT and Gemini chat apps reach only MCP servers on the
internet, and Tidysum stays on your computer, so use Codex or Antigravity from those makers
instead. Whichever you pick, Tidysum's rules tell it to work only on actions you approved,
and to stop at the review screen of a trade for you to press Submit.

### What your approval covers

Tidysum proposes each action, and you approve it on the Actions page. That gate covers everything
that goes through Tidysum: no agent can approve for you, and every step it reports is recorded.
Tidysum can't gate what happens outside it. An agent signed in to your bank or broker with your
own logins can do whatever those logins allow, and Tidysum neither sees nor stops it. Its rules
tell your agent to work only on actions you approved and to leave a trade's Submit to you, but
whether the agent keeps to them, and what it may do without asking you, depends on that agent and
how you set it up (for example, whether it asks before it clicks, buys or sends anything). Give it
only the access you're comfortable with, and watch its first few actions.

### Connect your agent

Tidysum doesn't care which agent or model you use. Its interface is an
[MCP](https://modelcontextprotocol.io) server, and anything that speaks MCP can use it. Run this
once, in your own terminal (the installer offers to when it finds an agent):

```sh
tidysum agent setup                   # --dry-run shows what it would change
```

It finds the agents on your computer and connects each one, in its own settings:

| Agent          | MCP server                         | Skill                     | Runs without asking           | Daily run |
| -------------- | ---------------------------------- | ------------------------- | ----------------------------- | --------- |
| Claude Code    | `claude mcp add`                   | `~/.claude/skills`        | allow rules                   | yes       |
| Codex          | `~/.codex/config.toml`             | `~/.agents/skills`        | `default_tools_approval_mode` | yes       |
| Gemini CLI     | `~/.gemini/settings.json`          | `~/.gemini/skills`        | `trust`                       | yes       |
| Antigravity    | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills` | you allow it once             |           |
| Claude Desktop | its `claude_desktop_config.json`   |                           | you allow it once             |           |
| Cursor         | `~/.cursor/mcp.json`               |                           | you allow it once             |           |

The Claude app and Antigravity also get Playwright's browser for your own Chrome
([pick your agent](#pick-your-agent)), unless one of their servers is a browser already;
`--no-browser` leaves it out (do that if you use Claude in Chrome in the Claude app). Name one to connect only that one (`tidysum agent setup codex`). The
[tidysum-actions skill](skills/tidysum-actions/SKILL.md) is the workflow and rules your agent
follows; agents that don't read skills get the same text from the server's `carry_out_action`
prompt. Letting it use Tidysum's tools without asking means it isn't stopped at every step. None
of Tidysum's tools lets it move money: approvals stay with you.

**Your brokers' own MCP servers.** Some brokers run an official MCP server that lets an agent read
your accounts and place or prepare orders there. When you link one of them (Public aside, below), Tidysum adds its server
to every agent connected to Tidysum, and you sign in to it once from the agent (in Claude Code,
type `/mcp`). Tidysum never sees that login. An entry your agent already has is never changed,
and one you remove stays removed. `tidysum agent add <broker>` adds one now, and
`tidysum agent setup --no-brokers` (or `TIDYSUM_ADD_BROKERS=off` in `.env`) turns this off.

| Broker              | Server                                    | Orders                                                                                                |
| ------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Robinhood           | `https://agent.robinhood.com/mcp/trading` | in a separate account you fund; turn on Trade approvals                                               |
| Schwab              | `https://agent.schwab.com/mcp`            | prepared for you to submit (Claude app and ChatGPT only)                                              |
| Interactive Brokers | `https://api.ibkr.com/v1/api/mcp`         | drafted for you to approve in IBKR                                                                    |
| Webull              | `https://api.webull.com/mcp`              | prepared for you to confirm in the Webull app                                                         |
| Public              | `https://mcp.public.com/mcp`              | placed without asking you: only `tidysum agent add public` adds it, and your agent only reads with it |

The Claude app keeps these servers in your Claude account rather than its settings file, so add them
there yourself (Settings, Connectors, Add custom connector). Tidysum's rules let your agent use a
broker's trading tools only for an order you approved, as a limit order, and only while the broker
makes you place or confirm each order yourself. The Agent page shows which agents have each one and
whether you still need to sign in.

Anything else (Windsurf, VS Code, Zed, Goose, LM Studio, your own): `tidysum agent list` prints the
server settings to paste in, and which agents are connected. Or set `TIDYSUM_MCP_TOKEN` and use the
Streamable HTTP endpoint at `/mcp`.

Then ask it things like _"What is my money costing me?"_ or _"Carry out my approved Tidysum
actions."_ For browser steps, give it a browser ([pick your agent](#pick-your-agent)); the
Accounts page shows whether it has one.

You don't have to ask, either. Setup also makes the first of them that can run without a window
the agent Tidysum wakes **once a day** to look everything over (`--daily codex` picks another): it
puts what waits for your approval in the order to decide it, and carries out everything you
approved that is ready, scheduled steps included (`tidysum work` shows the list). You approve; it
drives. Anything that needs you, like a sign-in or a Submit button, waits for you on the Actions
page. Something on your mind? Tell your agent, in its own app. It saves what matters later to
Tidysum, so each check-in keeps working on it, and you see what it did on the Agent page.

The daily run is any command: `TIDYSUM_AGENT_COMMAND` in `.env` is what Tidysum runs, with the
request in `$TIDYSUM_AGENT_PROMPT` (`.env.example` has examples for several agents).

### On your phone

Open Tidysum on your phone, at home or away, without putting it on the internet: run
`tidysum phone`, and the Accounts page then shows the steps under _On your phone_. Tidysum joins
your own private [Tailscale](https://tailscale.com) network (free), so you sign in to Tailscale
once, install its app on your phone and sign in there too, then scan the code Tidysum shows and
add it to your home screen. Only your own devices get in, and `tidysum phone off` turns it off again
([decision 0018](docs/decisions/0018-phone.md)).

### Make it yours

The quickest start is a **money style**: a well-known way of running money that fills in your
rules for you. Pick one on the Investments page, or with `tidysum policy style <id>`:

| Style            | Known from                                        | In short                                                    |
| ---------------- | ------------------------------------------------- | ----------------------------------------------------------- |
| Adviser standard | most advisers and target-date funds               | Stocks by age (90% until 40, 50% at 65), 3 months of cash   |
| Debt-free first  | Dave Ramsey                                       | $1,000 cushion, smallest debt first, no cards, 75/25 stocks |
| Index and chill  | Jack Bogle, the Bogleheads                        | Three index funds, your age in bonds                        |
| Early retirement | the FIRE movement, Mr. Money Mustache, JL Collins | 1 month of cash, 100% US stock index                        |
| All weather      | Ray Dalio, as popularized by Tony Robbins         | 30% stocks, 55% Treasuries, 7.5% gold, 7.5% commodities     |
| Safety first     | Suze Orman                                        | 8 months of cash, no card debt                              |

Tidysum isn't affiliated with or endorsed by any of these people. A style only fills in your
policy, so you can change any rule afterwards; `tidysum policy styles` shows what each would
change, and [decision 0009](docs/decisions/0009-money-styles.md) how each one is applied.

Or write your rules yourself, in files you keep out of git:

| File             | What it holds                                                    | Start from                                         |
| ---------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| `policy.json`    | Your hard rules: cash buffer, target mix, caps                   | [`policy.example.json`](policy.example.json)       |
| `workplace.json` | Your 401(k) as its website shows it: pay, elections, fund lineup | [`workplace.example.json`](workplace.example.json) |

Load them with `tidysum policy set policy.json` and
`tidysum workplace set <account_id> workplace.json`.

Then tell your agent how you want your money run on the **Agent** page: free text, like an
AGENTS.md (what it's for, goals, rules you keep, how you like to work;
[an example](docs/instructions.example.md)). Every agent reads it before it suggests or does
anything. On the **Accounts** page, say what each account is for, and agents read that too.

## Status

Tidysum syncs, finds, prices, proposes and records approvals today. Your agent carries out approved
actions in your browser: opening accounts, moving a direct deposit, changing 401(k) contributions,
and trades, such as investing idle cash in your index funds at your brokerage or rebalancing your
401(k). It prepares each order up to the broker's or plan's review screen, and you press Submit.
**Nothing in this repository can move money on its own**, and placing trades from Tidysum itself,
through a broker's API (Phase 4), is not built.

| Phase | What                                                         | State                |
| ----- | ------------------------------------------------------------ | -------------------- |
| 0     | Setup, Plaid Sandbox sync, Robinhood MCP spike               | done (spike pending) |
| 1     | Real accounts, scheduled sync, webhooks, CSV import          | done                 |
| 2     | Read-only MCP server for agents                              | done                 |
| 3     | Policy, findings, proposals and approvals; agent-run actions | done                 |
| 3b    | Trades prepared by your agent, submitted by you              | done                 |
| 4     | Trades placed by Tidysum itself, through a broker's API      | not started          |

It is built and used by one person on their own money, so expect rough edges, U.S. accounts only,
and macOS and Linux only (Windows through WSL).

## Learn more

- **[Install with an AI agent](docs/install-for-agents.md):** the exact steps an agent follows.
- **[Connect your accounts](docs/connect-your-accounts.md):** the free Plaid account and linking,
  step by step.
- **[What advice costs](docs/what-advice-costs.md):** what advisers, planners and robo-advisers
  charge, and what a 1% fee costs over the years.
- **[How Tidysum compares](docs/compare/README.md):** against an adviser, robo-advisers, Claude
  and ChatGPT personal finance, Monarch Money and Open Net Worth, and when each is the better pick.
- **[Guide](docs/guide.md):** every command, detector and rule, running on a Mac, layout and CI.
- **[Decisions](docs/decisions):** why Tidysum is built the way it is. Start with
  [the misallocation loop](docs/decisions/0003-misallocation-loop.md) and
  [the product principles](docs/decisions/0002-product-principles.md).
- **[Agent skill](skills/tidysum-actions/SKILL.md):** what your agent is told to do, and not do.

## Contributing

Issues and pull requests are welcome. Before you open one, read the
[design rules](docs/guide.md#design-rules-that-already-hold) and make sure this passes:

```sh
pnpm typecheck && pnpm lint && pnpm test
```

Tests start a throwaway Postgres in Docker, or without Docker on Tidysum's own Postgres with
`TEST_PG=local pnpm test`. CI runs the same checks on every pull request.

## Contact

Like Tidysum, or want to work with the person behind it? Write to
[hello.tidysum@proton.me](mailto:hello.tidysum@proton.me). For bugs and feature requests, please
open an issue instead.

Tidysum's MCP server is listed on [Glama](https://glama.ai/mcp/servers/lucidity-finance/tidysum):

[![Tidysum MCP server](https://glama.ai/mcp/servers/lucidity-finance/tidysum/badges/score.svg)](https://glama.ai/mcp/servers/lucidity-finance/tidysum)

## License

[MIT](LICENSE). Provided as is, with no warranty and no liability: see the
[disclaimer](DISCLAIMER.md).

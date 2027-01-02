# Connect your accounts

Tidysum reads your banks, cards, brokerages and retirement plans through
[Plaid](https://plaid.com), the service most finance apps use to connect to banks. Anyone can make a
free Plaid account, and the free plan is enough to connect a whole household's money. This page
walks through the setup from start to finish. Your AI agent can do almost all of it for you.

**What you get for free:** Plaid's Trial plan gives you real bank data at no cost, with no business
or company needed. It covers up to **10 connections**. A connection is one sign-in at one
institution, so your bank, two card issuers, a brokerage and a 401(k) use five. It includes
everything Tidysum reads: transactions, balances, investments and card and loan details. Nearly
every large U.S. institution works on it, including Chase, Bank of America, Wells Fargo, Capital
One, Citi, American Express and U.S. Bank.

**How long it takes:** about 15 minutes, most of it Plaid's sign-up form.

**No Plaid account?** [SimpleFIN Bridge](#without-plaid-simplefin-bridge) is the other way in: about
$15 a year, no keys or sign-up form on Tidysum's side, and you can mix the two.

## The easy way: let your agent do it

Any agent that can run commands and use a browser works, with any model: Claude Code, Codex,
Gemini CLI, Cursor or another, with a browser tool for the web steps (Claude in Chrome, or a
Playwright MCP server). If Tidysum isn't installed yet, [have it do that first](install-for-agents.md).
Then paste:

```text
Help me connect my accounts to Tidysum, following
https://github.com/lucidity-finance/tidysum/blob/main/docs/connect-your-accounts.md
Stop and hand over to me whenever a step needs my password, a code, my identity or my
agreement to terms.
```

Your agent will:

1. Open Plaid's sign-up page in your browser and fill in what it can.
2. Hand the page to you for the parts that are yours (see below), then carry on.
3. Show you where your two Plaid keys are, to paste on Tidysum's **Accounts** page.
4. Open Tidysum's **Accounts** page and wait while you sign in to each bank.
5. Run the first sync and tell you what Tidysum found.

What only you do, because it is your identity and your agreement:

- Choose your Plaid password and enter the codes Plaid sends you.
- Verify your identity with Plaid, if it asks.
- Accept Plaid's terms.
- Sign in to each of your banks inside Plaid's window, and enter their codes.

Your agent never needs your bank passwords. They go straight from you to your bank through Plaid,
and Tidysum only ever receives an access token, which it stores encrypted.

## Step by step, by hand

The same steps, if you'd rather do them yourself or want to see what your agent is doing.

### 1. Install Tidysum

On a Mac or Linux (on Windows, inside WSL), in a terminal:

```sh
curl -fsSL https://lucidity-finance.github.io/tidysum/install.sh | sh
```

That's all it needs: no Node, Docker or database to install first. Everything goes in
`~/.tidysum`, including Tidysum's own database and your settings file, `~/.tidysum/.env`, with a
fresh `TIDYSUM_TOKEN_KEY` already in it. That key encrypts your Plaid tokens. Keep a copy somewhere
safe: if you lose it, you have to connect every account again. When the installer finishes,
Tidysum is running at [http://127.0.0.1:8080](http://127.0.0.1:8080) and starts again at login.

Working on Tidysum's code instead? Clone it, `pnpm install`, and `cp .env.example .env`; with
`DATABASE_URL` left empty it runs its own database there too ([guide](guide.md#development)).

### 2. Make a free Plaid account

1. Go to [dashboard.plaid.com/signup](https://dashboard.plaid.com/signup).
2. Sign up with your email and confirm it.
3. When Plaid asks how you'll use it, choose **Personal use**. You don't need a company.
4. Fill in the short profile and verify your identity if Plaid asks. Most accounts are approved
   right away; if Plaid wants a closer look, it emails you within two or three business days.
5. Accept Plaid's terms. They ask you to keep your keys and the data you receive secure, which is
   what Tidysum's encrypted token store and local-only database are for.

New U.S. and Canadian accounts start on the **Trial plan**, which includes real ("Production")
access. There is nothing to apply for.

### 3. Say where you live, if it isn't the US

```sh
tidysum user country CA               # CA, GB, DE, FR, ...
```

Your country sets the currency Tidysum counts in, which banks Plaid offers, and which advice
applies (see [Outside the US](#outside-the-us)). In a checkout, run it as `pnpm tidysum ...`, after
`pnpm tidysum migrate`; `pnpm tidysum serve` starts the page, or on a Mac `bash
deploy/macos-setup.sh` keeps it running in the background
([guide](guide.md#running-on-your-mac-from-a-checkout)).

### 4. Paste your keys

1. Open [http://127.0.0.1:8080/#connections](http://127.0.0.1:8080/#connections), click
   **Add accounts** and pick **Plaid**.
2. In the Plaid dashboard, open **Developers → Keys**. Copy the **client_id** and the
   **Production** secret into the two boxes, and click **Save**.

Tidysum checks the keys with Plaid, saves them in its settings file (`~/.tidysum/.env`, or `.env` in
a checkout) and uses them right away. Never paste the secret anywhere else.

To change them later, edit `PLAID_CLIENT_ID` and `PLAID_SECRET` in that file and run
`tidysum restart`.

### 5. Connect your accounts

1. Once the keys are saved, Plaid's window opens by itself. **Add accounts** opens it again.
2. Add your phone number when it asks; Plaid uses it to remember you, so you
   enter one code per session, not one per bank.
3. Search for your bank, sign in, and pick the accounts to share. Plaid then offers to add another
   institution: keep going until they're all in. You can add them all in one session.
4. Close the window when you're done. Tidysum syncs right away, with up to two years of history, and
   then every six hours.

To see what it found, open the **Actions** page, or ask your agent _"What is my money costing
me?"_. To connect your agent to Tidysum, see [Connect your agent](../README.md#connect-your-agent).

## Good to know

- **Use your 10 connections carefully.** Each new sign-in uses one, and removing a connection does
  not give it back. When a bank asks you to sign in again, Tidysum shows a **Reconnect** button on
  that connection: it repairs the existing connection without using a new one. Don't remove it and
  link it again.
- **More than 10?** Upgrade from the Trial plan to a paid plan in the Plaid dashboard (**Get full
  access**). Plaid then bills per connection per month. Upgrading can't be undone.
- **Want to try it first?** Put the client_id and the Sandbox secret from the same Keys page in
  `.env` with `PLAID_ENV=sandbox`, run `tidysum restart`, and then `tidysum link-sandbox` for a test
  bank with two years of made-up history. Sandbox connections don't count toward your 10.
- **An institution Plaid can't reach?** Try [SimpleFIN Bridge](#without-plaid-simplefin-bridge),
  or [add the account yourself](#accounts-you-add-yourself).
- **What Plaid sees.** Plaid connects to your banks on your behalf and passes the data to Tidysum on
  your computer. Tidysum sends nothing anywhere else. Plaid's own
  [end user privacy policy](https://plaid.com/legal/#end-user-privacy-policy) covers what Plaid does
  with it.
- **Outside the U.S. and Canada,** Plaid's free plan isn't available. See below.

## Accounts you add yourself

Some accounts can't be linked: a small bank, a workplace plan, a loan, a house, money a friend owes
you. Tell your agent ("I have $2,400 in savings at my credit union") and it adds the account. Or, on
the **Accounts** page, click **Add accounts**, then **Add one yourself**, and say what it is, where
it is and its balance. That's enough to count it. Enter amounts in your own currency.

**More details, if you have them** has the rest, and why each helps:

- **A bank account or card:** a CSV of its transactions, downloaded from the bank's site. Tidysum
  works out the columns and shows what it read before anything is saved.
- **Savings or checking:** the rate you earn, so Tidysum can say whether another bank pays more.
- **A loan or card:** its interest rate, payment and due date.
- **A 401(k), IRA or HSA:** the funds it holds, so it counts toward your investment mix.

Nothing syncs these. Each shows the day its balance is from; **Update** changes it, or
tell your agent the new one.

**Older history for a linked card or account:** open its bank on the **Accounts** page and click
**Add older transactions**. Tidysum skips what the link already has.

## Without Plaid: SimpleFIN Bridge

[SimpleFIN Bridge](https://bridge.simplefin.org) is a small paid service (about $15 a year, or
$1.50 a month, paid to SimpleFIN) that connects up to 25 US banks, cards and brokerages and shares
them, read-only, with apps you give a token to. Tidysum needs nothing set up for it: no keys, no
`.env` lines, no developer account. Use it if you'd rather not make a Plaid account, if Plaid won't
give you access, or for an institution Plaid can't reach. Plaid and SimpleFIN connections can sit
side by side.

1. Make an account at [bridge.simplefin.org](https://bridge.simplefin.org) and connect your banks
   there. You sign in to each bank on SimpleFIN's side; Tidysum never sees those passwords.
2. On Tidysum's **Accounts** page, click **Add accounts**, then **SimpleFIN Bridge**. Follow
   **Open SimpleFIN Bridge** to create a setup token for Tidysum, copy it, and paste it in.
3. Tidysum trades the token for its own read-only access (a token works once), adds one connection
   per bank, and syncs up to a year of history, then every six hours. SimpleFIN refreshes from your
   banks about once a day.

Later:

- **Added a bank at SimpleFIN Bridge?** Open the SimpleFIN dialog again and click **Check for new
  banks**. No new token needed.
- **A bank asks you to sign in again** at SimpleFIN Bridge: its connection here shows **Fix at
  SimpleFIN**. If you turn Tidysum's access off at the Bridge, paste a new setup token to reconnect;
  your connections and history stay.
- **Removing a connection** here deletes its data in Tidysum. To stop SimpleFIN sharing it too,
  remove it at SimpleFIN Bridge.
- From a terminal, `tidysum simplefin -` reads a setup token from stdin, links and syncs; plain
  `tidysum simplefin` checks for new banks.

What's different from Plaid: SimpleFIN sends balances, posted transactions and, for most
brokerages, holdings (ticker, shares, value, cost basis). It sends no account types and no spending
categories, so Tidysum tells checking, savings, cards and brokerages apart from their names and
holdings, and categories from the merchant code card networks assign (groceries, dining, gas,
travel and so on) or plain descriptions like "Interest paid". It doesn't send card APRs or
statement details, so card interest is read from the charges themselves. Tidysum asks SimpleFIN at
most 20 times a day, under the Bridge's limit, so syncing never gets your access turned off.

## Outside the US

- **Canada** works with the free Plaid account. Run `tidysum user country CA` first: amounts
  are then in Canadian dollars, Plaid offers Canadian (and US) banks, money styles buy
  Canadian-listed funds, and cash is measured against the Bank of Canada's 3-month bill yield.
  The 401(k) and IRA checks are US tax law, so they stay off; TFSA and RRSP checks, and Canadian
  savings accounts and cards to compare with, aren't in yet.
- **UK and EU:** Plaid's free plan doesn't reach banks there. Tidysum connects them through
  [Enable Banking](https://enablebanking.com) instead, whose free mode covers your own accounts
  at 2,500+ banks in 29 European countries. You need no Plaid account. See
  [UK and EU banks](#uk-and-eu-banks) below. Brokerages, ISAs and pensions aren't covered by open
  banking: [add them yourself](#accounts-you-add-yourself).
- **Plaid with European access:** if your Plaid team already has Plaid's European production
  access, set `PLAID_EUROPE=true` and Plaid offers banks where you live.
- **Accounts in another currency** (a US dollar account in Canada, say) are synced and listed, but
  left out of totals and findings rather than added up as if they were the same money.

## UK and EU banks

1. Set your country: `tidysum user country GB` (or `DE`, `FR`, `NL`, ...).
2. Sign up at [enablebanking.com](https://enablebanking.com/sign-in/) (a one-time link by email)
   and open **Applications** in the Control Panel. Add an application:
   - **Environment:** Production.
   - **Name:** anything, such as "Tidysum (personal)". Your bank shows it when you sign in.
   - **Redirect URL:** `https://lucidity-finance.github.io/tidysum/bank-callback.html`. Banks only
     send you back to an https address; that page runs in your browser and passes you on to
     Tidysum on `127.0.0.1`, and only there. If your Tidysum has its own https address, register
     `https://<that address>/enable-banking/callback` instead.
   - **Privacy and terms URLs, email:** your own; in the free mode they are only shown to you.
   - **Key:** keep "generate in the browser". Enable Banking downloads `<application id>.pem`.
3. Click **Activate by linking accounts** and sign in to each bank whose accounts you want. The
   free mode only ever returns accounts linked here.
4. Put the key file somewhere safe (outside the repository) and fill in `.env`:

   ```sh
   ENABLE_BANKING_APP_ID=<the application id>
   ENABLE_BANKING_KEY_FILE=/path/to/<application id>.pem
   ENABLE_BANKING_REDIRECT_URL=https://lucidity-finance.github.io/tidysum/bank-callback.html
   ```

   Leave the Plaid lines empty. `TIDYSUM_TOKEN_KEY` is still needed.
5. Start Tidysum and, on **Accounts**, click **Add accounts**, pick your bank and sign in.
   Tidysum syncs up to two years of booked transactions (what your bank gives) and then every six
   hours; banks allow about four background reads a day.
6. Banks ask you to renew access, usually every 90 or 180 days. When one does, its connection shows
   **Reconnect**.

Open banking has no spending categories, holdings or card APRs, so card and investment checks have
less to work with than in the US.

## Notes for agents

If you are an agent following this page for someone:

- To install Tidysum and connect yourself to it, follow [the install steps for
  agents](install-for-agents.md), not this page, and come back here for the accounts.
- Tidysum's settings file is `~/.tidysum/.env`; after changing it run `tidysum restart`. If your
  shell doesn't know `tidysum`, it is `~/.tidysum/bin/tidysum`. (In a checkout, these commands are
  `pnpm tidysum ...`.)
- Have the person paste the two Plaid keys on the Accounts page, which needs no restart. Only if they
  ask you to do it, write `PLAID_CLIENT_ID`, `PLAID_SECRET` and `PLAID_ENV=production` into `.env` and
  restart. Never print `PLAID_SECRET` or `TIDYSUM_TOKEN_KEY`, repeat them in chat or put them in a command
  line that gets logged.
- Hand the browser to the person for their Plaid password and codes, Plaid's identity check,
  accepting Plaid's terms, and every bank sign-in inside Plaid Link. Don't type those for them.
- Never remove a connection to fix it: that spends one of the 10 free connections. Use
  **Reconnect**.
- If the person doesn't live in the US, run `tidysum user country <code>` before linking.
- With SimpleFIN Bridge instead of Plaid, the person makes the account, connects their banks and
  creates the setup token themselves. Have them paste it on the Accounts page, or pipe it to
  `tidysum simplefin -`. A setup token works once and gives read access: never print it or put it
  in a command line that gets logged.

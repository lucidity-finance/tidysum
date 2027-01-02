# 0049: Three questions add any account, or tell your agent

Date: 2027-01-02
Status: the form is replaced by [0051](0051-your-agent-adds-accounts.md) (the form asked for specifics most accounts don't have, and missed common ones)

## Context

The form for adding an account (decision 0048) opened on "Checking" and asked for an interest rate
and a file before anyone had said what they were adding. Trying it on ordinary cases showed gaps: no
pension, annuity, crypto, home equity loan, business, or money a friend owes you, and nothing but
US retirement accounts for someone in the UK or Canada. "€500" was saved as 500 dollars.

## Decision

1. **Three questions: what it is, where it is, its balance.** The wording follows the kind ("Who
   you owe", "What it's worth"), and where there's no "where", like a house, it isn't asked. The day
   is today unless they change it.
2. **Everything else is folded under "More details, if you have them"**, each with the reason to
   give it. If something in there is wrong, the fold opens.
3. **Every group of kinds ends with one that fits the rest:** cash or a payment app, another
   investment, anything else you owe, something else. Retirement kinds follow the owner's country.
4. **One currency.** An amount with another currency's sign is refused, never read as the owner's.
5. **Agents can do it too.** `add_account` and `update_account` write down what the owner tells
   their agent. The database limits them to accounts with no link behind them: a linked account, its
   balance and its debts can't be reached. An agent can't rename or remove an account or replace a
   balance with an older one, and the log keeps what each update changed, before and after. (src/addedAccountTools.ts)

## Consequences

- A pension that only pays monthly has no balance to add; its payments show in the bank account.
- Crypto, annuities and what isn't an account (a house, a business) count in net worth, not in the
  investment mix.
- Files of transactions are still the owner's to add, on the Accounts page.

# 0022: Leaving crypto out

Date: 2026-12-03
Status: accepted (the owner: "i don't really like the gemini card because i'm bearish on crypto.
this might affect general stuff with tidysum")

## Context

The card comparison suggested the Gemini Credit Card, which pays its rewards in bitcoin or another
crypto. Counted at their dollar value they earn well, so nothing stopped it, but someone who
doesn't want crypto doesn't want those rewards either. The same holds beyond cards: a coin or a
bitcoin fund isn't a suggestion they want from Tidysum or from their agent. Whether to hold crypto
is the owner's view, not something a money style decides, so it must survive switching styles.

## Decision

- **A standing preference in the policy**: `preferences.no_crypto`. Preferences sit beside the
  rules a style fills, and `applyStyle` keeps them. The owner turns it on with `tidysum policy
  prefer no-crypto on|off` (or asks their agent to). Agents read it in `get_policy` but can't
  change it through MCP, like every other rule. A "Leave out crypto" switch under Money style
  and a "No crypto" line beside the style came first and were taken out the same day: the owner
  found a switch for one asset too specific for the page. It is a preference the agent knows,
  not a control.
- **Cards**: the catalog marks cards paying rewards in crypto (`crypto_rewards`). With crypto left
  out, `withoutCryptoRewards` keeps such a card but makes it earn nothing, applied where the card
  catalog is loaded for a user (`forOwnerPreferences`), so the Cards page, `compare_cards`, the
  best card for a purchase and the findings agree. It is never worth adding, and one the owner
  holds is still recognized but comes last, so spending is steered to their other cards. Its
  suggestion (`card_wallet:<id>`) is withdrawn, never counted as fixed, even if the owner has the
  card. Its terms aren't put on that owner's agent's fact-check list.
- **Investing**: the policy engine blocks a proposal to buy a coin or a crypto fund
  (`src/policy/crypto.ts`: spot and futures bitcoin and ether funds, coin symbols, and any holding
  the institution reports as `cryptocurrency`). Selling one is allowed. Companies in the crypto
  business are stocks and aren't on the list.
- **Agents**: the MCP server's instructions and the actions skill tell the owner's agent to keep
  crypto out of anything it suggests or sets up when the preference is on.

## Not done

- No crypto savings or cash products are in the deposit catalog, so none needed marking.
- An agent's free-text advice can't be checked by code; only proposals to buy are blocked.

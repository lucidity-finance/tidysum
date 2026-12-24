# 0043: Owners who pick their own investments

Date: 2026-12-24
Status: accepted (the owner: "i don't really want my ai agent to automatically invest my funds.. it
should just suggest/find funds that i have that are available for investing but not auto invest")

## Context

Every money style comes with a target mix, and Tidysum steers new money toward it: a drift finding,
a new-money action, index funds named for idle cash. Someone with their own view of what to buy
wants none of that. What still helps them is the part before the purchase: noticing that cash is
sitting idle, saying how much and where. Dropping the policy's `allocation` turned the steering off
but left an empty Investments page and still named a Treasury bill fund for every idle dollar.

## Decision

- **A standing preference**: `preferences.own_picks`, beside `no_crypto`. The owner turns it on with
  `tidysum policy prefer own-picks on|off`; agents read it and can't change it. Turning it on drops
  the money style's label, since the rules are now the owner's own. Picking a style with a mix turns
  it off: that is asking for a target again.
- **No target**: the allocation's buckets still say what the mix is made of, and their targets are
  ignored, so turning the preference off brings them back. No bucket is over or under, nothing is
  off target, there is no split and no move. An open drift finding and the new-money action, even an
  approved one, are withdrawn, never counted as fixed.
- **Free to invest** (`src/portfolio/freeToInvest.ts`): bank cash above the buffer, less what an
  account keeps on purpose and what a debt or a Roth IRA contribution claims; cash in brokerage
  accounts and IRAs; and funds that hold only cash, which are sold first, less any margin loan in the
  same account. A workplace plan's cash is left out, and so is the traditional IRA backdoor Roth money
  goes through, by the rule the idle-cash finding uses. `get_allocation` has it for everyone. The
  Investments page led with it for a few hours; once the Cash page listed all cash, brokerage
  accounts included, that said the same thing twice, so the figure is for agents only.
- **An approval names what it approved**: the idle-cash action is redrawn with the preference as it
  stood, so turning it on or off after approving sends the action back to the owner.
- **Fund fees stay**: swapping a fund for a cheaper copy of the same index keeps the owner's pick and
  costs less, and a workplace plan's elections aren't what this is about.
- **Idle cash is still priced** against the Treasury bill yield, as a yardstick. The finding says
  what it earns and that it is free to invest, and names no fund. Its action starts with the owner
  saying what to buy; the agent only fills in that order.
- **Agents** are told to say how much is free and where, then stop.

## Not done

- No switch on the page, as with crypto: it is something the agent is told.
- Tidysum doesn't record what the owner likes to buy. That belongs in their instructions.

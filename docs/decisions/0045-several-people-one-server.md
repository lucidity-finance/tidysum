# 0045: Several people on one server

Date: 2026-12-26
Status: accepted (the owner asked for a multi-tenant Tidysum that anyone can hook their own agent
into, with everything available)

## Context

Every install so far has one person, no sign-in on their own computer, and an agent on the same
machine. The data has carried a `user_id` and row-level security since decision 0002, but the pages
ran as the database's owner, one bearer token stood for one person, and there was no way to sign in.

## Decision

- **`tidysum host`**, a second way to serve the same Tidysum. A front door (`src/hosted/`) signs
  people and agents in, then hands each request to that person's own app: the same pages, tools and
  hourly passes as a single-user install. `tidysum serve` is unchanged.
- **The database keeps people apart, not only the queries.** A person's pages and passes run as a
  new role, `tidysum_tenant`, under row-level security, so a query that forgets its `user_id` finds
  nobody else's rows. Sign-in, OAuth, syncing and public facts use the owner connection; their
  tables are granted to no role. A test fails when a new table has neither.
- **Signing in takes a password and an authenticator code**, always both, with one-use recovery
  codes. There is no mail server, so no reset by email: someone who loses both starts again.
- **By invitation.** `tidysum invite` makes a link that works once. Without one nobody can join.
- **Agents sign in with OAuth 2.1** as the MCP specification asks: discovery from a 401, PKCE, a
  consent page naming where the person is sent back to, tokens for `/mcp` only, one-hour access,
  rotating refresh tokens. An agent names itself by a metadata address or registers itself. The
  person sees and disconnects their agents on their account page.
- **Everything is on for everyone**, investments included, by the owner's decision. Decision 0002's
  principle 8 (register as an adviser before investment advice for others) still describes what the
  law may ask of whoever runs a server like this for other people; that is theirs to settle before
  they invite anyone.
- **Banks through SimpleFIN**, each person with their own Bridge account. Plaid shows only when the
  operator set up their own keys for everyone. Nobody can paste Plaid keys here: Plaid's developer
  policy forbids sharing them with a third party.
- **Nothing runs for a person on the server but Tidysum.** It starts no agent, calls no address a
  person gives it but SimpleFIN's own, and reads agents' metadata from public addresses only.
- **One person can't use the server up for the rest.** Request sizes, requests under way, calls a
  minute and a day, and database connections are limited per person; one MCP message per request.
- **Its log holds no one's data**: a failed query is logged without the values it was given.
- **An agent's fact check counts for its own person.** They were shared between users, which would
  let one person's agent change the rates everyone else is advised on. A fund's description from
  SimpleFIN is likewise kept per connection, not per ticker.

## Not done

- Bank data is not encrypted apart from the database: whoever runs the server can read it. Bank
  access tokens and authenticator secrets are encrypted with `TIDYSUM_TOKEN_KEY`.
- Email: confirming addresses, resets, or telling someone an action is due.
- Plaid's webhooks: hosted connections sync every few hours.
- Backups and the machine's own security are the operator's.

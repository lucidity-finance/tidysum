# Tidysum: notes for coding agents

- These notes are for changing Tidysum's code. To install Tidysum for someone, follow
  `docs/install-for-agents.md` instead; it doesn't need this repository.
- `docs/install-for-agents.md` is what people's agents follow word for word. A change to
  `install.sh`, `tidysum agent setup`, `status` or `agent list` that alters a command or output it
  quotes changes that page too.
- Read "Design rules that already hold" in docs/guide.md before changing sync or schema code.
- Every feature is a step of the misallocation loop in `docs/decisions/0003-misallocation-loop.md`:
  find, price in dollars per year, propose, approve, act, verify. Investment advice
  (`securities`) only runs for users with `investing_enabled`.
- Design every feature to `docs/decisions/0002-product-principles.md`: MCP-first, actions only
  through proposals, record recommendations and outcomes, no referral money in rankings, no
  securities advice for other users before registration.
- Never use JS numbers for money. Decimal strings in, Postgres `numeric` at rest.
- Schema changes: edit `src/db/schema.ts`, then `pnpm db:generate`. Role grants and CHECK
  constraints are hand-written custom migrations in `drizzle/`.
- A new table is not readable by `tidysum_agent` until a migration grants it. Never grant
  `item_secret` or `item.transactions_cursor`.
- Nothing may move money without an approved proposal. Until Phase 4 there is no code
  path that can.
- Run `pnpm typecheck && pnpm lint` before every push, and `pnpm test` before finishing. Every
  failed CI run emails the account owner, so a branch must never be pushed red.
- Never write a coming date into a test: count from today, or the test fails when that date arrives.
  After adding or changing tests that use dates, run `pnpm test:ahead` too (CI does).
- CI runs on GitHub-hosted `ubuntu-latest`, free for this public repository. Never add a
  self-hosted runner: on a public repository a fork's pull request could run code on it.
- Changes land on the `dev` branch first; `main` is what users install, and a release
  fast-forwards it to a `dev` commit whose ci passed. Base new work on `origin/dev`.
- The owner's Mac follows `dev` (`TIDYSUM_DEPLOY_BRANCH=dev` in its `.env`) and deploys every new
  commit there by itself within a few minutes (after a preview on a copy of its data), before ci
  finishes, so run the checks above
  first (`deploy/auto-deploy.sh`, launchd agent `com.tidysum.auto-deploy`). It backs up the
  database before an update with migrations. Don't run deploys by hand; to confirm one, read
  `.deploy/status` in the Mac's clone (`result=ok` and the commit).
- Every finding passes the planner (`src/plan/`, decision 0030): a new detector says what it uses
  up in `src/plan/claims.ts`. Before a change reaches an owner who runs Tidysum, preview it on a
  copy of their data (`deploy/preview.sh --patch <file>`) and have a reviewer who didn't write the
  change read the diff and the preview for actions or pages that are wrong, contradict each other
  or sit in the wrong place. A new kind of suggestion ships only after that review.

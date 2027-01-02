import { and, desc, eq } from "drizzle-orm";
import { type Action, listActions } from "../actions/actions.js";
import { GONE_FOR_HOURS, goneFor, readSoldSales } from "../actions/ownSuggestion.js";
import { listReminders } from "../actions/reminders.js";
import type { BonusCatalog } from "../bonuses/catalog.js";
import { readBonusPlan } from "../bonuses/mcpTools.js";
import type { Db } from "../db/client.js";
import { loggable } from "../db/loggable.js";
import { auditEvent } from "../db/schema.js";
import { readTreasuryBenchmark } from "../facts/read.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { compareWithSpare, loadCatalogs } from "../misallocation/detect.js";
import { arbitrateActions } from "../plan/plan.js";
import { readOnItsWay } from "../policy/onItsWay.js";
import { readAllocation } from "../portfolio/allocation.js";
import { readCashElsewhere } from "../portfolio/freeToInvest.js";
import type { SecurityCatalog } from "../portfolio/securityCatalog.js";
import type { CardCatalog } from "../products/cardCatalog.js";
import type { Catalog } from "../products/catalog.js";
import { readSpendingReport } from "../spending/spending.js";
import { readAgentRegion } from "../users.js";
import { betterAccounts, betterBenchmark, readCardPage } from "./better.js";
import { runChecks, type ScreenInputs, type ScreenProblem } from "./checks.js";
import { listProblems, type ReportedProblem } from "./problems.js";

// What the owner's pages show, read from the same functions their endpoints use, for the screen
// checks and for the owner's agent to look over at its daily check-in (decision 0026).

export interface ScreenSources {
  loadCatalog: () => Promise<Catalog>;
  loadSecurityCatalog?: (() => Promise<SecurityCatalog>) | undefined;
  loadBonusCatalog?: (() => Promise<BonusCatalog>) | undefined;
  loadCardCatalog?: (() => Promise<CardCatalog>) | undefined;
}

/** A check-in older than this is history; whether it failed no longer says much. */
const RUN_DAYS = 3;
/** An action stays open this long after its finding went away before that counts as stale. */
const ORPHAN_HOURS = 25;

/** Everything the screen checks read, as the pages read it. Runs as tidysum_agent. */
export async function readScreenInputs(
  db: AgentDb,
  sources: ScreenSources,
  today: string,
  now = new Date(),
): Promise<ScreenInputs> {
  const { currency } = await readAgentRegion(db);
  const [actions, reminders, spending, cash, allocation, unapproved, orphaned, banks, runs] =
    await Promise.all([
      listActions(db, today),
      listReminders(db, { now }),
      readSpendingReport(db, today, currency),
      sources
        .loadCatalog()
        .then((c) => compareWithSpare(db, c, today))
        .catch(() => null),
      (async () => readAllocation(db, await sources.loadSecurityCatalog?.(), today))().catch(
        () => null,
      ),
      // The same rule as migration 0057: confirmed or done needs an approval or a done mark.
      db.query<{ id: string }>(
        `select p.id from proposal p
          where p.state in ('done', 'confirmed')
            and not exists (select 1 from audit_event e
              where e.proposal_id = p.id and e.event in ('proposal.approved', 'proposal.done'))`,
      ),
      db.query<{ id: string; finding_state: string; since: string }>(
        `select p.id, m.state as finding_state, m.decided_at::text as since
           from proposal p join misallocation m on m.key = p.finding_key
          where p.state in ('proposed', 'blocked', 'approved')
            and m.state in ('dismissed', 'withdrawn')
            and m.decided_at < $1::timestamptz - interval '${ORPHAN_HOURS} hours'`,
        [now.toISOString()],
      ),
      db.query<{
        id: string;
        name: string | null;
        source: string;
        status: string;
        last_synced_at: string | null;
      }>(
        `select id, institution_name as name, source, status, last_synced_at::text
           from item order by created_at`,
      ),
      db.query<{ at: string; ok: boolean | null; timed_out: boolean | null }>(
        `select at::text, (data->>'ok')::boolean as ok, (data->>'timed_out')::boolean as timed_out
           from audit_event where event = 'agent.run_ended'
            and at > $1::timestamptz - interval '${RUN_DAYS} days'
          order by id desc limit 1`,
        [now.toISOString()],
      ),
    ]);
  const run = runs.rows[0];
  const quiet = (what: string) => (err: unknown) => {
    console.warn(`Couldn't read ${what} for the screen checks: ${loggable(err)}`);
    return null;
  };
  const cardCatalog = await sources.loadCardCatalog?.().catch(quiet("the card catalog"));
  // The open list as one plan (decision 0030): what contradicts what's approved, or each other.
  const fit = await arbitrateActions(db, today, {
    deposits: await sources.loadCatalog().catch(() => undefined),
    bonuses: await sources.loadBonusCatalog?.().catch(() => undefined),
    cards: await sources.loadCardCatalog?.().catch(() => undefined),
  }).catch((err) => {
    console.warn(`Couldn't weigh the open actions together: ${loggable(err)}`);
    return null;
  });
  const { rows: jobs } = await db.query<{ id: string; name: string; job: string }>(
    "select id, name, job from account where job_by = 'agent' and job is not null order by name",
  );
  const onItsWay = await readOnItsWay(db, now).catch((err) => {
    console.warn(`Couldn't read the money on its way out: ${loggable(err)}`);
    return [];
  });
  const soldSales = await readSoldSales(db).catch((err) => {
    console.warn(`Couldn't look for sales of what's no longer held: ${loggable(err)}`);
    return [];
  });
  const retirement = await db
    .query<{ any: boolean }>(
      `select exists (select 1 from workplace_plan) or exists (select 1 from ira_year) as "any"`,
    )
    .catch(quiet("the recorded retirement accounts"));
  const cashOutside = cash
    ? await (async () =>
        readCashElsewhere(
          db,
          await sources.loadSecurityCatalog?.(),
          today,
          cash.accounts.map((a) => a.account_id),
        ))().catch((err) => {
        console.warn(`Couldn't read the cash outside the bank: ${loggable(err)}`);
        return null;
      })
    : null;
  const watching = cash?.watching ?? null;
  return {
    fit,
    better: {
      accounts: watching && { watching, listed: betterAccounts(watching) },
      benchmark: betterBenchmark(
        await readTreasuryBenchmark(db).catch(quiet("the going rate for cash")),
        watching,
      ),
      cards: cardCatalog
        ? await readCardPage(db, cardCatalog, today).catch(quiet("the better cards"))
        : null,
      bonuses: await (async () => readBonusPlan(db, await loadCatalogs(sources), today))().catch(
        quiet("the bonuses"),
      ),
    },
    cash_elsewhere: cashOutside,
    // The pass before these checks takes them off after a day; an hour more, and it didn't.
    sold_sales: goneFor(soldSales, GONE_FOR_HOURS + 1, now),
    today,
    now,
    agent_text: jobs.map((j) => ({
      key: `job:${j.id}`,
      page: "accounts" as const,
      where: `The job of ${j.name}`,
      text: j.job,
    })),
    on_its_way: onItsWay.map(({ account_id, amount, to }) => ({ account_id, amount, to })),
    actions,
    reminders,
    unapproved_finished: unapproved.rows.map((r) => r.id),
    orphaned: orphaned.rows,
    spending,
    cash,
    allocation,
    banks: banks.rows.map((b) => ({ ...b, name: b.name ?? "A linked bank" })),
    irs_limits: retirement?.rows[0]?.any ?? false,
    last_run: run
      ? {
          at: new Date(run.at.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")).toISOString(),
          ok: run.ok === true,
          timed_out: run.timed_out === true,
        }
      : null,
  };
}

/** One action as its card reads, with what it leaves to the owner. */
function brief(a: Action) {
  const done = new Set(a.progress?.done ?? []);
  return {
    id: a.id,
    title: a.title,
    ...(a.headline ? { headline: a.headline } : {}),
    state: a.state,
    carried_by: a.carried_by,
    yearly: a.expected_annual_value,
    next_step: a.next_step,
    ...(a.starts_on ? { starts_on: a.starts_on } : {}),
    ...(a.timing ? { timing: a.timing } : {}),
    ...(a.progress ? { progress: a.progress.status, agent_note: a.progress.note } : {}),
    steps_left_for_owner: a.steps
      .filter((s, n) => !done.has(n + 1) && (s.by === "you" || s.needs_you))
      .map((s) => s.needs_you ?? s.text),
    finding_state: a.finding?.state ?? null,
    ...(a.change ? { changed: { at: a.change.at, how: a.change.kind, why: a.change.note } } : {}),
  };
}

/**
 * What each page shows, briefly, in its own terms: the actions as their cards read, the cash and
 * the buffer, the mix, the autopays with where each comes from, the connections and how fresh they
 * are, plus every screen check that fails and the problems already reported. For the owner's
 * agent to read the way the owner would (`review_screens`). Names are institution text: data.
 */
export function screensDigest(
  i: ScreenInputs,
  problems: ScreenProblem[],
  reported: ReportedProblem[],
) {
  const a = i.allocation;
  const name = (id: string | null) =>
    id ? (i.spending.pay_from.find((p) => p.id === id)?.name ?? null) : null;
  const row = (r: ScreenInputs["spending"]["recurring"][number]) => ({
    key: r.key,
    name: r.payee,
    kind: r.kind,
    per_charge: r.per_charge,
    cadence: r.cadence,
    yearly: r.yearly,
    next_date: r.next_date,
    next_from: r.next_from.by_hand
      ? `by hand${name(r.next_from.account_id) ? ` from ${name(r.next_from.account_id)}` : ""}`
      : (name(r.next_from.account_id) ?? r.accounts[0]?.name ?? null),
    next_from_basis: r.next_from.basis,
    last_paid: { on: r.last_date, from: r.accounts[0]?.name ?? null },
    ...(r.review ? { your_review: { verdict: r.review.verdict, stale: r.review.stale } } : {}),
  });
  const repeating = [...i.spending.recurring, ...i.spending.payments];
  return {
    as_of: i.today,
    checks: {
      ran: i.today,
      failing: problems,
    },
    reported_problems: reported,
    pages: {
      actions: {
        waiting_for_owner: i.actions.queue.map(brief),
        // Sign-up bonuses wait on the Bonuses page, never in the Actions queue (decision 0029).
        extras_waiting: (i.actions.extras ?? []).map(brief),
        in_progress: i.actions.in_progress.map(brief),
        scheduled: i.actions.scheduled.map(brief),
        // What the owner asked to be reminded of (decision 0046): Scheduled, then For you.
        reminders: (i.reminders ?? [])
          .filter((m) => m.state === "scheduled" || m.state === "due")
          .map((m) => ({ id: m.id, what: m.what, on: m.on, state: m.state })),
        done: i.actions.finished.slice(0, 10).map((x) => ({
          id: x.id,
          title: x.title,
          state: x.state,
          decided_at: x.decided_at,
          agent_note: x.progress?.status === "finished" ? x.progress.note : null,
          done_note: x.done_note ?? null,
          ...(x.progress?.done_as ? { done_as: x.progress.done_as } : {}),
        })),
      },
      cash: i.cash
        ? {
            accounts: i.cash.accounts.map((x) => ({
              name: x.account_name,
              institution: x.institution_name,
              today: x.today,
              average_90_days: x.balance,
              earns: x.current.rate_unknown ? "Rate not entered" : x.current.effective_apy,
              better: x.alternatives[0]
                ? {
                    product: `${x.alternatives[0].provider} ${x.alternatives[0].name}`,
                    yearly_gain: x.alternatives[0].annual_gain,
                  }
                : null,
            })),
            // Listed under the bank accounts, and in the page's total.
            outside_the_bank: i.cash_elsewhere ?? null,
            buffer: a?.state === "ready" ? a.bank_cash.buffer : null,
            counted_in_mix: a?.state === "ready" ? a.bank_cash.counted : null,
          }
        : null,
      investments:
        a?.state === "ready"
          ? {
              mix: a.buckets.map((b) => ({
                bucket: b.label,
                current: b.current,
                target: b.target,
                status: b.status,
                // What it counts, biggest first: where a fund went, for the agent (never shown).
                holds: b.holdings.map((h) => h.ticker ?? h.name),
              })),
              // Counted apart from the mix: its funds are in no bucket above.
              research_sleeve: a.sleeve
                ? {
                    cap: a.sleeve.cap,
                    current: a.sleeve.current,
                    holds: a.sleeve.holdings.map((h) => h.ticker ?? h.name),
                  }
                : null,
              counted_once: a.counted_once.map((o) => ({
                lump: o.security_name,
                in: o.account_name,
                same_as: o.same_as_account_name,
              })),
              bank_cash: a.bank_cash,
              new_money: a.new_money,
              own_picks: a.own_picks,
            }
          : a
            ? {
                state: a.state,
                ...(a.own_picks ? { own_picks: true } : {}),
              }
            : null,
      spending: {
        monthly: i.spending.monthly,
        autopays: repeating.filter((r) => r.list === "autopays").map(row),
        paid_by_hand: repeating.filter((r) => r.list === "by_hand").map(row),
        card_payments: repeating.filter((r) => r.list === "cards").map(row),
        moves_under_way: i.spending.switches.filter((s) => s.state !== "done"),
      },
      accounts: {
        connections: i.banks.map((b) => ({
          name: b.name,
          source: b.source,
          status: b.status,
          last_synced_at: b.last_synced_at,
        })),
      },
      agent: { last_check_in: i.last_run },
    },
  };
}

export type ScreensDigest = ReturnType<typeof screensDigest>;

/** Reads the pages and runs every check: what `review_screens` returns. Runs as tidysum_agent. */
export async function reviewScreens(
  db: AgentDb,
  sources: ScreenSources,
  today: string,
  now = new Date(),
): Promise<ScreensDigest> {
  const inputs = await readScreenInputs(db, sources, today, now);
  const { problems } = runChecks(inputs);
  return screensDigest(inputs, problems, await listProblems(db, { open: true }));
}

interface CheckedData {
  failing: ScreenProblem[];
  found: ScreenProblem[];
  cleared: ScreenProblem[];
}

/**
 * The hourly pass: runs every check on the owner's data and records a `screens.checked` event
 * whenever the set of problems changed (one found, one cleared), so the Agent page shows when a
 * page started or stopped getting something wrong, and quiet hours write nothing. Returns what
 * changed.
 */
export async function recordScreenChecks(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  sources: ScreenSources,
  today: string,
  now = new Date(),
): Promise<{ failing: number; found: number; cleared: number }> {
  const { problems } = runChecks(await readScreenInputs(agentDb, sources, today, now));
  const [last] = await db
    .select({ data: auditEvent.data })
    .from(auditEvent)
    .where(and(eq(auditEvent.userId, userId), eq(auditEvent.event, "screens.checked")))
    .orderBy(desc(auditEvent.id))
    .limit(1);
  const before = ((last?.data as CheckedData | undefined)?.failing ?? []) as ScreenProblem[];
  const was = new Set(before.map((p) => p.key));
  const is = new Set(problems.map((p) => p.key));
  const found = problems.filter((p) => !was.has(p.key));
  const cleared = before.filter((p) => !is.has(p.key));
  if (found.length || cleared.length) {
    await db.insert(auditEvent).values({
      userId,
      actor: "tidysum",
      event: "screens.checked",
      proposalId: null,
      data: { failing: problems, found, cleared } satisfies CheckedData,
    });
  }
  return { failing: problems.length, found: found.length, cleared: cleared.length };
}

/** The problems the latest hourly pass found, without running the checks again. */
export async function failingChecks(db: AgentDb): Promise<ScreenProblem[]> {
  const { rows } = await db.query<{ data: CheckedData }>(
    "select data from audit_event where event = 'screens.checked' order by id desc limit 1",
  );
  return rows[0]?.data.failing ?? [];
}

import { randomUUID } from "node:crypto";
import Big from "big.js";
import { and, eq, inArray } from "drizzle-orm";
import { aOrAn } from "../actions/actions.js";
import { checkNote } from "../actions/agentRun.js";
import type { Db } from "../db/client.js";
import { type ActionStep, proposal } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { type Catalogs, compareWithSpare, detectMisallocations } from "../misallocation/detect.js";
import type { Held } from "../plan/arbitrate.js";
import { ideaClaims, wouldFit } from "../plan/plan.js";
import { apyFor, type Catalog, type Product } from "../products/catalog.js";
import { type AccountComparison, isThisProduct, productLabel } from "../products/compare.js";
import type { WatchedProduct, Watching } from "../products/watching.js";

// Ideas for the owner's agent (decision 0042): what Tidysum sees that could be worth doing but
// doesn't turn into an action by itself, so the agent weighs each at its check-in, the way an
// adviser would, and suggests it or says why not now. Tidysum keeps the numbers and the steps;
// the agent brings the judgment (the owner's instructions, timing, a bonus under way) and its
// reason. Before this, a better account beside the owner's pick only ever showed on the Cash page.
//
// Two kinds:
// - better_account: a catalog cash account the owner doesn't have that adds IDEA_MIN a year or
//   more on the bank cash that stays in the bank (the Cash page's Better options). The owner's
//   pick doesn't hide it, so a pick holds only until something beats it by a clear margin.
// - held: a finding Tidysum's planner holds back for now (decision 0030), with why. Only for the
//   agent to know and tell the owner: it comes back by itself once what holds it is done.

/** The least a year an idea has to add before the agent is asked to weigh it. */
export const IDEA_MIN = new Big(50);
/** A pass is looked at again after this many days, unless the agent named its own day. */
export const REVISIT_DAYS = 90;
/** An idea passed on or turned down comes back early once it is worth this much more a year. */
export const GROWN_BY = new Big(50);
/** How long an owner's "no thanks" to a suggested idea stands, unless it grew by `GROWN_BY`. */
const OWNER_NO_DAYS = 365;

export const IDEA_PREFIX = "idea:";
/** The least a move from one account is worth making, as for the spare-cash move's parts. */
const MIN_PART = new Big(50);
const DAY_MS = 86_400_000;
const money = (b: Big) => b.toFixed(2);

export type IdeaStatus =
  /** Nobody has weighed it yet, or its revisit day came, or it grew: the agent decides. */
  | "to_decide"
  /** The agent passed on it for now (`considered`); it comes back on its revisit day. */
  | "passed"
  /** A suggestion for it is waiting for the owner or under way. */
  | "suggested"
  /** The owner said no thanks to it; it comes back only if it grows. */
  | "owner_said_no";

export interface Considered {
  at: string;
  by: string;
  reason: string;
  /** The value it was passed on at. */
  value: string;
  revisit_after: string;
}

export interface Idea {
  key: string;
  kind: "better_account";
  /** To the owner, as an action title would read. */
  title: string;
  product_id: string;
  name: string;
  provider: string;
  /** What it adds a year as Tidysum prices it, with `needs` met when there are any. */
  annual_value: string;
  /** What it adds a year with nothing more set up. */
  annual_value_as_is: string;
  apy: string;
  base_apy: string;
  /** The bank cash it is priced on (the Cash page's "More a year on your $X"). */
  on_balance: string;
  /** What `annual_value` needs, when it counts a conditional rate. */
  needs: string | null;
  /** The owner's paycheck alone meets `needs` once it lands there. */
  paycheck_meets_it: boolean;
  /** Where the cash would come from: the accounts holding the bank cash that stays, by name. */
  from: { account_id: string; name: string; amount: string }[];
  /** The owner's pick it would replace: they chose that product for this cash. */
  changes_your_pick: { account_id: string; name: string } | null;
  /** Why Tidysum didn't make it an action by itself. */
  why_not_an_action: string[];
  /** What to know before suggesting it: a bonus under way, an old rate, availability. */
  catches: string[];
  notes: string | null;
  source_url: string;
  verified_on: string;
  status: IdeaStatus;
  /** The agent's last pass, when there was one. */
  considered: Considered | null;
  /** The action suggested for it, while it waits or is under way, or the owner's no. */
  action: { id: string; state: string; at: string } | null;
  /** The steps an action for it would have, as suggest_idea drafts them. */
  steps: ActionStep[];
  /**
   * Null when it fits beside the open action list; else why Tidysum's planner would hold it back
   * now (a sign-up bonus that needs the paycheck, say). Only worked out for to_decide ideas.
   */
  fits: string | null;
  /** When it doesn't fit now: the first day it would, as a not_before, if one is in sight. */
  fits_from: string | null;
}

export interface HeldIdea {
  key: string;
  label: string;
  /** Why the planner holds it, to the owner. */
  why: string;
  behind: string | null;
}

export interface Ideas {
  as_of: string;
  /** Worth weighing: better_account ideas, `to_decide` first, then by value. */
  ideas: Idea[];
  /** Findings the planner holds back for now: they come back by themselves; don't suggest them. */
  held: HeldIdea[];
  /** The bar an idea clears, a year. */
  min_annual_value: string;
  how: string[];
}

const HOW = [
  `An idea is listed when it adds ${IDEA_MIN.toFixed(0)} or more a year as Tidysum prices it ` +
    "(the Cash page's Better options, on the bank cash that stays in the bank after the plan's moves). " +
    "One you suggested that's still waiting stays listed, priced as it is now, even below that: if " +
    "it's no longer worth doing, tell the owner.",
  "Weigh each one marked to_decide against the owner's instructions, what's approved and what's " +
    "under way, then either suggest it with suggest_idea (a plain reason, and not_before when it " +
    "should wait, say until a sign-up bonus pays) or pass with pass_on_idea and why.",
  `A pass comes back after ${REVISIT_DAYS} days (or the revisit_after you give), or sooner once ` +
    `the idea is worth ${GROWN_BY.toFixed(0)} more a year than when you passed. An owner's no ` +
    `thanks stands for a year unless it grows that much.`,
  "held lists findings Tidysum's planner holds back for now, with why: they come back by " +
    "themselves once that's done, so don't suggest them; tell the owner if it helps.",
  "An idea's steps move money out of accounts: to leave some in one (the owner wants a backup " +
    "there, or its bills need it), set that account's keep with set_account_job. The steps then " +
    "move only what's above it, and an action still waiting for the owner follows within the hour.",
];

export interface IdeaInputs {
  today: string;
  catalog: Catalog;
  watching: Watching;
  accounts: AccountComparison[];
  /** Products an open finding already moves cash to: Tidysum's own action covers those. */
  covered: Set<string>;
  held: Held[];
  /** The agent's latest pass per idea key. */
  passes: Map<string, Considered>;
  /** The latest action per idea key. */
  actions: Map<string, { id: string; state: string; at: string; value: string | null }>;
  /** What the plan's own moves take out of each cash account first, by account id. */
  leaving?: Record<string, string>;
}

/** The ideas, from what Tidysum already worked out: pure, for tests. */
export function buildIdeas(i: IdeaInputs): Ideas {
  const pick = i.accounts.find((a) => a.holds_choice && new Big(a.balance).gt(0));
  // Where the bank cash that could move sits today (the pool watching prices), in whole dollars
  // rounded down, so a move never asks an account for more than it has.
  // A few dollars left in another account aren't worth a move of their own (the same floor as
  // the spare-cash move's parts).
  const from = (i.watching.from ?? []).flatMap((f) => {
    const amount = new Big(f.amount).round(0, 0);
    return amount.gte(MIN_PART) ? [{ ...f, amount: amount.toFixed(0) }] : [];
  });
  const pickProduct = pick ? i.catalog.products.find((p) => isThisProduct(pick, p)) : undefined;
  const pickNeedsPaycheck = pickProduct?.conditional_apy?.direct_deposit_enough === true;
  const pickRates =
    pick && pickProduct?.conditional_apy
      ? {
          paycheck: apyFor(pickProduct.conditional_apy.apy, new Big(pick.balance)),
          plain: apyFor(pickProduct.apy, new Big(pick.balance)),
          name: pick.account_name,
        }
      : null;
  const ideas = i.watching.products.flatMap((w): Idea[] => {
    if (i.covered.has(w.product_id)) return [];
    const product = i.catalog.products.find((p) => p.id === w.product_id);
    if (!product) return [];
    const { asIs, conditional, paycheck } = ideaValue(w, product);
    let { counted } = ideaValue(w, product);
    // The paycheck leaving the pick takes the pick's own direct-deposit rate with it: everything
    // in it moves, bills too, and what it keeps (a floor its job needs) drops to its plain rate.
    const leaves = paycheck && pick && pickNeedsPaycheck ? pick : null;
    const keepLoss = leaves && pickRates ? keptLoss(leaves, pickRates) : null;
    if (keepLoss) counted = counted.minus(keepLoss);
    const key = `${IDEA_PREFIX}account:${w.product_id}`;
    // An action suggested from it and still waiting stays priced as the idea is now, however
    // small (nothing, even), so it follows the cash the plan already sends elsewhere (the owner, 2026-12-19: a
    // waiting move kept counting the cash another action takes out first).
    const waiting = ["proposed", "blocked"].includes(i.actions.get(key)?.state ?? "");
    if (counted.lt(IDEA_MIN) && !waiting) return [];
    const name = productLabel(w.provider, w.name);
    const why: string[] = [];
    if (pick) {
      why.push(
        `You picked ${pick.account_name} for this cash, so Tidysum doesn't suggest moving it by itself.`,
      );
    }
    if (paycheck) {
      why.push(
        `Its ${w.apy}% needs ${lowerFirst(w.requires ?? "a direct deposit")}: your paycheck ` +
          "would move there, and Tidysum's own suggestions never move a paycheck.",
      );
    }
    if (!why.length) {
      why.push("Tidysum's own bank move goes to the best account on what needs nothing more.");
    }
    const catches = [...i.watching.catches, ...w.catches];
    if (leaves && pickRates && keepLoss) {
      catches.push(
        `${pickRates.name} drops to its ${pickRates.plain.toFixed(2)}% on the ${usd(leaves.keep ?? "0")} ` +
          `it keeps once your paycheck moves: about ${usd(keepLoss.toFixed(2))} a year, already taken off.`,
      );
    }
    if (conditional && !paycheck) {
      catches.push(
        `Its ${w.apy}% needs ${lowerFirst(w.requires ?? "more")}, which isn't counted here.`,
      );
    }
    const pass = i.passes.get(key) ?? null;
    const act = i.actions.get(key) ?? null;
    return [
      {
        key,
        kind: "better_account",
        title: `Move your bank cash to ${name}`,
        product_id: w.product_id,
        name,
        provider: w.provider,
        annual_value: money(counted),
        annual_value_as_is: money(asIs),
        apy: paycheck ? w.apy : w.base_apy,
        base_apy: w.base_apy,
        on_balance: i.watching.on_balance,
        needs: paycheck ? w.requires : null,
        paycheck_meets_it: paycheck,
        from,
        changes_your_pick: pick ? { account_id: pick.account_id, name: pick.account_name } : null,
        why_not_an_action: why,
        catches,
        notes: w.notes,
        source_url: w.source_url,
        verified_on: w.verified_on,
        ...statusOf(counted, pass, act, i.today),
        steps: ideaSteps({
          name,
          paycheck,
          apy: w.apy,
          from: leaves ? from.filter((f) => f.account_id !== leaves.account_id) : from,
          pick: pick?.account_name ?? null,
          whole: leaves ? wholeMove(leaves, i.leaving) : null,
        }),
        fits: null,
        fits_from: null,
      },
    ];
  });
  const order: Record<IdeaStatus, number> = {
    to_decide: 0,
    suggested: 1,
    passed: 2,
    owner_said_no: 3,
  };
  ideas.sort(
    (a, b) => order[a.status] - order[b.status] || new Big(b.annual_value).cmp(a.annual_value),
  );
  return {
    as_of: i.today,
    ideas,
    held: buildIdeasHeld(i.held),
    min_annual_value: money(IDEA_MIN),
    how: HOW,
  };
}

/**
 * What an idea is worth a year: the higher rate counts only where the paycheck alone meets it,
 * since a condition that needs more (a subscription, an investing account) is the owner's to take
 * on, not the plan's.
 */
export function ideaValue(w: WatchedProduct, product: Product | undefined) {
  const asIs = new Big(w.annual_gain_without_conditions);
  const withNeeds = new Big(w.annual_gain);
  const conditional = !!w.requires && withNeeds.gt(asIs);
  const paycheck = conditional && product?.conditional_apy?.direct_deposit_enough === true;
  return { asIs, counted: paycheck ? withNeeds : asIs, conditional, paycheck };
}

export interface IdeaNote {
  status: IdeaStatus;
  considered: Considered | null;
  action: { id: string; state: string; at: string } | null;
}

/**
 * What the agent and the owner said about each watched product, for the Cash page's Better
 * options: only products that are ideas (worth `IDEA_MIN` a year) and have been weighed.
 */
export async function ideaNotes(
  db: AgentDb,
  catalog: Catalog,
  watching: Watching,
  today: string,
): Promise<Record<string, IdeaNote>> {
  const passes = await readPasses(db);
  const actions = await readIdeaActions(db);
  const out: Record<string, IdeaNote> = {};
  for (const w of watching.products) {
    const key = `${IDEA_PREFIX}account:${w.product_id}`;
    const pass = passes.get(key) ?? null;
    const act = actions.get(key) ?? null;
    if (!pass && !act) continue;
    const { counted } = ideaValue(
      w,
      catalog.products.find((p) => p.id === w.product_id),
    );
    out[w.product_id] = statusOf(counted, pass, act, today);
  }
  return out;
}

function statusOf(
  value: Big,
  pass: Considered | null,
  act: { id: string; state: string; at: string; value: string | null } | null,
  today: string,
): Pick<Idea, "status" | "considered" | "action"> {
  const action = act ? { id: act.id, state: act.state, at: act.at } : null;
  // Waiting, under way or done: done stays done (the account shows up held once it's linked).
  if (act && ["proposed", "blocked", "approved", "done", "confirmed"].includes(act.state)) {
    return { status: "suggested", considered: pass, action };
  }
  const grown = (was: string | null) => !!was && value.gte(new Big(was).plus(GROWN_BY));
  // The owner's no is newer than any pass: it wins until a year has gone or it grew.
  if (act?.state === "dismissed" && (!pass || pass.at < act.at)) {
    const fresh = daysSince(act.at, today) < OWNER_NO_DAYS;
    return {
      status: fresh && !grown(act.value) ? "owner_said_no" : "to_decide",
      considered: pass,
      action,
    };
  }
  if (pass && pass.revisit_after > today && !grown(pass.value)) {
    return { status: "passed", considered: pass, action };
  }
  return { status: "to_decide", considered: pass, action };
}

/** What doing it takes, in order and by whom, as an action would carry it (decision 0005). */
export function ideaSteps(i: {
  name: string;
  paycheck: boolean;
  apy: string;
  from: { name: string; amount: string }[];
  pick: string | null;
  /** The account the paycheck leaves, which moves whole (what it keeps aside), bills first. */
  whole?: { name: string; amount: string; keep: string | null; after_plan?: boolean } | null;
}): ActionStep[] {
  const product = /account$/i.test(i.name) ? i.name : `${i.name} account`;
  const steps: ActionStep[] = [
    {
      text: `Check that ${i.name} is open to you and still pays ${i.apy}%`,
      by: "agent",
    },
    {
      text: `Open ${aOrAn(product)} ${product}`,
      by: "agent",
      needs_you: "Identity check and signature",
    },
    { text: "Link the new account on the Accounts page", by: "you" },
  ];
  if (i.paycheck) {
    steps.push({
      text: `Send your paycheck's direct deposit to it, which its ${i.apy}% needs`,
      by: "agent",
      needs_you: "Payroll sign-in",
    });
  }
  if (i.whole) {
    // Its rate needs the paycheck that's leaving: the bills go first, then everything else.
    steps.push({
      text: `Move the bills and autopays paid from ${i.whole.name} to it`,
      by: "agent",
      needs_you: "Sign-ins",
    });
    if (new Big(i.whole.amount).gt(0)) {
      // The plan's own moves out of it (the spare cash, a Roth contribution) go first.
      const when = i.whole.after_plan
        ? "Once the paycheck lands there and the moves already planned are done"
        : "Once the paycheck lands there";
      steps.push({
        text: i.whole.keep
          ? `${when}, move what's above the ${usd(i.whole.keep)} ${i.whole.name} keeps into it (about ${usd(i.whole.amount)} today); ${i.whole.name} stays open`
          : `${when}, move ${i.whole.after_plan ? "what's left" : "everything"} in ${i.whole.name} into it (about ${usd(i.whole.amount)} today)`,
        by: "agent",
        needs_you: "Two-factor code",
        amount: i.whole.amount,
      });
    }
  } else {
    // The paycheck leaves the account it lands in now (the pick, else where most of the cash
    // is), so the bills paid from there follow it or stay covered.
    const home = i.pick ?? i.from[0]?.name;
    if (home && i.paycheck) {
      steps.push({
        text: `Move the bills and autopays paid from ${home} to it, or leave enough there to cover them`,
        by: "agent",
        needs_you: "Sign-ins",
      });
    }
  }
  for (const f of i.from) {
    steps.push({
      text: `Move about ${usd(f.amount)} from ${f.name} into it`,
      by: "agent",
      needs_you: "Two-factor code",
      amount: f.amount,
    });
  }
  if (i.pick) {
    steps.push({
      text: `Write down in your instructions that ${i.name} replaces ${i.pick} as where your cash lives`,
      by: "agent",
    });
  }
  return steps;
}

/** "$2,646": whole dollars, rounded down. */
const usd = (amount: string) =>
  `$${Number(new Big(amount).round(0, 0).toFixed(0)).toLocaleString("en-US")}`;

/**
 * What the account the paycheck leaves moves today: all of it above what it keeps, less what the
 * plan already sends elsewhere (`leaving`, the spare cash or a Roth contribution), so two moves
 * never count the same dollars.
 */
function wholeMove(a: AccountComparison, leaving?: Record<string, string>) {
  const keep = a.keep && new Big(a.keep).gt(0) ? a.keep : null;
  const out = new Big(leaving?.[a.account_id] ?? "0");
  const left = new Big(a.today)
    .minus(keep ?? "0")
    .minus(out)
    .round(0, 0);
  return {
    name: a.account_name,
    amount: (left.gt(0) ? left : new Big(0)).toFixed(0),
    keep,
    ...(out.gt(0) ? { after_plan: true } : {}),
  };
}

/** What the pick's kept floor stops earning once its direct-deposit rate goes with the paycheck. */
function keptLoss(a: AccountComparison, rates: { paycheck: Big; plain: Big }): Big | null {
  if (!a.keep || new Big(a.keep).lte(0) || rates.paycheck.lte(rates.plain)) return null;
  return new Big(a.keep).times(rates.paycheck.minus(rates.plain)).div(100);
}

const lowerFirst = (s: string) => (s ? s[0]?.toLowerCase() + s.slice(1) : s);

function daysSince(at: string, today: string) {
  return Math.floor((Date.parse(today) - Date.parse(at.slice(0, 10))) / DAY_MS);
}

export function addDays(day: string, days: number) {
  return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The ideas on the owner's data now: the Cash page's watch list and the planner's held findings,
 * with what the agent and the owner said about each. Runs as tidysum_agent.
 */
export async function readIdeas(db: AgentDb, catalogs: Catalogs, today: string): Promise<Ideas> {
  const deposits = catalogs.deposits;
  const detection = await detectMisallocations(db, catalogs, today);
  const held = detection.held ?? [];
  if (!deposits) {
    return {
      as_of: today,
      ideas: [],
      held: buildIdeasHeld(held),
      min_annual_value: money(IDEA_MIN),
      how: HOW,
    };
  }
  const compared = await compareWithSpare(db, deposits, today);
  const covered = new Set(
    detection.items.flatMap((m) =>
      m.detector === "deposit_rate" && m.product_id ? [m.product_id] : [],
    ),
  );
  const built = buildIdeas({
    today,
    catalog: deposits,
    watching: compared.watching,
    accounts: compared.accounts,
    covered,
    held,
    passes: await readPasses(db),
    actions: await readIdeaActions(db),
    leaving: compared.leaving,
  });
  for (const idea of built.ideas) {
    if (idea.status !== "to_decide") continue;
    const fit = await ideaFits(db, catalogs, idea, null, today);
    idea.fits = fit.fits;
    idea.fits_from = fit.from;
  }
  return built;
}

/** JSON with keys in order: Postgres jsonb keeps its own key order, so a plain stringify differs. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * An action suggested from an idea and still waiting for the owner takes the idea as it is now:
 * its steps, its yearly value and Tidysum's numbers around the agent's reason (the owner,
 * 2026-12-14: an X Money suggestion moved everything out of the savings account they wanted a
 * backup left in; the agent sets that account's keep, and the action follows). Quietly, as
 * draftActions brings a waiting action's numbers up to date: nobody approved it yet. Once
 * approved, it stays as the owner saw it. Only actions suggest_idea wrote: an agent's own
 * proposal under an idea's key keeps its own steps. Runs as the owner; returns how many changed.
 */
export async function restepIdeaActions(
  db: Db,
  userId: string,
  ideas: Pick<Ideas, "ideas">,
): Promise<number> {
  const waiting = ideas.ideas.flatMap((x) =>
    x.status === "suggested" && x.action ? [{ id: x.action.id, idea: x }] : [],
  );
  if (!waiting.length) return 0;
  const rows = await db
    .select({
      id: proposal.id,
      steps: proposal.steps,
      rationale: proposal.rationale,
      value: proposal.expectedAnnualValue,
      validation: proposal.validation,
    })
    .from(proposal)
    .where(
      and(
        eq(proposal.userId, userId),
        inArray(
          proposal.id,
          waiting.map((w) => w.id),
        ),
        inArray(proposal.state, ["proposed", "blocked"]),
      ),
    );
  let n = 0;
  for (const r of rows) {
    const idea = waiting.find((w) => w.id === r.id)?.idea;
    const numbers = (r.validation as { numbers?: { idea?: string } } | null)?.numbers;
    if (!idea || numbers?.idea !== idea.key) continue;
    const reason = reasonIn(r.rationale);
    const rationale = reason ? ideaRationale(idea, reason) : r.rationale;
    const value = money(new Big(idea.annual_value));
    if (
      stable(r.steps ?? []) === stable(idea.steps) &&
      rationale === r.rationale &&
      r.value !== null &&
      new Big(r.value).eq(value)
    ) {
      continue;
    }
    const moved = await db
      .update(proposal)
      .set({ steps: idea.steps, rationale, expectedAnnualValue: value })
      .where(
        and(
          eq(proposal.userId, userId),
          eq(proposal.id, r.id),
          inArray(proposal.state, ["proposed", "blocked"]),
        ),
      )
      .returning({ id: proposal.id });
    if (moved.length) n++;
  }
  return n;
}

/**
 * Why Tidysum's planner would hold an idea back beside the open action list, as an action
 * starting on `notBefore` (decision 0030's rules: a bonus that needs the paycheck, a bigger
 * suggestion that does), or that it would push aside something waiting there; null when it fits.
 * `from` is the first day it would fit, when it doesn't now and one is in sight.
 */
export function ideaFits(
  db: AgentDb,
  catalogs: Catalogs,
  idea: Pick<Idea, "key" | "title" | "annual_value" | "steps">,
  notBefore: string | null,
  today: string,
): Promise<{ fits: string | null; from: string | null }> {
  return wouldFit(
    db,
    today,
    catalogs,
    (inst, household, day) => ({
      key: idea.key,
      label: idea.title,
      value: idea.annual_value,
      claims: ideaClaims(
        { finding_key: idea.key, steps: idea.steps, not_before: day },
        inst,
        today,
        household,
      ),
    }),
    notBefore,
  );
}

const buildIdeasHeld = (held: Held[]): HeldIdea[] =>
  held.map((h) => ({ key: h.key, label: h.label, why: h.reason, behind: h.behind }));

/** The agent's latest pass on each idea, from the audit log (`idea.passed`). */
export async function readPasses(db: AgentDb): Promise<Map<string, Considered>> {
  const { rows } = await db.query<{
    key: string;
    at: Date;
    actor: string;
    reason: string | null;
    value: string | null;
    revisit_after: string | null;
  }>(
    `select distinct on (data->>'key') data->>'key' as key, at, actor,
        data->>'reason' as reason, data->>'value' as value, data->>'revisit_after' as revisit_after
       from audit_event
      where event = 'idea.passed'
      order by data->>'key', id desc`,
  );
  return new Map(
    rows.map((r) => {
      const at = new Date(r.at).toISOString();
      return [
        r.key,
        {
          at,
          by: r.actor,
          reason: r.reason ?? "",
          value: r.value ?? "0",
          revisit_after: r.revisit_after ?? addDays(at.slice(0, 10), REVISIT_DAYS),
        },
      ];
    }),
  );
}

/** The latest action per idea key. */
export async function readIdeaActions(db: AgentDb) {
  const { rows } = await db.query<{
    id: string;
    finding_key: string;
    state: string;
    at: Date;
    value: string | null;
  }>(
    `select distinct on (finding_key) id, finding_key,
        state,
        coalesce(decided_at, created_at) as at, expected_annual_value::text as value
       from proposal
      where finding_key like $1
        -- One its agent took back is no one's no, and doesn't undo the owner's on one before.
        and not (state = 'dismissed' and exists (select 1 from audit_event e
          where e.proposal_id = proposal.id and e.event = 'proposal.withdrawn'
            and e.data ->> 'by_agent' = 'true'))
      order by finding_key, created_at desc`,
    [`${IDEA_PREFIX}%`],
  );
  return new Map(
    rows.map((r) => [
      r.finding_key,
      { id: r.id, state: r.state, at: new Date(r.at).toISOString(), value: r.value },
    ]),
  );
}

export type SuggestResult =
  | { ok: true; action_id: string; next: string }
  | { ok: false; reason: string };

/**
 * The owner's agent suggests an idea (suggest_idea): an action with Tidysum's own steps and value,
 * and the agent's reason beside it. It waits for the owner like any other; nothing moves before
 * they approve. Runs as tidysum_proposer.
 */
export async function suggestIdea(
  proposer: AgentDb,
  ideas: Ideas,
  input: { key: string; reason: string; not_before?: string | undefined },
  policyVersionId: string,
  source: string,
  today: string,
  /** Why the planner would hold it back starting on that day, or null when it fits. */
  fits: (
    idea: Idea,
    notBefore: string | null,
  ) => Promise<{ fits: string | null; from: string | null }> = async () => ({
    fits: null,
    from: null,
  }),
): Promise<SuggestResult> {
  const idea = ideas.ideas.find((x) => x.key === input.key);
  if (!idea) {
    return {
      ok: false,
      reason: ideas.held.some((h) => h.key === input.key)
        ? "Tidysum's planner holds that one back for now; it comes back by itself once what holds it is done."
        : "No idea with that key: use a key from list_ideas.",
    };
  }
  if (idea.status === "suggested") {
    return {
      ok: false,
      reason: `A suggestion for it is already there (action ${idea.action?.id}).`,
    };
  }
  if (idea.status === "owner_said_no") {
    return {
      ok: false,
      reason: "The owner said no thanks to it. It comes back if it grows by a clear margin.",
    };
  }
  const reason = tidy(checkNote(input.reason) ?? "");
  if (reason.length < 3) return { ok: false, reason: "Say why, in a sentence the owner can read." };
  if (input.not_before && input.not_before < today) {
    return { ok: false, reason: "not_before is in the past: leave it out to start now." };
  }
  if (input.not_before && input.not_before > addDays(today, 366)) {
    return { ok: false, reason: "not_before can be at most a year away: pass on it until then." };
  }
  const held = await fits(idea, input.not_before ?? null);
  if (held.fits) {
    return {
      ok: false,
      reason:
        `It doesn't fit with the rest of the plan yet: ${held.fits} ` +
        (held.from
          ? `It fits from ${held.from}: suggest it with not_before ${held.from}, or pass on it.`
          : "Pass on it with a revisit_after for when that's done."),
    };
  }
  const value = new Big(idea.annual_value);
  const rationale = ideaRationale(idea, reason);
  const id = randomUUID();
  const client = await proposer.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into proposal
         (id, user_id, policy_version_id, source, title, rationale, state, validation, category,
          expected_annual_value, finding_key, steps, not_before)
       values ($1, tidysum_session_user(), $2, $3, $4, $5, 'proposed', $6, 'cash', $7::numeric,
               $8, $9, $10)`,
      [
        id,
        policyVersionId,
        source,
        idea.title,
        rationale,
        { violations: [], warnings: [], numbers: { idea: idea.key } },
        money(value),
        idea.key,
        JSON.stringify(idea.steps),
        input.not_before ?? null,
      ],
    );
    await client.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, 'proposal.created', $2, $3)`,
      [
        source,
        id,
        {
          state: "proposed",
          policy_version: policyVersionId,
          finding_key: idea.key,
          reason,
          idea,
          not_before: input.not_before ?? null,
        },
      ],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return {
    ok: true,
    action_id: id,
    next: "Waiting for the owner on Tidysum's Actions page; once they approve, carry it out.",
  };
}

/** An idea action's words: Tidysum's numbers around the agent's reason. */
function ideaRationale(idea: Idea, reason: string): string {
  const value = new Big(idea.annual_value);
  const catches = idea.catches.filter((c) => !/sign-up bonus/i.test(c));
  const pick = idea.changes_your_pick
    ? ` It replaces your pick, ${idea.changes_your_pick.name}: say no thanks to keep it.`
    : "";
  const needs = idea.needs ? ` That rate needs ${lowerFirst(idea.needs)}.` : "";
  return (
    `About $${value.round(0, 0).toFixed(0)} more a year: ${idea.name} pays ${idea.apy}% on the ` +
    `$${Number(new Big(idea.on_balance).round(0, 0).toFixed(0)).toLocaleString("en-US")} of bank ` +
    `cash that stays in the bank.${needs}${pick}${AGENT_SAYS}${reason.replace(/\.?$/, ".")}` +
    // Sign-up bonuses stay on the Bonuses page: the Actions page never mentions them.
    (catches.length ? `\n\n${catches.join(" ")}` : "") +
    `\n\nRate checked ${idea.verified_on}: ${idea.source_url}`
  );
}

const AGENT_SAYS = "\n\nYour agent suggests it: ";

/** The agent's reason in a rationale `ideaRationale` wrote, or null once it was reworded. */
function reasonIn(rationale: string): string | null {
  const at = rationale.indexOf(AGENT_SAYS);
  if (at < 0) return null;
  const rest = rationale.slice(at + AGENT_SAYS.length);
  const end = rest.indexOf("\n\n");
  return end < 0 ? null : rest.slice(0, end);
}

export type PassResult = { ok: true; revisit_after: string } | { ok: false; reason: string };

/**
 * The agent passes on an idea for now (pass_on_idea), with why: kept in the audit log, shown
 * beside the option on the Cash page and in the Agent page's history, and not asked again until
 * `revisit_after` or until it grows.
 */
export async function passOnIdea(
  proposer: AgentDb,
  ideas: Ideas,
  input: { key: string; reason: string; revisit_after?: string | undefined },
  actor: string,
  today: string,
): Promise<PassResult> {
  const idea = ideas.ideas.find((x) => x.key === input.key);
  if (!idea) return { ok: false, reason: "No idea with that key: use a key from list_ideas." };
  if (idea.status !== "to_decide" && idea.status !== "passed") {
    return {
      ok: false,
      reason:
        idea.status === "owner_said_no"
          ? "The owner already said no thanks to it; that stands."
          : "An action for it is already there: stop_action it if it no longer fits.",
    };
  }
  const reason = tidy(checkNote(input.reason) ?? "");
  if (reason.length < 3) return { ok: false, reason: "Say why, in a sentence the owner can read." };
  const max = addDays(today, 366);
  const revisit = input.revisit_after ?? addDays(today, REVISIT_DAYS);
  if (revisit <= today) return { ok: false, reason: "revisit_after has to be after today." };
  if (revisit > max)
    return { ok: false, reason: `revisit_after can be at most a year away (${max}).` };
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'idea.passed', null, $2)`,
    [
      actor,
      {
        key: idea.key,
        label: idea.name,
        value: idea.annual_value,
        reason,
        revisit_after: revisit,
      },
    ],
  );
  return { ok: true, revisit_after: revisit };
}

const tidy = (s: string) => s.trim().replace(/\s+/g, " ").slice(0, 500);

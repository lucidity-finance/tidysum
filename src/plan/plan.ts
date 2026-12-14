import { type Action, listActions, NEW_MONEY_KEY, plansElected } from "../actions/actions.js";
import type { BonusCatalog } from "../bonuses/catalog.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { CardCatalog } from "../products/cardCatalog.js";
import type { Catalog } from "../products/catalog.js";
import { parseSwitchKey } from "../spending/spending.js";
import {
  type Arbitration,
  addDays,
  arbitrate,
  CARD_GAP_DAYS,
  type Held,
  OPEN_END,
  type PlanHousehold,
  type PlanItem,
} from "./arbitrate.js";
import {
  type Claim,
  type ClaimSource,
  claimsOf,
  claimsOfRows,
  type Institutions,
  namesInstitution,
} from "./claims.js";
import { type Household, readHousehold } from "./household.js";

// Decision 0030: the step between finding and asking. Detectors each look at one thing; this
// weighs everything they found against the whole household and what is already under way, and
// holds back what doesn't fit, with the reason, before anything reaches the owner. The same
// arbitration runs over the open action list as a screen check (actions.fit_together), so what
// slips through any other way is caught there too.

/** A finding as the planner needs it (detect.ts's Misallocation fits). */
export interface PlanFinding extends ClaimSource {
  action: string;
  annual_cost: string;
}

export interface PlanCatalogs {
  deposits?: Catalog | undefined;
  bonuses?: BonusCatalog | undefined;
  cards?: CardCatalog | undefined;
}

/** Each catalog product's institutions: deposit products and welcome bonus offers. */
export function institutionsFrom(catalogs: PlanCatalogs): Institutions {
  const map = new Map<string, string[]>();
  for (const p of catalogs.deposits?.products ?? []) map.set(p.id, p.institutions);
  for (const o of catalogs.bonuses?.offers ?? []) map.set(o.id, o.institutions);
  const debit = new Set(
    (catalogs.cards?.cards ?? []).filter((c) => c.kind === "debit").map((c) => c.id),
  );
  const depositMin = new Map<string, string>();
  for (const p of catalogs.deposits?.products ?? []) {
    const min = p.conditional_apy?.direct_deposit_min;
    if (min) depositMin.set(p.id, min);
  }
  return Object.assign((id: string) => map.get(id) ?? null, {
    debit: (id: string) => debit.has(id),
    depositMin: (id: string) => depositMin.get(id) ?? null,
  });
}

const held = (h: Pick<Household, "institutions">, wanted: string[]) =>
  wanted.length > 0 && h.institutions.some((i) => wanted.some((w) => namesInstitution(i, w)));

/**
 * A finding's claims in this household. Moving money to a bank the owner already uses opens
 * nothing: that part of a better-rate move is already done.
 */
function findingClaims(f: ClaimSource, h: Household, inst: Institutions, today: string): Claim[] {
  const claims = claimsOf(f, inst, today);
  if (f.detector !== "deposit_rate") return claims;
  return claims.filter((c) => c.kind !== "opens" || !held(h, c.institutions));
}

/**
 * What an action with no finding behind it changes about a payee or a plan: an autopay moving to
 * another account, the new-money action setting a workplace plan's paycheck elections.
 */
function ownChanges(a: Pick<Action, "finding_key" | "steps" | "title">): Claim[] {
  const move = parseSwitchKey(a.finding_key);
  if (move) {
    return [
      { kind: "payee", payee: move.merchant, name: nameOfKey(move.merchant), change: "move" },
    ];
  }
  if (a.finding_key === NEW_MONEY_KEY) {
    return plansElected(a.steps ?? []).map((plan) => ({
      kind: "elections",
      plan: plan.toLowerCase(),
      name: plan,
    }));
  }
  return [];
}

/**
 * What an action an agent suggested from an idea takes (decision 0042): it opens an account at
 * the idea's provider, and when its steps move the paycheck there, the whole paycheck from its
 * first day on. Without this the planner couldn't weigh it against a bonus that needs the paycheck.
 */
export function ideaClaims(
  a: Pick<Action, "finding_key" | "steps"> & { not_before?: string | null },
  inst: Institutions,
  today: string,
  /** The household: an account at a bank the owner already uses opens nothing. */
  h?: Pick<Household, "institutions">,
): Claim[] {
  const key = a.finding_key ?? "";
  if (!key.startsWith(IDEA_ACCOUNT)) return [];
  const product = key.slice(IDEA_ACCOUNT.length);
  const institutions = inst(product) ?? [];
  const claims: Claim[] =
    h && held(h, institutions) ? [] : [{ kind: "opens", account: "bank", product, institutions }];
  if ((a.steps ?? []).some((st) => st.needs_you === PAYROLL || /direct deposit/i.test(st.text))) {
    // What its rate needs of each paycheck when the catalog says, else the whole paycheck: the
    // rest can still go where a sign-up bonus sends part of one.
    claims.push({
      kind: "paycheck",
      amount: inst.depositMin?.(product) ?? null,
      from: a.not_before && a.not_before > today ? a.not_before : today,
      until: OPEN_END,
      to: product,
    });
  }
  return claims;
}
const PAYROLL = "Payroll sign-in";
const IDEA_ACCOUNT = "idea:account:";

/** Suggestions waiting for the owner with no finding behind them, snoozed or not. */
async function waitingWithoutFinding(
  db: AgentDb,
): Promise<
  Pick<Action, "id" | "title" | "finding_key" | "steps" | "expected_annual_value" | "not_before">[]
> {
  const { rows } = await db.query<
    Pick<Action, "id" | "title" | "finding_key" | "steps" | "expected_annual_value" | "not_before">
  >(
    `select id, title, finding_key, steps, to_char(not_before, 'YYYY-MM-DD') as not_before,
       expected_annual_value::numeric(19,2)::text as expected_annual_value
     from proposal
     where state in ('proposed', 'blocked')
       and (finding_key = $1 or finding_key like 'autopay\\_switch:%' or finding_key like $2)`,
    [NEW_MONEY_KEY, `${IDEA_ACCOUNT}%`],
  );
  return rows;
}

/** The claims that change a payee or a plan's elections, or with `others`, all but those. */
const changesOnly = (claims: Claim[], others = false) =>
  claims.filter((c) => (c.kind === "payee" || c.kind === "elections") !== others);

/** What an open action holds or reaches for: its finding's numbers, else the transfers it lists. */
export function actionClaims(
  a: Pick<Action, "finding_key" | "steps" | "title"> &
    Partial<Pick<Action, "finding" | "actions" | "not_before">>,
  h: Household,
  inst: Institutions,
  today: string,
): Claim[] {
  if (a.finding) {
    return findingClaims(
      {
        detector: a.finding.detector,
        key: a.finding.key,
        account_ids: a.finding.account_ids,
        product_id: a.finding.product_id,
        inputs: a.finding.inputs,
      },
      h,
      inst,
      today,
    );
  }
  return [...ownChanges(a), ...ideaClaims(a, inst, today, h), ...claimsOfRows(a.actions ?? [])];
}

/**
 * Cards applied for lately: a done application still holds the next one for CARD_GAP_DAYS, so a
 * second card doesn't follow the day after the first.
 */
function recentApplications(
  finished: Action[],
  h: Household,
  inst: Institutions,
  today: string,
): PlanItem[] {
  return finished.flatMap((a) => {
    const on = a.decided_at ? String(a.decided_at).slice(0, 10) : null;
    if (!on || addDays(on, CARD_GAP_DAYS) <= today) return [];
    const claims = actionClaims(a, h, inst, today).filter((c) => c.kind === "credit_check");
    if (!claims.length) return [];
    return [
      {
        key: a.finding_key ?? a.id,
        label: a.title,
        value: "0",
        committed: true,
        done_on: on,
        claims,
      },
    ];
  });
}

/**
 * Bills cancelled within the card report's year of spending: it keeps counting a bill paid
 * fewer than three times, or charged in the last 90 days, as one that could move to a card, so a
 * done cancel keeps its bill out of other plans meanwhile, unless it charged again since.
 */
async function recentCancels(db: AgentDb, today: string): Promise<PlanItem[]> {
  const { rows } = await db.query<{ finding_key: string; title: string; done_on: string }>(
    `select finding_key, title, to_char(decided_at, 'YYYY-MM-DD') as done_on
     from proposal
     where state in ('done', 'confirmed') and finding_key like 'recurring\\_cancel:%'
       and decided_at >= $1::date - ${CANCEL_DAYS}`,
    [today],
  );
  return rows.map((r) => {
    const payee = r.finding_key.slice("recurring_cancel:".length);
    return {
      key: r.finding_key,
      label: r.title,
      value: "0",
      committed: true,
      done_on: r.done_on,
      claims: [{ kind: "payee", payee, name: nameOfKey(payee), change: "cancel" }],
    };
  });
}
/** The card report's window of spending (cards.ts WINDOW_DAYS). */
const CANCEL_DAYS = 365;

/** A spending key as a name, when nothing names it better: "anytime-fitness" is "Anytime Fitness". */
const nameOfKey = (key: string) =>
  key.replace(/-/g, " ").replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase());

/**
 * An approved action's claims from its fresh finding, with any piece the owner approved it
 * without (one a run since then dropped, like a bill being cancelled) marked pending: it can still
 * give way, so the approved action keeps the shape it was approved in.
 */
function approvedClaims(fresh: Claim[], approved: Claim[]): Claim[] {
  const id = (c: Claim) =>
    c.kind === "payee" ? `payee:${c.payee}` : c.kind === "elections" ? `elections:${c.plan}` : null;
  const had = new Set(approved.map(id).filter((x) => x !== null));
  return fresh.map((c) =>
    (c.kind === "payee" || c.kind === "elections") && c.part && !had.has(id(c) ?? "")
      ? { ...c, pending: true }
      : c,
  );
}

const inProgress = (f: Pick<ClaimSource, "detector" | "inputs">) =>
  f.detector === "welcome_bonus" && (f.inputs as { status?: string }).status === "in_progress";

export interface PlanResult<T extends PlanFinding> extends Arbitration {
  /** The findings that fit, with what the household adds to them (an account already held). */
  items: T[];
  household: Household;
}

/** Weighs the findings against the household and what's under way. */
export async function planFindings<T extends PlanFinding>(
  db: AgentDb,
  today: string,
  findings: T[],
  catalogs: PlanCatalogs,
  card_ids: string[],
): Promise<PlanResult<T>> {
  const household = await readHousehold(db, today, card_ids);
  const inst = institutionsFrom(catalogs);
  const { in_progress, scheduled, finished } = await listActions(db, today);
  const approved = [...in_progress, ...scheduled];
  const byKey = new Map(findings.map((f) => [f.key, f]));

  // What the owner approved each action as: the finding as it stood then.
  const { rows: drafted } = await db.query<{
    id: string;
    drafted_from: { inputs?: Record<string, unknown>; account_ids?: string[] } | null;
  }>("select id, drafted_from from proposal where state = 'approved' and drafted_from is not null");
  const asApproved = new Map(
    drafted.flatMap((r) =>
      r.drafted_from?.inputs
        ? [
            [
              r.id,
              {
                inputs: r.drafted_from.inputs,
                ...(r.drafted_from.account_ids ? { account_ids: r.drafted_from.account_ids } : {}),
              },
            ] as const,
          ]
        : [],
    ),
  );
  // What the owner said no to changes nothing: a cancel they dismissed doesn't settle the bill.
  const { rows: dismissed } = await db.query<{ key: string }>(
    "select key from misallocation where state = 'dismissed'",
  );
  const saidNo = new Set(dismissed.map((r) => r.key));
  const own = (f: T) => {
    const claims = findingClaims(f, household, inst, today);
    return saidNo.has(f.key) ? changesOnly(claims, true) : claims;
  };

  const items: PlanItem[] = [];
  const committed = new Set<string>();
  for (const r of [
    ...recentApplications(finished, household, inst, today),
    ...(await recentCancels(db, today)),
  ]) {
    if (committed.has(r.key) || byKey.has(r.key)) continue;
    committed.add(r.key);
    items.push(r);
  }
  for (const a of approved) {
    const key = a.finding_key ?? a.id;
    if (committed.has(key)) continue;
    committed.add(key);
    const now = a.finding_key ? byKey.get(a.finding_key) : undefined;
    items.push({
      key,
      label: a.title,
      value: a.expected_annual_value ?? "0",
      committed: true,
      claims: now
        ? approvedClaims(
            findingClaims(now, household, inst, today),
            asApproved.get(a.id)
              ? findingClaims(
                  { ...now, ...(asApproved.get(a.id) as Partial<ClaimSource>) },
                  household,
                  inst,
                  today,
                )
              : actionClaims(a, household, inst, today),
          )
        : actionClaims(a, household, inst, today),
    });
  }
  // Suggestions with no finding behind them (an autopay move the agent suggested, the new-money
  // action), snoozed ones too: this pass can't withdraw them, but the findings weigh against what
  // they change like any other suggestion's.
  const theirs = new Set<string>();
  for (const a of await waitingWithoutFinding(db)) {
    const key = a.finding_key ?? a.id;
    if (byKey.has(key) || committed.has(key)) continue;
    // An agent's account switch (decision 0042) holds all it takes: its bank and the paycheck.
    const all = actionClaims(a, household, inst, today);
    const claims = a.finding_key?.startsWith(IDEA_ACCOUNT) ? all : changesOnly(all);
    if (!claims.length) continue;
    theirs.add(key);
    items.push({ key, label: a.title, value: a.expected_annual_value ?? "0", claims, first: true });
  }
  const names = new Map((catalogs.bonuses?.offers ?? []).map((o) => [o.id, o.name]));
  for (const u of household.under_way) {
    if (committed.has(u.key)) continue;
    committed.add(u.key);
    const offer = u.key.slice("welcome_bonus:".length);
    const name = names.get(offer);
    items.push({
      ...u,
      label: name ? `The ${name} bonus under way` : "The sign-up bonus you're already earning",
    });
  }
  for (const f of findings) {
    if (committed.has(f.key)) continue;
    const progress = inProgress(f);
    if (progress) committed.add(f.key);
    items.push({
      key: f.key,
      label: f.action,
      value: f.annual_cost,
      committed: progress,
      claims: own(f),
    });
  }

  const all = arbitrate(household, items);
  const result = {
    ...all,
    held: all.held.filter((h) => !theirs.has(h.key)),
    trimmed: all.trimmed.filter((t) => !theirs.has(t.key)),
  };
  const out = new Set(result.held.map((h) => h.key));
  return {
    ...result,
    household,
    items: findings.filter((f) => !out.has(f.key)).map((f) => annotate(f, household)),
  };
}

/** A better-rate move to a bank the owner already uses says so, so its steps don't open one. */
function annotate<T extends PlanFinding>(f: T, h: Household): T {
  if (f.detector !== "deposit_rate") return f;
  const alt = (f.inputs as { alternative?: { institutions?: unknown } }).alternative;
  const wanted = Array.isArray(alt?.institutions)
    ? alt.institutions.filter((x): x is string => typeof x === "string")
    : [];
  return held(h, wanted) ? { ...f, inputs: { ...f.inputs, already_held: true } } : f;
}

export type { Held };

/**
 * The open action list weighed as one plan: what's approved holds its claims, and every action
 * still waiting for the owner must fit beside it and beside each other. Whatever doesn't is a
 * contradiction on the Actions page (screen check actions.fit_together).
 */
export async function arbitrateActions(
  db: AgentDb,
  today: string,
  catalogs: PlanCatalogs,
): Promise<Arbitration> {
  const { household, items } = await openPlan(db, today, catalogs);
  return arbitrate(household, items);
}

/**
 * Whether a suggestion not made yet would fit beside the open action list (decision 0042): null
 * when it does, else why it would be held back, as the Actions page's fit check would say.
 */
export async function wouldFit(
  db: AgentDb,
  today: string,
  catalogs: PlanCatalogs,
  candidate: (inst: Institutions, h: Household, notBefore: string | null) => PlanItem,
  notBefore: string | null,
): Promise<{ fits: string | null; from: string | null }> {
  const { household, items, inst } = await openPlan(db, today, catalogs);
  return fitBeside(household, items, (day) => candidate(inst, household, day), notBefore, today);
}

/**
 * Whether an item made to start on a day fits beside the plan's items (see `misfit`), and when
 * it doesn't, the first day it would: the day after one of the paycheck windows there ends.
 */
export function fitBeside(
  household: PlanHousehold,
  items: PlanItem[],
  make: (notBefore: string | null) => PlanItem,
  notBefore: string | null,
  today: string,
): { fits: string | null; from: string | null } {
  const fits = misfit(household, items, make(notBefore));
  if (!fits) return { fits, from: null };
  const ends = [
    ...new Set(
      items.flatMap((i) =>
        i.claims.flatMap((c) =>
          c.kind === "paycheck" && c.until < OPEN_END ? [addDays(c.until, 1)] : [],
        ),
      ),
    ),
  ]
    .filter((d) => d > (notBefore ?? today))
    .sort();
  for (const day of ends) if (!misfit(household, items, make(day))) return { fits, from: day };
  return { fits, from: null };
}

/**
 * Why a suggestion wouldn't fit beside the open action list: it would be held back itself, or it
 * would push aside something waiting there that fits without it. Null when it fits.
 */
function misfit(household: PlanHousehold, items: PlanItem[], item: PlanItem): string | null {
  const rest = items.filter((i) => i.key !== item.key);
  const before = arbitrate(household, rest);
  const after = arbitrate(household, [...rest, item]);
  const mine = [...after.held, ...after.clashes].find((h) => h.key === item.key);
  if (mine) return mine.reason;
  const was = new Set([...before.held, ...before.clashes].map((h) => h.key));
  const pushed = [...after.held, ...after.clashes].find((h) => !was.has(h.key));
  return pushed ? `It would push aside "${pushed.label}", which is waiting for the owner.` : null;
}

/** The open action list as plan items: approved first, then what's under way, then the rest. */
async function openPlan(db: AgentDb, today: string, catalogs: PlanCatalogs) {
  const { queue, extras, in_progress, scheduled, finished } = await listActions(db, today);
  const { rows: cards } = await db.query<{ card_id: string }>(
    `select card_id from card_assignment
     union select card_id from added_card`,
  );
  const household = await readHousehold(
    db,
    today,
    cards.map((c) => c.card_id),
  );
  const inst = institutionsFrom(catalogs);
  const items: PlanItem[] = [];
  const seen = new Set<string>();
  const add = (a: Action, committed: boolean) => {
    const key = a.finding_key ?? a.id;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      key,
      label: a.title,
      value: a.expected_annual_value ?? "0",
      committed:
        committed || (!!a.finding && inProgress({ ...a.finding, inputs: a.finding.inputs ?? {} })),
      // As in planFindings: what an agent's own suggestion or the new-money action changes comes
      // first, so a finding that changes the same thing is the one called out.
      first:
        !committed &&
        !a.finding &&
        (ownChanges(a).length > 0 || !!a.finding_key?.startsWith(IDEA_ACCOUNT)),
      claims: actionClaims(a, household, inst, today),
    });
  };
  for (const a of [...in_progress, ...scheduled]) add(a, true);
  for (const r of [
    ...recentApplications(finished, household, inst, today),
    ...(await recentCancels(db, today)),
  ]) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    items.push(r);
  }
  for (const u of household.under_way) {
    if (seen.has(u.key)) continue;
    seen.add(u.key);
    items.push(u);
  }
  for (const a of [...queue, ...extras]) add(a, false);
  return { household, items, inst };
}

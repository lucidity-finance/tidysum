import { type Action, listActions } from "../actions/actions.js";
import type { BonusCatalog } from "../bonuses/catalog.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { CardCatalog } from "../products/cardCatalog.js";
import type { Catalog } from "../products/catalog.js";
import {
  type Arbitration,
  addDays,
  arbitrate,
  CARD_GAP_DAYS,
  type Held,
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
  return Object.assign((id: string) => map.get(id) ?? null, {
    debit: (id: string) => debit.has(id),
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

/** What an open action holds or reaches for: its finding's numbers, else the transfers it lists. */
export function actionClaims(
  a: Pick<Action, "finding" | "actions">,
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
  return claimsOfRows(a.actions ?? []);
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

  const items: PlanItem[] = [];
  const committed = new Set<string>();
  for (const r of recentApplications(finished, household, inst, today)) {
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
        ? findingClaims(now, household, inst, today)
        : actionClaims(a, household, inst, today),
    });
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
      claims: findingClaims(f, household, inst, today),
    });
  }

  const result = arbitrate(household, items);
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
      claims: actionClaims(a, household, inst, today),
    });
  };
  for (const a of [...in_progress, ...scheduled]) add(a, true);
  for (const r of recentApplications(finished, household, inst, today)) {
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
  return arbitrate(household, items);
}

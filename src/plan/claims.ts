import Big from "big.js";
import { cleanPayee, merchantKey } from "../spending/spending.js";

// What a suggestion uses up (decision 0030). Every finding and every action reads from one
// household: the same dollars in an account, the same paycheck, the same room for a new credit
// card. A claim names one such thing, so the planner (arbitrate.ts) can see two suggestions
// reaching for it at once, or one reaching for something already promised to an action under way.
// Pure: a finding's or an action's own numbers in, its claims out.

export type Claim =
  /**
   * Takes this much cash out of a bank account. `within_bank`: to another bank account, so the
   * buffer moves with it rather than being spent; otherwise it leaves the bank (a brokerage, an
   * IRA) and only what is above the buffer can go.
   */
  | { kind: "cash"; account_id: string; amount: string; to: string; within_bank?: boolean }
  /** Takes this much of the cash above the buffer, from whichever bank account has it. */
  | { kind: "spare"; amount: string; to: string }
  /**
   * Sends part of each paycheck somewhere else from `from` through `until`. `amount` null means
   * the whole paycheck (a bonus under way that needs it).
   */
  | { kind: "paycheck"; amount: string | null; from: string; until: string; to: string }
  /** A new credit card application: a hard credit check. */
  | { kind: "credit_check"; product: string }
  /** Opens a new account or card with a provider. */
  | {
      kind: "opens";
      account: "bank" | "brokerage" | "card";
      product: string;
      /** Lowercase name fragments the provider's linked accounts show (catalog `institutions`). */
      institutions: string[];
      /** A card's catalog id, to tell the same card from another one by the same bank. */
      card_id?: string | null;
    }
  /**
   * Changes a repeating charge: `cancel` ends it, `move` pays it from another account or card,
   * `price` gets it cheaper. A cancel leaves nothing else to change about it, and one payee moves
   * to one place at a time. `payee` is the spending key (merchantKey), `name` how the owner knows it.
   * `part`: one piece of a bigger suggestion (one bill of many moving to a card), which can drop
   * it and still stand, rather than give way whole.
   */
  | {
      kind: "payee";
      payee: string;
      name: string;
      change: "cancel" | "move" | "price";
      part?: boolean;
      /** A piece the owner hasn't approved yet, of an action they approved without it. */
      pending?: boolean;
      /** Its last charge, when known: a cancel done before it didn't stop it. */
      last_date?: string;
    }
  /**
   * Sets how a workplace plan invests each paycheck (its fund elections). One election at a time:
   * two suggestions that each set it would leave the owner with whichever went last. `plan` is
   * the plan's name, lowercase; `part` as for payee.
   */
  | { kind: "elections"; plan: string; name: string; part?: boolean; pending?: boolean };

/** What a finding (or the finding behind an action) is: enough to read its claims. */
export interface ClaimSource {
  detector: string;
  key: string;
  account_ids: string[];
  product_id: string | null;
  inputs: Record<string, unknown>;
}

/** A proposal_action row (transfer, payment, trade) an agent's own proposal carries. */
export interface ActionRowLike {
  kind: string;
  from_account_id: string | null;
  to_account?: string | null;
  to_account_id: string | null;
  amount: string | null;
}

/**
 * Whether a linked institution's name is this provider: the catalog fragment as whole words, so
 * "citi" is Citibank's "citi" but not "citizens bank". Both sides lowercase.
 */
export function namesInstitution(institution: string, fragment: string): boolean {
  if (fragment.length < 3) return false;
  const at = institution.indexOf(fragment);
  if (at < 0) return false;
  const edge = (c: string | undefined) => c === undefined || !/[a-z0-9]/.test(c);
  return edge(institution[at - 1]) && edge(institution[at + fragment.length])
    ? true
    : namesInstitution(institution.slice(at + 1), fragment);
}

/** Looks up a catalog product's institutions: deposit products, welcome bonus offers. */
export type Institutions = ((productId: string) => string[] | null) & {
  /** Whether a catalog card is a debit card: no credit check to get one. */
  debit?: (cardId: string) => boolean;
  /**
   * How much of each paycheck a deposit product's best rate needs sent to it (its catalog
   * `direct_deposit_min`), or null when it takes the paycheck (decision 0042).
   */
  depositMin?: (productId: string) => string | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const positive = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  try {
    return new Big(s).gt(0) ? new Big(s).toFixed(2) : null;
  } catch {
    return null;
  }
};
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const DAY_MS = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The claims of one finding, by what its detector does. Unknown detectors claim nothing. */
export function claimsOf(f: ClaimSource, institutions: Institutions, today: string): Claim[] {
  const i = f.inputs;
  switch (f.detector) {
    case "spare_cash": {
      const to = str(obj(i.to)?.name) ?? "a brokerage account";
      const from = Array.isArray(i.from) ? i.from : [];
      return from.flatMap((x): Claim[] => {
        const r = obj(x);
        const id = str(r?.account_id);
        const amount = positive(r?.amount);
        return id && amount ? [{ kind: "cash", account_id: id, amount, to }] : [];
      });
    }
    case "deposit_rate": {
      const alt = obj(i.alternative);
      const id = f.account_ids[0];
      // Only what stays once the spare cash and a Roth IRA leave (withSpareCash), when they do.
      const amount = positive(i.stays) ?? positive(i.movable) ?? positive(i.balance);
      const name = str(alt?.name) ?? "a better-paying account";
      const out: Claim[] = [];
      if (id && amount) {
        out.push({ kind: "cash", account_id: id, amount, to: name, within_bank: true });
      }
      const inst = (Array.isArray(alt?.institutions) ? alt.institutions : []).filter(
        (x): x is string => typeof x === "string",
      );
      const product = str(alt?.product_id);
      out.push({
        kind: "opens",
        account: "bank",
        product: name,
        institutions: inst.length ? inst : product ? (institutions(product) ?? []) : [],
      });
      return out;
    }
    case "roth_ira": {
      if (i.kind === "convert") return [];
      const from = str(obj(i.from_account)?.id);
      const amount = positive(i.available_now);
      const to = str(obj(i.roth_account)?.name) ?? "your Roth IRA";
      return from && amount ? [{ kind: "cash", account_id: from, amount, to }] : [];
    }
    case "card_wallet": {
      const card = f.key.startsWith("card_wallet:") ? f.key.slice("card_wallet:".length) : null;
      const name = str(i.card_name) ?? card ?? "a new card";
      const opens: Claim = {
        kind: "opens",
        account: "card",
        product: name,
        institutions: [],
        card_id: card,
      };
      return card && institutions.debit?.(card)
        ? [opens]
        : [{ kind: "credit_check", product: name }, opens];
    }
    case "welcome_bonus":
      return bonusClaims(f, institutions, today);
    case "recurring_cancel":
    case "recurring_cheaper":
    case "price_increase":
    case "duplicate_recurring": {
      const payee = str(i.merchant);
      if (!payee) return [];
      const change = f.detector === "recurring_cancel" ? "cancel" : "price";
      return [{ kind: "payee", payee, name: str(i.payee) ?? payee, change }];
    }
    case "card_usage": {
      const payees = Array.isArray(i.payees) ? i.payees : [];
      return payees.flatMap((x): Claim[] => {
        const p = obj(x);
        const name = str(p?.payee);
        const payee = str(p?.merchant) ?? (name ? merchantKey(cleanPayee(name)) : null);
        const last = str(p?.last_date);
        return payee && name
          ? [
              {
                kind: "payee",
                payee,
                name,
                change: "move",
                part: true,
                ...(last ? { last_date: last } : {}),
              },
            ]
          : [];
      });
    }
    case "fund_fee":
    case "brokerage_window": {
      const plan = str(i.plan_name);
      return plan && i.paychecks_too === true
        ? [{ kind: "elections", plan: plan.toLowerCase(), name: plan, part: true }]
        : [];
    }
    default:
      return [];
  }
}

function bonusClaims(f: ClaimSource, institutions: Institutions, today: string): Claim[] {
  const i = f.inputs;
  const name = str(i.name) ?? f.product_id ?? "a sign-up bonus";
  const kind = str(i.kind);
  const offer = str(i.offer_id) ?? f.product_id;
  const inst = offer ? (institutions(offer) ?? []) : [];
  const out: Claim[] = [];
  const going = i.status === "in_progress" || !!obj(i.claim);
  if (kind === "card") {
    if (!going) out.push({ kind: "credit_check", product: name });
    if (!going)
      out.push({
        kind: "opens",
        account: "card",
        product: name,
        institutions: inst,
        card_id: str(i.card_id),
      });
    return out;
  }
  if (!going) {
    out.push({
      kind: "opens",
      account: kind === "brokerage" ? "brokerage" : "bank",
      product: name,
      institutions: inst,
    });
  }
  // A brokerage bonus funded with new money draws on the same cash above the buffer as the
  // spare-cash move.
  const needs = positive(i.needs);
  if (kind === "brokerage" && needs && !going) out.push({ kind: "spare", amount: needs, to: name });
  const per = positive(i.per_paycheck);
  if (kind === "bank" && per) {
    const from = str(i.start_on) ?? today;
    out.push({
      kind: "paycheck",
      amount: per,
      from: from < today ? today : from,
      until: str(i.meet_by) ?? addDays(from, 90),
      to: name,
    });
  }
  return out;
}

/** An agent's own proposal: the transfers it lists, from bank accounts. */
export function claimsOfRows(rows: ActionRowLike[]): Claim[] {
  return rows.flatMap((r): Claim[] => {
    const amount = positive(r.amount);
    if (!r.from_account_id || !amount) return [];
    if (r.kind !== "transfer" && r.kind !== "payment" && r.kind !== "buy") return [];
    return [
      {
        kind: "cash",
        account_id: r.from_account_id,
        amount,
        to: r.to_account ?? "another account",
      },
    ];
  });
}

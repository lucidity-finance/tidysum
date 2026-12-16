import Big from "big.js";
import type { BonusCatalog, BonusKind, BonusOffer } from "./catalog.js";

// Which welcome bonuses fit this owner, what each is worth after tax and costs, every downside in
// plain words, and when each can start (decision 0029). Pure: facts in, plan out, so the same
// plan feeds the findings, the Bonuses page and the agent's list_bonuses.

const DAY_MS = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const money = (b: Big) => b.toFixed(2);
const whole = (b: Big | string) => {
  const n = new Big(b).round(0, Big.roundHalfUp);
  return `$${n.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
};
const monthDay = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
const longDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

/** Without a recorded rate, a bonus is taxed at this federal-plus-state rate, and says so. */
export const ASSUMED_TAX_RATE = "0.22";
/** At most this many bank bonuses run at once: each is a new account and a ChexSystems check. */
export const MAX_BANK_AT_ONCE = 2;
/** Days from opening an account until a payroll split to it can take effect. */
const PAYROLL_SETUP_DAYS = 7;
/** An offer that can start within this many days is the next one to do; later ones wait. */
const NEXT_WITHIN_DAYS = 30;
/** A split paycheck amount is rounded up to this, so payroll forms take it as is. */
const ROUND_TO = 10;
const DAYS_PER_MONTH = 30.44;

export const bonusStates = ["started", "met", "paid", "forfeited", "closed", "had_before"] as const;
export type BonusState = (typeof bonusStates)[number];

/** A bonus the owner went for, or an account they had before (table bonus_claim). */
export interface BonusClaim {
  offer_id: string;
  state: BonusState;
  account_id: string | null;
  started_on: string | null;
  deadline_on: string | null;
  keep_until: string | null;
  paid_on: string | null;
  paid_amount: string | null;
  note: string | null;
  set_by: "owner" | "agent";
  /** The day it was last recorded: an agent that checked and found nothing new records it again. */
  updated_on?: string | null;
}

/** A paycheck pattern seen landing (or recorded from the workplace plan). */
export interface PayFacts {
  /** One paycheck, net. */
  paycheck: string;
  /** Days between paychecks. */
  every_days: number;
  /** observed: from deposits; workplace: estimated from the recorded salary. */
  basis: "observed" | "workplace";
  /** The coming paydays, when the schedule is known (workplace pay dates, or the deposits). */
  paydays?: string[];
}

export interface BonusFacts {
  today: string;
  country: string;
  /** The owner's US state, when known (bonus_profile). */
  home_state: string | null;
  /** Federal plus state tax on the last dollar, and whether it was assumed. */
  tax_rate: { rate: string; assumed: boolean };
  investing_enabled: boolean;
  /** The policy steers away from credit cards. */
  avoid_cards: boolean;
  /** Every linked account: institution name (lowercase), type and subtype. */
  accounts: {
    account_id: string;
    institution: string | null;
    type: string;
    subtype: string | null;
    /** A paycheck landed in it in the last 120 days. */
    paychecks: boolean;
  }[];
  /** Catalog card ids the owner holds. */
  held_card_ids: string[];
  pay: PayFacts | null;
  /** Purchases a year that could go on a card, and what the owner's cards pay on them, in percent. */
  card_spend: { yearly: string; reward_rate: string } | null;
  /** Bank cash above the buffer: new money a deposit bonus could use. */
  spare_cash: string | null;
  claims: BonusClaim[];
  /** Each catalog card's base rewards rate (percent) and name. */
  cards: Map<string, { name: string; base_rate: string }>;
  /** Direct deposits seen in each claim's account since it started, by offer id. */
  progress?: Map<string, BonusProgress>;
}

/** What a claim's account shows toward its bonus (src/bonuses/facts.ts). */
export interface BonusProgress {
  deposited: string;
  deposits: number;
  paid: string | null;
  /** For an offer that starts with the first direct deposit: the day it landed. */
  first_deposit_on: string | null;
  /**
   * A sign the bonus may have landed that isn't named as one: a credit of about a tier's amount,
   * or a balance that rose by about that much with no transaction to explain it (a link that
   * shares balances only). Its agent confirms it on the provider's site before recording it.
   */
  hint?: PayoutHint | null;
}

/** A payout that looks like the bonus, seen on one of the provider's accounts. */
export interface PayoutHint {
  how: "credit" | "balance";
  amount: string;
  on: string;
  account_name: string;
}

export type PlanStatus = "in_progress" | "next" | "later" | "not_for_you";

export interface BonusPlanItem {
  offer_id: string;
  kind: BonusKind;
  provider: string;
  name: string;
  status: PlanStatus;
  /** Why it waits, or why it isn't for this owner. */
  why: string | null;
  /** The tier this owner can reach. */
  tier: { needs: string; amount: string; points?: number | undefined } | null;
  /** The bonus as paid, its tax, every cost of getting it, and what's left. */
  gross: string;
  tax: string;
  costs: { label: string; amount: string }[];
  net: string;
  /** What it takes from the owner, in a sentence. */
  plan: string | null;
  /** Direct deposit offers: send this much of each paycheck, this many paychecks. */
  per_paycheck: string | null;
  paychecks: number | null;
  /** Deposits and card spend: how much has to go in. */
  needs: string | null;
  start_on: string | null;
  /** The paychecks a direct deposit split goes on, by payday, when the pay schedule is known. */
  pay_dates: string[] | null;
  /** Open the account by this day for the split to catch the first of `pay_dates`. */
  open_for_pay: string | null;
  /** The requirement is met by about this day, and the bonus paid by this one. */
  meet_by: string | null;
  paid_by: string | null;
  /** Keep the account open (and the money in it) until this day. */
  keep_until: string | null;
  open_by: string | null;
  downsides: string[];
  community: { note: string; source_url: string; seen_on: string }[];
  requirement: string;
  eligibility: string;
  how: string;
  promo_code: string | null;
  card_id: string | null;
  source_url: string;
  verified_on: string;
  /** The recorded claim, with what its account shows since it started. */
  claim: (BonusClaim & { deposited?: string; deposits?: number; paid_seen?: string | null }) | null;
}

export interface BonusPlan {
  as_of: string;
  items: BonusPlanItem[];
  /** In progress and next: what the owner gets after tax and costs. */
  total_net: string;
  tax_rate: { rate: string; assumed: boolean };
  assumptions: string[];
}

const ASSUMPTIONS = [
  "Each bonus is counted after income tax at your marginal rate (bank and brokerage bonuses are taxed as interest or other income; card bonuses earned by spending are treated as a rebate and not taxed), and after every fee and reward it costs you.",
  "Direct deposit bonuses send only the part of each paycheck the bonus needs (a payroll split); the rest keeps going where it goes now, so your main bank's own conditions keep being met.",
  "Card bonuses only count purchases you already make: spending more to reach a bonus isn't worth it.",
  "Offers come from each provider's own page; forum reports are shown as such and never change a number. Tidysum is paid by no one.",
  "One bank bonus at a time per paycheck split, at most two at once, and nothing starts while a bonus already under way still needs your paychecks.",
];

/** Bank bonuses ride on paychecks; card bonuses on spending; brokerage on spare cash. */
const CATEGORY: Record<BonusKind, "cash" | "card" | "securities"> = {
  bank: "cash",
  card: "card",
  brokerage: "securities",
};
export const categoryOf = (kind: BonusKind) => CATEGORY[kind];

const roundUp = (b: Big) => b.div(ROUND_TO).round(0, Big.roundUp).times(ROUND_TO);

function heldAt(
  f: BonusFacts,
  o: BonusOffer,
  test: (a: BonusFacts["accounts"][number]) => boolean,
) {
  return f.accounts.find(
    (a) => !!a.institution && o.institutions.some((i) => a.institution?.includes(i)) && test(a),
  );
}

function shortProvider(p: string) {
  return p
    .replace(/,? N\.A\.$/, "")
    .replace(/ National Bank$/, "")
    .replace(/^The /, "");
}

/** Why this owner can't get the offer at all, or null when they can. */
function ineligible(o: BonusOffer, f: BonusFacts, claim: BonusClaim | undefined): string | null {
  if (claim && !["started", "met"].includes(claim.state)) {
    const when = claim.paid_on ?? claim.started_on;
    const lapsed =
      !!o.lookback_months &&
      !!when &&
      daysBetween(when, f.today) > o.lookback_months * DAYS_PER_MONTH;
    if (!lapsed) {
      if (claim.state === "had_before")
        return `You had this account or card before${claim.started_on ? ` (${longDate(claim.started_on)})` : ""}.`;
      if (claim.state === "forfeited") return "This bonus was missed or denied earlier.";
      return `You already got this bonus${claim.paid_on ? ` on ${longDate(claim.paid_on)}` : ""}.`;
    }
  }
  // Bank and brokerage bonuses are for new customers. Holding any bank or brokerage account there
  // (a card from the same bank doesn't count) rules the offer out: Tidysum can't always see what
  // already lands there (Plaid shows some banks' balances only), and a bonus the owner is already
  // working on is recorded as a claim, which is "in progress", never a new suggestion.
  if (o.kind !== "card") {
    const held = heldAt(f, o, (a) => a.type === "depository" || a.type === "investment");
    if (held)
      return `You already have an account at ${shortProvider(o.provider)}; the bonus is for new customers.`;
  }
  switch (o.new_to) {
    case "card":
      if (o.card_id && f.held_card_ids.includes(o.card_id))
        return `You already have the ${o.name}.`;
      break;
  }
  if (o.states) {
    if (!f.home_state) {
      return `Only offered in ${o.states.length} states; Tidysum doesn't know yours yet.`;
    }
    if (!o.states.includes(f.home_state)) return `Not offered in ${f.home_state}.`;
  }
  if (o.kind === "card" && f.avoid_cards) return "Your money style steers away from credit cards.";
  if (o.kind === "brokerage" && !f.investing_enabled) return "Investing isn't turned on.";
  return null;
}

interface Priced {
  tier: BonusOffer["bonus"][number];
  per_paycheck: Big | null;
  paychecks: number | null;
  /** Days from the start until the requirement is met. */
  days_to_meet: number;
  costs: { label: string; amount: Big }[];
  downsides: string[];
  plan: string;
}

/** The best tier this owner reaches with their own money, priced; or why none fits. */
function price(o: BonusOffer, f: BonusFacts): Priced | string {
  const req = o.requirement;
  const downsides: string[] = [];
  const costs: { label: string; amount: Big }[] = [];
  const reachable = (needs: Big) => [...o.bonus].reverse().find((t) => needs.gte(t.needs));

  if (req.type === "direct_deposit") {
    if (!f.pay) return "It needs a paycheck by direct deposit, and none is seen landing.";
    const paycheck = new Big(f.pay.paycheck);
    // The first paycheck after opening can take a full pay period to come; a window that starts
    // with the first deposit counts that one too.
    const inWindow =
      req.starts === "first_deposit"
        ? Math.floor(req.within_days / f.pay.every_days) + 1
        : Math.max(0, Math.floor(req.within_days / f.pay.every_days) - 1);
    const each = req.each_at_least ? new Big(req.each_at_least) : new Big(0);
    const best = reachable(paycheck.times(inWindow));
    if (!best || inWindow < (req.count ?? 1) || paycheck.lt(each)) {
      const first = o.bonus[0];
      return `It needs ${whole(first?.needs ?? "0")} of direct deposits in ${req.within_days} days; your paychecks (about ${whole(paycheck)} every ${f.pay.every_days} days) don't reach it.`;
    }
    const needs = new Big(best.needs);
    const k = Math.max(
      req.count ?? 1,
      Number(needs.div(paycheck).round(0, Big.roundUp).toFixed(0)),
    );
    const split = roundUp(needs.div(k));
    const per = split.gt(paycheck) ? paycheck : split.lt(each) ? each : split;
    const all = per.gte(paycheck);
    if (o.monthly_fee && new Big(o.monthly_fee).gt(0) && !o.fee_waived_by_requirement) {
      const months = Math.ceil((o.keep_open_days ?? o.paid_by_day) / DAYS_PER_MONTH);
      costs.push({
        label: `${whole(o.monthly_fee)} monthly fee`,
        amount: new Big(o.monthly_fee).times(months),
      });
      downsides.push(
        `It charges ${whole(o.monthly_fee)} a month${o.fee_waiver ? ` unless ${lowerFirst(o.fee_waiver)}` : ""}; counted here for ${months} months, in case the split paycheck doesn't waive it.`,
      );
    } else if (o.monthly_fee && new Big(o.monthly_fee).gt(0)) {
      downsides.push(
        `It charges ${whole(o.monthly_fee)} a month unless ${lowerFirst(o.fee_waiver ?? "you meet its conditions")}: your deposits waive it while they go there, so close it or keep a deposit going once the bonus is paid.`,
      );
    } else if (!o.monthly_fee && o.fee_waiver) {
      downsides.push(
        `Its page doesn't state the monthly fee; it's waived with ${lowerFirst(o.fee_waiver)}.`,
      );
    }
    downsides.push(
      all
        ? `Your whole paycheck has to go there for ${k} paycheck${k === 1 ? "" : "s"} (two payroll changes), and your main bank may stop counting you as a direct deposit customer meanwhile.`
        : `${whole(per)} of ${k === 1 ? "one paycheck" : `${k} paychecks`} goes there instead of your main bank (two payroll changes: split, then undo).`,
      "Money sitting in a new checking account earns next to nothing until it's moved back.",
    );
    return {
      tier: best,
      per_paycheck: per,
      paychecks: k,
      days_to_meet: (k + 1) * f.pay.every_days,
      costs,
      downsides,
      plan: all
        ? `Send your whole paycheck there ${k === 1 ? "once" : `for ${k} paychecks`}.`
        : `Send ${whole(per)} of ${k === 1 ? "one paycheck" : `each of ${k} paychecks`} there.`,
    };
  }

  if (req.type === "deposit") {
    const spare = new Big(f.spare_cash ?? 0);
    const best = reachable(spare);
    if (!best) {
      return `It needs ${whole(o.bonus[0]?.needs ?? "0")} of new money; ${f.spare_cash ? `you have about ${whole(spare)} above your cash buffer` : "Tidysum doesn't see cash above your buffer"}.`;
    }
    downsides.push(
      `${whole(best.needs)} of your spare cash goes there instead of where new money goes now; it can be invested the same way there.`,
      "One more account to keep track of, with its own sign-in and tax forms.",
    );
    if (o.hold_days)
      downsides.push(`The money has to stay ${o.hold_days} days or the bonus can be taken back.`);
    return {
      tier: best,
      per_paycheck: null,
      paychecks: null,
      days_to_meet: Math.min(req.within_days, 14),
      costs,
      downsides,
      plan: `Move ${whole(best.needs)} of spare cash there within ${req.within_days} days.`,
    };
  }

  // card_spend
  if (!f.card_spend) return "Tidysum doesn't see enough card spending to judge it.";
  const yearly = new Big(f.card_spend.yearly);
  const inWindow = yearly.times(req.within_days).div(365);
  const best = reachable(inWindow);
  if (!best) {
    return `It needs ${whole(o.bonus[0]?.needs ?? "0")} of purchases in ${Math.round(req.within_days / DAYS_PER_MONTH)} months; you put about ${whole(inWindow)} on cards in that time.`;
  }
  const card = o.card_id ? f.cards.get(o.card_id) : undefined;
  const base = new Big(card?.base_rate ?? 1);
  const current = new Big(f.card_spend.reward_rate);
  const needs = new Big(best.needs);
  const lost = needs.times(current.minus(base)).div(100);
  if (lost.gt(0)) {
    costs.push({ label: "rewards your cards would have paid", amount: lost });
    downsides.push(
      `The ${whole(needs)} spent on it earns about ${base.toFixed()}% instead of the ${current.round(1).toFixed()}% your cards pay now: about ${whole(lost)} less.`,
    );
  }
  if (o.annual_fee && new Big(o.annual_fee).gt(0)) {
    if (!o.first_year_free)
      costs.push({ label: "first year's annual fee", amount: new Big(o.annual_fee) });
    downsides.push(
      `${whole(o.annual_fee)} annual fee${o.first_year_free ? " from the second year" : ""}: keep it only if its rewards beat the fee, otherwise downgrade it to a no-fee card before the fee posts again.`,
    );
  }
  const months = needs.div(yearly.div(12));
  downsides.push(
    `It takes about ${months.round(1).toFixed()} month${months.gt(1) ? "s" : ""} of your usual card spending to reach ${whole(needs)}; don't buy anything extra for it.`,
  );
  return {
    tier: best,
    per_paycheck: null,
    paychecks: null,
    days_to_meet: Math.min(
      req.within_days,
      Math.ceil(Number(months.times(DAYS_PER_MONTH).toFixed(0))),
    ),
    costs,
    downsides,
    plan: `Put ${whole(needs)} of your usual purchases on it within ${Math.round(req.within_days / DAYS_PER_MONTH)} months.`,
  };
}

function lowerFirst(s: string) {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Downsides every offer of its kind has, from its terms. */
function standardDownsides(
  o: BonusOffer,
  f: BonusFacts,
  tax: Big,
  gross: Big,
  going = false,
): string[] {
  const out: string[] = [];
  // A bonus under way is past opening: the inquiry and the "had it before" rule are behind it.
  if (going) {
    // nothing about opening
  } else if (o.inquiry === "hard_credit") {
    out.push(
      "Applying is a hard credit inquiry: your score may dip a few points for about a year, and the new card lowers the average age of your accounts.",
    );
  } else if (o.inquiry === "chexsystems") {
    out.push(
      "Opening it runs a ChexSystems report (it doesn't touch your credit score), and several new bank accounts in a few months can get later applications denied.",
    );
  }
  if (o.taxed && tax.gt(0)) {
    out.push(
      `It's taxable income${o.tax_form ? ` (Form ${o.tax_form})` : ""}: about ${whole(tax)} of the ${whole(gross)} goes to tax at ${f.tax_rate.assumed ? "an assumed" : "your"} ${new Big(f.tax_rate.rate).times(100).round(0).toFixed()}% rate.`,
    );
  }
  if (o.keep_open_days) {
    out.push(`Keep it open at least ${o.keep_open_days} days, or the bonus can be taken back.`);
  } else if (o.kind !== "card") {
    out.push("Keep it open until the bonus is paid; closing early loses it.");
  }
  if (o.early_close) {
    out.push(
      `Closing it within ${o.early_close.within_days} days costs ${whole(o.early_close.fee)}.`,
    );
  }
  if (o.lookback_months && !going) {
    out.push(
      `Not for you if you had ${o.kind === "card" ? "this card or its bonus" : "this kind of account there, or its bonus,"} in the last ${o.lookback_months} months (Tidysum can't see closed accounts).`,
    );
  }
  if (o.kind === "card") {
    out.push("Pay it in full every month: a month of interest would wipe out the bonus.");
  }
  out.push(
    `${o.provider} can change or end the offer, or deny the bonus; it's paid by day ${o.paid_by_day} at the latest, and Tidysum checks it lands.`,
  );
  return out;
}

/**
 * Every offer in the owner's country: in progress, next to do, later, or not for them, with what
 * each is worth after tax and every cost, and every downside.
 */
export function planBonuses(catalog: BonusCatalog, f: BonusFacts): BonusPlan {
  const rate = new Big(f.tax_rate.rate);
  const claims = new Map(f.claims.map((c) => [c.offer_id, c]));
  const items: BonusPlanItem[] = [];

  for (const o of catalog.offers) {
    if (o.country !== f.country) continue;
    const claim = claims.get(o.id);
    const ended = !!o.open_by && o.open_by < f.today;
    const going = !!claim && (claim.state === "started" || claim.state === "met");
    if (ended && !going) continue;
    const blank = {
      offer_id: o.id,
      kind: o.kind,
      provider: o.provider,
      name: o.name,
      tier: null,
      gross: "0.00",
      tax: "0.00",
      costs: [],
      net: "0.00",
      plan: null,
      per_paycheck: null,
      paychecks: null,
      needs: null,
      start_on: null,
      pay_dates: null,
      open_for_pay: null,
      meet_by: null,
      paid_by: null,
      keep_until: null,
      open_by: o.open_by ?? null,
      downsides: [] as string[],
      community: o.community,
      requirement: o.requirement.text,
      eligibility: o.eligibility,
      how: o.how,
      promo_code: o.promo_code ?? null,
      card_id: o.card_id ?? null,
      source_url: o.source_url,
      verified_on: o.verified_on,
      claim: null,
    } satisfies Omit<BonusPlanItem, "status" | "why">;

    const no = going ? null : ineligible(o, f, claim);
    if (no) {
      items.push({ ...blank, status: "not_for_you", why: no, downsides: o.downsides });
      continue;
    }
    const priced = price(o, f);
    if (typeof priced === "string" && !going) {
      items.push({ ...blank, status: "not_for_you", why: priced, downsides: o.downsides });
      continue;
    }
    const p = typeof priced === "string" ? null : priced;
    // A bonus under way is worth its top tier the owner can still reach, or the top one.
    const tier = p?.tier ?? o.bonus[o.bonus.length - 1];
    if (!tier) continue;
    const gross = new Big(tier.amount);
    const tax = o.taxed ? gross.times(rate) : new Big(0);
    const costs = p?.costs ?? [];
    const net = gross.minus(tax).minus(costs.reduce((s, c) => s.plus(c.amount), new Big(0)));
    const progress = f.progress?.get(o.id);
    const item: BonusPlanItem = {
      ...blank,
      status: going ? "in_progress" : "next",
      why: null,
      tier: {
        needs: tier.needs,
        amount: tier.amount,
        ...(tier.points ? { points: tier.points } : {}),
      },
      gross: money(gross),
      tax: money(tax),
      costs: costs.map((c) => ({ label: c.label, amount: money(c.amount) })),
      net: money(net),
      // A bonus under way follows the owner's own plan (often a paycheck already going there),
      // so Tidysum's split plan and its costs aren't repeated as things to do.
      plan: going ? null : (p?.plan ?? null),
      per_paycheck: p?.per_paycheck ? money(p.per_paycheck) : null,
      paychecks: p?.paychecks ?? null,
      needs: o.requirement.type === "direct_deposit" ? null : tier.needs,
      downsides: [
        ...(going ? [] : (p?.downsides ?? [])),
        ...standardDownsides(o, f, tax, gross, going),
        ...o.downsides,
      ],
      claim: claim
        ? {
            ...claim,
            ...(progress
              ? {
                  deposited: progress.deposited,
                  deposits: progress.deposits,
                  paid_seen: progress.paid,
                }
              : {}),
          }
        : null,
    };
    if (net.lte(0) && !going) {
      items.push({ ...item, status: "not_for_you", why: "It costs more than it pays you." });
      continue;
    }
    if (going && claim) {
      item.start_on = claim.started_on;
      item.meet_by =
        claim.deadline_on ??
        (claim.started_on ? addDays(claim.started_on, o.requirement.within_days) : null);
      item.paid_by = claim.started_on ? addDays(claim.started_on, o.paid_by_day) : null;
      item.keep_until =
        claim.keep_until ??
        (claim.started_on && o.keep_open_days ? addDays(claim.started_on, o.keep_open_days) : null);
    }
    (item as BonusPlanItem & { _days?: number })._days =
      p?.days_to_meet ?? o.requirement.within_days;
    items.push(item);
  }

  const offerById = new Map(catalog.offers.map((o) => [o.id, o]));
  schedule(items, f, offerById);
  // Name the paychecks a split goes on: the first ones far enough past the start for the account
  // to be open and the payroll change to take, one bonus per paycheck, so two bonuses never share
  // one split. Only when the next free paycheck comes too late for the offer do two share one
  // (their splits already fit in one paycheck). The account opens by a week before the first of
  // them, so the offer's window runs from that day and its last paycheck must land inside it.
  const booked = new Set<string>();
  const banks = items
    .filter((i) => i.kind === "bank" && i.status !== "in_progress" && i.start_on && i.paychecks)
    .sort(
      (a, b) =>
        String(a.start_on).localeCompare(String(b.start_on)) ||
        (a.open_by ?? "9999").localeCompare(b.open_by ?? "9999") ||
        new Big(b.net).cmp(a.net),
    );
  for (const i of banks) {
    const o = offerById.get(i.offer_id);
    if (!i.start_on || !i.paychecks || !o) continue;
    const start = i.start_on;
    const from = addDays(start, PAYROLL_SETUP_DAYS);
    const after = (f.pay?.paydays ?? []).filter((d) => d >= from);
    const free = after.filter((d) => !booked.has(d)).slice(0, i.paychecks);
    const opens = (ds: string[]) => addDays(ds[0] ?? start, -PAYROLL_SETUP_DAYS);
    const inTime = (ds: string[]) =>
      ds.length === i.paychecks &&
      (!i.open_by || opens(ds) <= i.open_by) &&
      (ds[ds.length - 1] ?? "") <= addDays(opens(ds), o.requirement.within_days);
    const dates = inTime(free) ? free : after.slice(0, i.paychecks);
    if (!inTime(dates)) continue;
    for (const d of dates) booked.add(d);
    i.pay_dates = dates;
    i.open_for_pay = opens(dates);
    // The requirement is met on the last named paycheck; payout and keep-open count from opening.
    i.meet_by = dates[dates.length - 1] ?? i.meet_by;
    const d = datesFrom(o, i.open_for_pay);
    i.paid_by = d.paid_by;
    i.keep_until = d.keep_until;
    const days = dates.map(monthDay);
    const which =
      days.length === 1 ? days[0] : `${days.slice(0, -1).join(", ")} and ${days[days.length - 1]}`;
    if (i.plan)
      i.plan = i.plan.replace(
        /\.$/,
        ` (your ${which} ${days.length === 1 ? "paycheck" : "paychecks"}).`,
      );
  }
  for (const i of items) delete (i as BonusPlanItem & { _days?: number })._days;

  sortPlan(items);
  return {
    as_of: f.today,
    items,
    total_net: totalNet(items),
    tax_rate: f.tax_rate,
    assumptions: [
      ...ASSUMPTIONS,
      ...(f.tax_rate.assumed
        ? [
            `No tax rate is recorded, so ${new Big(f.tax_rate.rate).times(100).toFixed(0)}% is assumed.`,
          ]
        : []),
      ...(f.pay?.basis === "workplace"
        ? ["Your paycheck is estimated from your recorded salary, since none is seen landing."]
        : []),
    ],
  };
}

const ORDER: Record<PlanStatus, number> = { in_progress: 0, next: 1, later: 2, not_for_you: 3 };

function sortPlan(items: BonusPlanItem[]) {
  items.sort(
    (a, b) =>
      ORDER[a.status] - ORDER[b.status] ||
      (a.status === "later" ? (a.start_on ?? "~").localeCompare(b.start_on ?? "~") : 0) ||
      new Big(b.net).cmp(a.net) ||
      a.offer_id.localeCompare(b.offer_id),
  );
}

/** What the bonuses under way and the ones to do now come to. */
function totalNet(items: BonusPlanItem[]): string {
  return money(
    items
      .filter((i) => i.status === "in_progress" || i.status === "next")
      .reduce((s, i) => s.plus(i.net), new Big(0)),
  );
}

/**
 * The plan as the planner (decision 0030) leaves it: a bonus it holds back beside the rest of the
 * owner's actions waits as `later`, with the planner's own reason (the owner, 2026-12-16: the
 * Bonuses page said a card bonus was worth doing now while the planner held it behind a card
 * application already approved). The bonus schedule alone only sees other bonuses.
 */
export function withHeldBonuses(
  plan: BonusPlan,
  held: { key: string; reason: string }[],
): BonusPlan {
  const why = new Map(
    held.flatMap((h) =>
      h.key.startsWith(BONUS_KEY) ? [[h.key.slice(BONUS_KEY.length), h.reason] as const] : [],
    ),
  );
  if (!why.size) return plan;
  // Its dates were the schedule's for doing it now: it has none until the planner lets it go.
  const items = plan.items.map((i) =>
    i.status === "next" && why.has(i.offer_id)
      ? {
          ...i,
          status: "later" as const,
          why: why.get(i.offer_id) ?? null,
          plan: i.plan?.replace(/ \(your [^)]* paychecks?\)\.$/, ".") ?? null,
          start_on: null,
          pay_dates: null,
          open_for_pay: null,
          meet_by: null,
          paid_by: null,
          keep_until: null,
        }
      : i,
  );
  sortPlan(items);
  return { ...plan, items, total_net: totalNet(items) };
}

/** A bonus's finding key is this plus its offer id. */
export const BONUS_KEY = "welcome_bonus:";

/**
 * When each offer can start. Bank bonuses ride on paychecks: none starts while a bonus under way
 * still needs them, at most MAX_BANK_AT_ONCE run together, and their splits must fit one
 * paycheck. Cards go one at a time (each is a credit check, and the spending can't be in two
 * places). Brokerage bonuses one at a time too.
 */
function schedule(items: BonusPlanItem[], f: BonusFacts, offers: Map<string, BonusOffer>) {
  type Slot = { start: string; end: string; per: Big };
  const days = (i: BonusPlanItem) => (i as BonusPlanItem & { _days?: number })._days ?? 90;
  const paycheck = new Big(f.pay?.paycheck ?? 0);
  for (const kind of ["bank", "card", "brokerage"] as const) {
    const going = items.filter((i) => i.kind === kind && i.status === "in_progress");
    // A bonus under way blocks new ones of its kind until its requirement is met.
    const blockedUntil = going
      .map((i) => (i.claim?.state === "met" ? f.today : (i.meet_by ?? f.today)))
      .reduce((a, b) => (b > a ? b : a), f.today);
    const slots: Slot[] = [];
    const todo = items
      .filter((i) => i.kind === kind && i.status === "next")
      // The one ending soonest goes first, so a short offer isn't crowded out; then the biggest.
      .sort(
        (a, b) =>
          (a.open_by ?? "9999").localeCompare(b.open_by ?? "9999") ||
          new Big(b.net).cmp(a.net) ||
          a.offer_id.localeCompare(b.offer_id),
      );
    const first = blockedUntil > f.today ? addDays(blockedUntil, 1) : f.today;
    const parallel = kind === "bank" ? MAX_BANK_AT_ONCE : 1;
    for (const i of todo) {
      const per = new Big(i.per_paycheck ?? 0);
      const candidates = [first, ...slots.map((s) => addDays(s.end, 1))]
        .filter((d) => d >= first)
        .sort();
      const start = candidates.find((d) => {
        const overlapping = slots.filter((s) => s.start <= d && s.end >= d);
        if (overlapping.length >= parallel) return false;
        if (kind !== "bank") return true;
        const used = overlapping.reduce((s, o) => s.plus(o.per), new Big(0));
        return used.plus(per).lte(paycheck);
      });
      if (!start || (i.open_by && start > i.open_by)) {
        i.status = "not_for_you";
        i.why = `It ends ${i.open_by ? longDate(i.open_by) : "soon"}, before there's room for it${blockedUntil > f.today ? ` (a bonus under way needs your paychecks until ${longDate(blockedUntil)})` : ""}.`;
        continue;
      }
      const end = addDays(start, days(i));
      slots.push({ start, end, per });
      i.start_on = start;
      i.meet_by = end;
      const o = offers.get(i.offer_id);
      if (o) {
        const d = datesFrom(o, start);
        i.paid_by = d.paid_by;
        i.keep_until = d.keep_until;
      }
      const waitsFor =
        blockedUntil > f.today && start === first
          ? "the bonus under way has the paychecks it needs"
          : "the one before it is done";
      if (daysBetween(f.today, start) > NEXT_WITHIN_DAYS) {
        i.status = "later";
        i.why = `Starts around ${longDate(start)}, once ${waitsFor}.`;
      } else if (start > f.today) {
        i.why = `Starts ${longDate(start)}, once ${waitsFor}.`;
      }
    }
  }
}

/** Paid-by and keep-until days for an offer started on a day. */
export function datesFrom(o: BonusOffer, start: string) {
  return {
    meet_by: addDays(start, o.requirement.within_days),
    paid_by: addDays(start, o.paid_by_day),
    keep_until: o.keep_open_days ? addDays(start, o.keep_open_days) : addDays(start, o.paid_by_day),
  };
}

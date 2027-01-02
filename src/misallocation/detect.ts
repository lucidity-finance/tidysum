import { createHash } from "node:crypto";
import Big from "big.js";
import type { BonusCatalog } from "../bonuses/catalog.js";
import { readBonusFacts } from "../bonuses/facts.js";
import {
  type BonusPlan,
  type BonusPlanItem,
  categoryOf,
  planBonuses,
  withHeldBonuses,
} from "../bonuses/find.js";
import { loggable } from "../db/loggable.js";
import { readFundFees, readTreasuryBenchmark } from "../facts/read.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { Trimmed } from "../plan/arbitrate.js";
import { cashPlan, type PlanSource, rothTakes } from "../plan/cashPlan.js";
import { cashRooms, readKeeps } from "../plan/household.js";
import { type Held, planFindings } from "../plan/plan.js";
import { cashAccounts, spendable } from "../policy/cash.js";
import { cashPosition, evaluatePolicy, type KeyedFinding } from "../policy/engine.js";
import { canonical } from "../policy/policy.js";
import { readSnapshot, type SnapshotAccount } from "../policy/snapshot.js";
import { loadActivePolicy, readPreferences } from "../policy/store.js";
import { picksOwn } from "../portfolio/allocation.js";
import { brokerageFindings, cashFund, type Fee, pricedAccounts } from "../portfolio/brokerage.js";
import type { SecurityCatalog } from "../portfolio/securityCatalog.js";
import { spareCash, withSpareCash } from "../portfolio/spareCash.js";
import { type CardCatalog, cashPercent, withoutCryptoRewards } from "../products/cardCatalog.js";
import {
  compareCards,
  type HeldCardRow,
  identifyCards,
  membershipsIn,
  readCardFees,
  readHeldCards,
  readPaidMemberships,
  readSpending,
  totalInterest,
} from "../products/cards.js";
import type { Catalog } from "../products/catalog.js";
import {
  type Comparison,
  compareProducts,
  productLabel,
  readAndCompare,
  readCashAccounts,
} from "../products/compare.js";
import { DISCLOSURE } from "../products/disclosure.js";
import { watchList } from "../products/watching.js";
import { features, formatPrice } from "../region.js";
import { type RothIraInputs, readIraYears, rothIraFindings } from "../retirement/ira.js";
import { readWorkplacePlans, workplaceFindings } from "../retirement/workplace.js";
import { spendingFindings } from "../spending/findings.js";
import { cleanPayee, merchantKey, readSpendingReport } from "../spending/spending.js";
import { readAgentRegion } from "../users.js";
import {
  CARD_KEY,
  type Covered,
  coveredCards,
  type PlannedCard,
  planCards,
  readCardsUnderWay,
  readDismissedCards,
} from "./cardPlan.js";

// Decision 0003: find money in the wrong place and price it per year. Each detector turns one
// comparison into misallocations of one shape, so everything a user could fix ranks on one list
// by what it costs them. Detectors only read; the ledger (ledger.ts) records what they find.

export const CATEGORIES = ["cash", "card", "debt", "securities", "spending"] as const;
export type Category = (typeof CATEGORIES)[number];

export const DETECTORS = [
  "deposit_rate",
  "card_wallet",
  "card_usage",
  "foreign_fees",
  "card_statement",
  "extra_payment",
  "retirement_rate",
  "fund_fee",
  "brokerage_window",
  "roth_ira",
  "holding_fee",
  "brokerage_cash",
  "allocation_drift",
  "spare_cash",
  "price_increase",
  "duplicate_recurring",
  "recurring_cancel",
  "recurring_cheaper",
  "welcome_bonus",
] as const;
export type Detector = (typeof DETECTORS)[number];

/**
 * Bumped when card_usage's rules change, so a finding priced under old rules that no longer shows
 * is withdrawn rather than counted as acted on. 2: utilities, stopped payees and card networks.
 * 3: purchases on a rewards debit card (PayPal Debit) count as card spending, not bank spending.
 */
export const CARD_USAGE_METHOD = 3;

/** Below this a finding is noise, not something worth a user's time. */
const MIN_ANNUAL_COST = new Big(1);

/** A connection that hasn't synced in this many days may be missing what would have been found. */
const STALE_AFTER_DAYS = 7;

export interface Misallocation {
  /** Stable across runs, so the ledger can follow one finding over time. */
  key: string;
  category: Category;
  detector: Detector;
  summary: string;
  /** What fixing it would gain per year, from observed data and published terms. */
  annual_cost: string;
  /** The user's home currency (src/region.ts): what annual_cost is in. */
  currency: string;
  account_ids: string[];
  /** The catalog product or card that fixes it, when there is one. */
  product_id: string | null;
  /** What the user would do about it. */
  action: string;
  /** The numbers the cost came from, and the catalog version, so it can be checked later. */
  inputs: Record<string, unknown>;
}

export interface Detection {
  as_of: string;
  /** Detectors that ran. The ledger only closes findings whose detector ran. */
  ran: Detector[];
  /**
   * Detectors the policy turned off (a style that avoids credit cards): their open findings are
   * withdrawn, not counted as fixed.
   */
  suppressed?: Detector[];
  /**
   * Findings the owner's preferences rule out (a crypto-reward card with crypto left out): open
   * ones are withdrawn, not counted as fixed, even if the owner holds that card.
   */
  suppressed_keys?: string[];
  items: Misallocation[];
  /** What later runs need to tell "acted on" from "went away": what the user now holds. */
  holdings: {
    /** Catalog card ids the user's linked cards were identified as. */
    card_ids: string[];
    /** Lowercased institution names of linked cash accounts. */
    cash_institutions: string[];
    /** Each recorded workplace plan's contribution percent of pay, by account id. */
    workplace_percents?: Record<string, string>;
    /** What's recorded as put into IRAs, all kinds together, by tax year. */
    ira_recorded?: Record<string, string>;
    /**
     * Findings a detector couldn't decide this run because a fact it needs is missing (a fund's
     * published mix, say): they stay as they are rather than closing as acted on.
     */
    undecided_keys?: string[];
    /** The plan funds each workplace plan account holds, by their lineup names. */
    workplace_funds?: Record<string, string[]>;
    /** The tickers in each workplace plan's linked brokerage window, by plan account id. */
    workplace_window_tickers?: Record<string, string[]>;
    /** The tickers in each other investment account (brokerages, IRAs), by account id. */
    brokerage_tickers?: Record<string, string[]>;
    /** Uninvested cash in each of those accounts, by account id. */
    brokerage_cash?: Record<string, string>;
    /** Bank cash above the owner's buffer (spare_cash), when it could be worked out. */
    spare_cash?: string;
    /**
     * Each repeating charge still charging, by its payee key: its latest charge and how many
     * accounts pay it (decision 0018).
     */
    recurring?: Record<string, { amount: string; accounts: number }>;
    /** Each recorded welcome bonus's state, by offer id (decision 0029). */
    bonus_claims?: Record<string, string>;
    /** Welcome bonuses paid, by offer id: the amount paid before tax. */
    bonus_paid?: Record<string, string>;
  };
  /** Welcome bonuses: which fit, what each is worth after tax, and when each can start. */
  bonus_plan?: BonusPlan;
  /**
   * Findings the planner held back (decision 0030): they reach for cash, a paycheck or a credit
   * check that something worth more, or already under way, has; or open an account the owner
   * already has. Open ones are withdrawn with the reason, and come back once they fit.
   */
  held?: Held[];
  /** Cards a card coming first leaves with nothing to add (coveredCards): gone like held ones. */
  covered?: Covered[];
  /** Things already under way that reach for the same thing (the screen check reports them). */
  clashes?: Held[];
  /**
   * Accounts whose data may be out of date: the connection needs repair or hasn't synced
   * recently, or the account was imported from a file. A finding that went away on these may
   * only have gone quiet, so the ledger doesn't count it as acted on.
   */
  stale_account_ids: string[];
  /**
   * Of those, the ones whose purchases the card findings count (cards and bank accounts): only a
   * gap there can hide one. Left out: all of them.
   */
  stale_spending_ids?: string[];
  warnings: string[];
}

export interface Catalogs {
  deposits?: Catalog | undefined;
  cards?: CardCatalog | undefined;
  /** Asset classes of funds, for pricing workplace plan funds by what they hold. */
  securities?: SecurityCatalog | undefined;
  /** Welcome bonuses (decision 0029). */
  bonuses?: BonusCatalog | undefined;
}

/** Loads whichever catalogs are configured. */
export async function loadCatalogs(p: {
  loadCatalog: () => Promise<Catalog>;
  loadCardCatalog?: (() => Promise<CardCatalog>) | undefined;
  loadSecurityCatalog?: (() => Promise<SecurityCatalog>) | undefined;
  loadBonusCatalog?: (() => Promise<BonusCatalog>) | undefined;
}): Promise<Catalogs> {
  return {
    deposits: await p.loadCatalog(),
    cards: await p.loadCardCatalog?.(),
    securities: await p.loadSecurityCatalog?.(),
    bonuses: await p.loadBonusCatalog?.(),
  };
}

/** sha256 of a catalog's canonical JSON, so a finding names the exact terms it was priced on. */
export function catalogVersion(catalog: unknown): string {
  return createHash("sha256").update(canonical(catalog)).digest("hex");
}

const money = (b: Big) => b.toFixed(2);

export async function detectMisallocations(
  db: AgentDb,
  catalogs: Catalogs,
  today: string,
): Promise<Detection> {
  const items: Misallocation[] = [];
  const ran: Detector[] = [];
  const suppressed: Detector[] = [];
  const suppressedKeys: string[] = [];
  const warnings: string[] = [];
  const holdings: Detection["holdings"] = { card_ids: [], cash_institutions: [] };
  const stale = await staleAccounts(db, today, warnings);
  let bonusPlan: BonusPlan | undefined;
  const region = await readAgentRegion(db);

  let deposits: Comparison | null = null;
  if (catalogs.deposits) {
    const facts = await readCashAccounts(db, today);
    holdings.cash_institutions = [
      ...new Set(
        facts.flatMap((f) => (f.institution_name ? [f.institution_name.toLowerCase()] : [])),
      ),
    ];
    deposits = compareProducts(catalogs.deposits, facts, today);
    ran.push("deposit_rate");
  }
  // deposit_rate's findings wait for spare_cash: cash leaving for the brokerage isn't moved to a
  // bank as well (withSpareCash).
  let spare: Misallocation | undefined;

  items.push(...(await policyFindings(db, today, ran, warnings, region.currency)));
  // Cash above the buffer a Roth IRA contribution takes first, which spare_cash then leaves out.
  const claims: RothClaims = {
    roth_ira: new Big(0),
    roth_from: new Map(),
    backdoor: null,
  };
  // 401(k), IRA and backdoor Roth rules are US tax law; elsewhere they would be wrong advice.
  if (features(region).usRetirement) {
    items.push(
      ...(await retirementFindings(
        db,
        catalogs.securities,
        today,
        ran,
        warnings,
        holdings,
        deposits,
        claims,
      )),
    );
  }

  if (catalogs.securities) {
    const invest = await investmentFindings(
      db,
      catalogs.securities,
      today,
      ran,
      warnings,
      holdings,
      suppressed,
    );
    items.push(...withoutBackdoorCash(invest, items, claims.backdoor));
    if (deposits) {
      [spare] = await spareCashFindings(
        db,
        catalogs.securities,
        deposits,
        today,
        ran,
        warnings,
        holdings,
        claims,
      );
      if (spare) items.push(spare);
    }
  }
  if (deposits && catalogs.deposits) {
    // The same cash the Cash page leaves for this (detect.ts cashComparison): the Roth IRA's
    // share goes first even when the spare cash move was turned down.
    const after = withSpareCash(
      deposits,
      (await spareDismissed(db)) ? null : spareFrom(spare),
      claims.roth_from,
    );
    items.push(...depositFindings(after, catalogs.deposits, region.currency));
  }

  const fees = await readCardFees(db, today);
  items.push(...foreignFeeFindings(fees, region.currency));
  ran.push("foreign_fees");

  // New cards, each on top of the ones the owner has first; asked again when the planner puts one
  // off (planCards).
  let cardPlan: ((putOff: ReadonlySet<string>) => PlannedCard[]) | null = null;
  let cardsAlone: ReturnType<typeof compareCards> | null = null;
  let toCardFinding = (c: PlannedCard): Misallocation => {
    throw new Error(`no catalog for ${c.card_id}`);
  };
  let cardSpend: { yearly: string; reward_rate: string } | null = null;
  let cardRates = new Map<string, { name: string; base_rate: string }>();
  const avoidCards = await avoidsCreditCards(db);
  if (catalogs.cards) {
    const heldRows = await readHeldCards(db);
    // With crypto left out, a card paying rewards in crypto earns nothing here, as everywhere.
    const noCrypto = (await readPreferences(db)).no_crypto === true;
    const cardCatalog = noCrypto ? withoutCryptoRewards(catalogs.cards) : catalogs.cards;
    if (noCrypto) {
      suppressedKeys.push(
        ...cardCatalog.cards.filter((c) => c.crypto_rewards).map((c) => `card_wallet:${c.id}`),
      );
    }
    holdings.card_ids = identifyCards(cardCatalog, heldRows).held.flatMap((h) =>
      h.card_id ? [h.card_id] : [],
    );
    const spending = await readSpending(db, today);
    const memberships = [
      ...new Set([...membershipsIn(items), ...(await readPaidMemberships(db, today))]),
    ];
    const compare = (among: CardCatalog, rows: HeldCardRow[], keep?: ReadonlySet<string>) =>
      compareCards(among, spending, rows, today, {}, totalInterest(fees), memberships, keep);
    const report = compare(cardCatalog, heldRows);
    // A style that steers away from credit cards ("Debt-free first") gets no suggestion to open
    // a card or to move bills onto one.
    if (!avoidCards) {
      items.push(...cardUsageFindings(report, cardCatalog, region.currency));
      // A card left out by the owner's rules isn't kept for having been approved.
      const underWay = (await readCardsUnderWay(db, today)).filter(
        (c) => !suppressedKeys.includes(`${CARD_KEY}${c.card_id}`),
      );
      const dismissed = await readDismissedCards(db);
      cardPlan = (putOff) =>
        planCards(cardCatalog, heldRows, holdings.card_ids, underWay, dismissed, putOff, compare);
      cardsAlone = report;
      toCardFinding = (c) => cardFinding(c, cardCatalog, region.currency);
      ran.push("card_wallet", "card_usage");
    } else suppressed.push("card_wallet", "card_usage");
    warnings.push(...report.warnings);
    const yearly = new Big(report.spending.on_cards).plus(report.spending.from_bank_card_payable);
    if (yearly.gt(0)) {
      cardSpend = {
        yearly: money(yearly),
        reward_rate: new Big(report.rewards.with_bank_spending_on_cards)
          .div(yearly)
          .times(100)
          .toFixed(2),
      };
    }
    cardRates = new Map(
      cardCatalog.cards.map((c) => [
        c.id,
        { name: c.name, base_rate: cashPercent(c, c.base_rate).toFixed() },
      ]),
    );
  }

  // Repeating charges (decision 0018): price rises, a service paid twice, and what the owner's
  // agent said is worth cancelling or getting cheaper.
  const spending = await readSpendingReport(db, today, region.currency);
  items.push(...spendingFindings(spending));
  ran.push("price_increase", "duplicate_recurring", "recurring_cancel", "recurring_cheaper");
  holdings.recurring = Object.fromEntries(
    spending.recurring.map((r) => [r.key, { amount: r.amount, accounts: r.accounts.length }]),
  );

  // Welcome bonuses (decision 0029), from the same picture of paychecks, cards and spare cash.
  if (catalogs.bonuses) {
    const facts = await readBonusFacts(db, today, catalogs.bonuses);
    const plan = planBonuses(catalogs.bonuses, {
      ...facts,
      today,
      avoid_cards: avoidCards,
      held_card_ids: holdings.card_ids,
      card_spend: cardSpend,
      spare_cash: holdings.spare_cash ?? null,
      cards: cardRates,
    });
    holdings.bonus_claims = Object.fromEntries(facts.claims.map((c) => [c.offer_id, c.state]));
    holdings.bonus_paid = Object.fromEntries(
      facts.claims.flatMap((c) =>
        c.state === "paid" || c.state === "closed" ? [[c.offer_id, c.paid_amount ?? "0"]] : [],
      ),
    );
    // A bonus under way is a finding only when it came from an action the owner approved (it
    // stays open until the payout, for its realized value). One the owner earns on their own,
    // like a paycheck already going to that bank, is followed through its claim, never queued.
    const { rows: approved } = await db.query<{ offer_id: string }>(
      `select distinct substr(finding_key, length('welcome_bonus:') + 1) as offer_id
       from proposal
       where finding_key like 'welcome_bonus:%' and state in ('approved', 'done', 'confirmed')`,
    );
    const viaAction = new Set(approved.map((r) => r.offer_id));
    items.push(
      ...bonusFindings(
        {
          ...plan,
          items: plan.items.filter((i) => i.status !== "in_progress" || viaAction.has(i.offer_id)),
        },
        catalogs.bonuses,
        region.currency,
        holdings,
      ),
    );
    ran.push("welcome_bonus");
    bonusPlan = plan;
  }

  const ranked = (all: Misallocation[]) =>
    all.sort((a, b) => new Big(b.annual_cost).cmp(a.annual_cost) || a.key.localeCompare(b.key));
  const worthIt = items.filter((m) => new Big(m.annual_cost).gte(MIN_ANNUAL_COST));
  const putOff = new Set<string>();
  let cards = cardPlan?.(putOff) ?? [];
  // Decision 0030: everything found is weighed together, against the household and what is
  // already under way, before any of it reaches the owner.
  let planned = ranked([...worthIt, ...cards.map(toCardFinding)]);
  let held: Held[] = [];
  let clashes: Held[] = [];
  try {
    for (;;) {
      const plan = await planFindings(db, today, planned, catalogs, holdings.card_ids);
      // A card the planner puts off can't come before one it lets through: the others are valued
      // again without it, as they'd be had.
      const off = new Set(plan.held.map((h) => h.key));
      const late = cards.filter(
        (c) =>
          !c.under_way &&
          !putOff.has(c.card_id) &&
          off.has(`${CARD_KEY}${c.card_id}`) &&
          cards.some((o) => o.after.includes(c.name) && !off.has(`${CARD_KEY}${o.card_id}`)),
      );
      if (cardPlan && late.length) {
        for (const c of late) putOff.add(c.card_id);
        cards = cardPlan(putOff);
        planned = ranked([...worthIt, ...cards.map(toCardFinding)]);
        continue;
      }
      const trimmed = withoutParts(plan.items, plan.trimmed, region.currency);
      planned = trimmed.items;
      held = [...plan.held, ...trimmed.held];
      clashes = plan.clashes;
      break;
    }
  } catch (err) {
    warnings.push(
      `The planner couldn't weigh the findings together: ${loggable(err).split("\n")[0]}`,
    );
  }
  const covered = cardsAlone ? coveredCards(cardsAlone, cards) : [];
  // The Bonuses page says what the planner says: a bonus it holds back waits there too.
  if (bonusPlan) bonusPlan = withHeldBonuses(bonusPlan, held);
  return {
    as_of: today,
    ran,
    ...(suppressed.length ? { suppressed } : {}),
    // Held findings travel apart (held): held for now isn't "the owner's rules forbid it".
    ...(suppressedKeys.length ? { suppressed_keys: suppressedKeys } : {}),
    items: planned,
    ...(held.length ? { held } : {}),
    ...(clashes.length ? { clashes } : {}),
    ...(covered.length ? { covered } : {}),
    holdings,
    ...(bonusPlan ? { bonus_plan: bonusPlan } : {}),
    stale_account_ids: stale.all,
    stale_spending_ids: stale.spending,
    warnings,
  };
}

/**
 * Welcome bonuses under way and the next ones to do, as findings: a bonus is worth its net after
 * tax and costs, once. One the owner's bank shows paid (a credit named as a bonus on its account)
 * stops being a finding, as acted on.
 */
function bonusFindings(
  plan: BonusPlan,
  catalog: BonusCatalog,
  currency: string,
  holdings: Detection["holdings"],
): Misallocation[] {
  const version = catalogVersion(catalog);
  return plan.items.flatMap((i): Misallocation[] => {
    if (i.status !== "in_progress" && i.status !== "next") return [];
    const paid = paidSeen(i);
    if (paid) {
      holdings.bonus_paid = { ...holdings.bonus_paid, [i.offer_id]: paid };
      return [];
    }
    return [
      {
        key: `welcome_bonus:${i.offer_id}`,
        category: categoryOf(i.kind),
        detector: "welcome_bonus",
        summary: bonusSummary(i),
        annual_cost: i.net,
        currency,
        account_ids: i.claim?.account_id ? [i.claim.account_id] : [],
        product_id: i.offer_id,
        action:
          i.status === "in_progress"
            ? `Finish the ${i.name} bonus: ${i.plan ?? i.requirement}`
            : `Open ${i.name} for its $${new Big(i.gross).toFixed(0)} bonus. ${i.plan ?? ""}`.trim(),
        inputs: {
          catalog: { name: "welcome-bonuses", version },
          one_time: true,
          ...i,
          window: {
            ...(i.status === "next" && i.start_on && i.start_on > plan.as_of
              ? { not_before: i.start_on }
              : {}),
            ...(i.status === "next" && i.open_by ? { due_by: i.open_by } : {}),
          },
        },
      },
    ];
  });
}

/** The bonus as paid, when the bank shows it: a credit named as a bonus, at least the tier less a dollar. */
function paidSeen(i: BonusPlanItem): string | null {
  const seen = i.claim?.paid_seen;
  if (!seen || !i.tier) return null;
  return new Big(seen).gte(new Big(i.tier.amount).minus(1)) ? seen : null;
}

function bonusSummary(i: BonusPlanItem): string {
  const gross = `$${new Big(i.gross).toFixed(0)}`;
  const net = `$${new Big(i.net).toFixed(0)}`;
  const what = i.requirement.charAt(0).toLowerCase() + i.requirement.slice(1);
  if (i.status === "in_progress") {
    return `The ${i.name} bonus is under way: ${gross} for ${what}, about ${net} after tax and costs.`;
  }
  return `${i.name} pays a ${gross} welcome bonus for ${what}: about ${net} after tax and costs, once.`;
}

/** What the owner entered themselves (decision 0048) counts as current until a statement later. */
const ENTERED_STALE_AFTER_DAYS = 45;

/**
 * Accounts on connections that need repair or haven't synced in STALE_AFTER_DAYS, and accounts the
 * owner added whose numbers are older than ENTERED_STALE_AFTER_DAYS, each judged by itself: one
 * brought up to date says nothing about another at the same bank, nor a balance about spending.
 * What they own besides (a house) is in no finding, and an account with no transactions says
 * nothing about spending.
 */
async function staleAccounts(
  db: AgentDb,
  today: string,
  warnings: string[],
): Promise<{ all: string[]; spending: string[] }> {
  const { rows } = await db.query<{
    institution_name: string | null;
    status: string;
    last_synced_on: string | null;
    account_ids: string[];
    spending_ids: string[] | null;
  }>(
    `select i.institution_name, i.status,
       to_char(i.last_synced_at at time zone 'UTC', 'YYYY-MM-DD') as last_synced_on,
       array_agg(a.id) as account_ids,
       array_agg(a.id) filter (where a.type in ('credit', 'depository')) as spending_ids
     from item i
     join account a on a.item_id = i.id
     where i.source <> 'csv' and (i.status <> 'active' or i.last_synced_at is null
       or i.last_synced_at < $1::date - ${STALE_AFTER_DAYS})
     group by i.id, i.institution_name, i.status, i.last_synced_at
     order by i.institution_name`,
    [today],
  );
  const { rows: entered } = await db.query<{
    id: string;
    label: string;
    balance_on: string | null;
    transactions_to: string | null;
    balance_old: boolean;
    transactions_old: boolean;
  }>(
    `select a.id, concat_ws(' ', i.institution_name, a.name) as label,
       b.on_day::text as balance_on, t.on_day::text as transactions_to,
       coalesce(b.on_day, t.on_day, '-infinity') < $1::date - ${ENTERED_STALE_AFTER_DAYS}
         as balance_old,
       coalesce(t.on_day < $1::date - ${ENTERED_STALE_AFTER_DAYS}, false) as transactions_old
     from item i
     join account a on a.item_id = i.id
     left join lateral (select max((s.as_of at time zone 'UTC')::date) as on_day
       from balance_snapshot s where s.account_id = a.id) b on true
     left join lateral (select max(x.date) as on_day
       from transaction x where x.account_id = a.id and x.removed_at is null) t on true
     where i.source = 'csv' and a.type <> 'other'
     order by label`,
    [today],
  );
  for (const e of entered) {
    if (e.balance_old) {
      warnings.push(
        `${e.label}: the balance is from ${e.balance_on ?? e.transactions_to ?? "never"}, and no ` +
          "bank updates it. Enter a newer one on the Accounts page.",
      );
    }
    if (e.transactions_old) {
      warnings.push(
        `${e.label}: its transactions end on ${e.transactions_to}, so spending since then isn't ` +
          "counted. Add a newer file on the Accounts page.",
      );
    }
  }
  for (const r of rows) {
    const since = r.last_synced_on ?? "never";
    const why =
      r.status === "active" ? `last synced ${since}` : `${r.status}, last synced ${since}`;
    warnings.push(
      `${r.institution_name ?? "A connection"} is out of date (${why}): what it would show ` +
        "now may be missing, and findings on its accounts won't be counted as acted on until it syncs.",
    );
  }
  return {
    all: [
      ...rows.flatMap((r) => r.account_ids),
      ...entered.flatMap((e) => (e.balance_old ? [e.id] : [])),
    ],
    spending: [
      ...rows.flatMap((r) => r.spending_ids ?? []),
      ...entered.flatMap((e) => (e.transactions_old ? [e.id] : [])),
    ],
  };
}

/**
 * Retirement accounts, priced: what the owner's agent recorded about their workplace plans
 * (contributions off the year's limit, plan funds dearer than the plan's index funds) and Roth
 * IRA room left unused. Investment advice, so only for users with investing enabled.
 */
async function retirementFindings(
  db: AgentDb,
  securities: SecurityCatalog | undefined,
  today: string,
  ran: Detector[],
  warnings: string[],
  holdings: Detection["holdings"],
  deposits: Comparison | null,
  claims: RothClaims,
): Promise<Misallocation[]> {
  const snapshot = await readSnapshot(db, today);
  if (!snapshot.investing_enabled) return [];
  const plans = await readWorkplacePlans(db, warnings);
  const items: Misallocation[] = [];
  if (plans.length > 0) {
    const found = workplaceFindings(plans, snapshot.holdings, securities, today, snapshot.accounts);
    warnings.push(...found.warnings);
    holdings.workplace_percents = found.percents;
    holdings.undecided_keys = found.undecided;
    holdings.workplace_funds = found.funds;
    holdings.workplace_window_tickers = found.window_tickers;
    if (found.rates_current) ran.push("retirement_rate");
    ran.push("fund_fee", "brokerage_window");
    items.push(...found.items);
  }
  const ira = rothIraFindings({
    today,
    accounts: snapshot.accounts,
    holdings: snapshot.holdings,
    plans,
    years: await readIraYears(db, warnings),
    cash: await rothFunding(db, snapshot, deposits),
  });
  // An owner who turned the Roth down keeps that cash for the rest.
  const { rows: dismissed } = await db.query<{ key: string }>(
    "select key from misallocation where key like 'roth_ira:%' and state = 'dismissed'",
  );
  const no = new Set(dismissed.map((r) => r.key));
  for (const item of ira.items) {
    const i = item.inputs as Partial<RothIraInputs>;
    const now = i.available_now;
    if (now && !no.has(item.key)) {
      claims.roth_ira = claims.roth_ira.plus(now);
      const from = i.from_account?.id;
      if (from) claims.roth_from.set(from, (claims.roth_from.get(from) ?? new Big(0)).plus(now));
    }
  }
  claims.backdoor = ira.backdoor_account_id;
  warnings.push(...ira.warnings);
  holdings.ira_recorded = ira.recorded;
  ran.push("roth_ira");
  items.push(...ira.items);
  return items;
}

/**
 * Where a Roth IRA contribution comes from, by the shared cash position (src/policy/cash.ts): the
 * cash account holding the bank the owner picked, else the one holding the most, and how much is
 * above the buffer now. Nothing is spare while a debt claims it (extra_payment). Null without a
 * policy, so no buffer to keep.
 */
async function rothFunding(
  db: AgentDb,
  snapshot: Awaited<ReturnType<typeof readSnapshot>>,
  deposits: Comparison | null,
): Promise<{ from: SnapshotAccount | null; above_buffer: Big | null } | null> {
  const { rows } = await db.query("select 1 from policy_version limit 1");
  if (rows.length === 0) return null;
  const policy = (await loadActivePolicy(db)).policy;
  const accounts = cashAccounts(policy, snapshot);
  const cash = cashPosition(policy, snapshot);
  // The money comes from where the cash above the buffer actually sits (decision 0030): the
  // account with the most to give once each keeps what it keeps and the buffer stays whole, the
  // same rooms the planner checks against. Before, it named the owner's chosen bank even when
  // that held only the buffer.
  const rooms = cash.buffer ? ((await householdRooms(db, policy, snapshot)) ?? []) : [];
  const roomiest = [...rooms].sort((x, y) => new Big(y.room).cmp(x.room))[0];
  const picked = deposits?.accounts.find(
    (a) => a.holds_choice && accounts.some((x) => x.id === a.account_id),
  );
  const from =
    (roomiest && new Big(roomiest.room).gt(0)
      ? accounts.find((a) => a.id === roomiest.account_id)
      : undefined) ??
    accounts.find((a) => a.id === picked?.account_id) ??
    [...accounts].sort((x, y) => spendable(y).cmp(spendable(x)))[0] ??
    null;
  const debtFirst = evaluatePolicy(policy, snapshot).some(
    (f) => f.check === "extra_payment" && f.status === "action",
  );
  return { from, above_buffer: cash.buffer ? (debtFirst ? new Big(0) : cash.aboveBuffer) : null };
}

/** What the Roth IRA takes before the other detectors look: cash, and the backdoor's account. */
interface RothClaims {
  roth_ira: Big;
  roth_from: Map<string, Big>;
  /** The traditional IRA the owner does backdoor Roths through (RothIraDetection). */
  backdoor: string | null;
}

/**
 * Cash in the traditional IRA of a backdoor Roth is on its way to the Roth: it's converted as
 * cash, and investing it first leaves taxable gains to convert and pre-tax money behind on
 * December 31. So the uninvested-cash finding leaves that account alone while the backdoor Roth
 * (contribute or convert) names it, and for as long as the owner does backdoor Roths through it:
 * right after a conversion a sync can still show the cash that left.
 */
export function withoutBackdoorCash(
  found: Misallocation[],
  others: Pick<Misallocation, "detector" | "inputs">[],
  conduit: string | null = null,
): Misallocation[] {
  const backdoor = new Set(
    others.flatMap((m) => {
      if (m.detector !== "roth_ira") return [];
      const id = (m.inputs as Partial<RothIraInputs>).traditional_account?.id;
      return id ? [id] : [];
    }),
  );
  if (conduit) backdoor.add(conduit);
  if (!backdoor.size) return found;
  return found.filter(
    (m) => m.detector !== "brokerage_cash" || !m.account_ids.some((id) => backdoor.has(id)),
  );
}

/**
 * Investments outside a workplace plan, priced (src/portfolio/brokerage.ts): fund fees against a
 * cheaper fund holding the same thing, uninvested brokerage cash, and a mix outside its band.
 * Investment advice, so only for users with investing enabled.
 */
async function investmentFindings(
  db: AgentDb,
  securities: SecurityCatalog,
  today: string,
  ran: Detector[],
  warnings: string[],
  holdings: Detection["holdings"],
  suppressed: Detector[],
): Promise<Misallocation[]> {
  const snapshot = await readSnapshot(db, today);
  if (!snapshot.investing_enabled) return [];
  const region = await readAgentRegion(db);
  const { rows: plans } = await db.query<{ account_id: string }>(
    "select account_id from workplace_plan",
  );
  const { rows: policies } = await db.query("select 1 from policy_version limit 1");
  const policy = policies.length > 0 ? (await loadActivePolicy(db)).policy : null;
  const tickers = snapshot.holdings.flatMap((h) =>
    h.ticker_symbol ? [h.ticker_symbol.toUpperCase()] : [],
  );
  const secFees = new Map<string, Fee>();
  if (features(region).usPublicFacts) {
    const wanted = [
      ...tickers,
      ...securities.securities.filter((s) => s.tracks || s.mix.cash).map((s) => s.ticker),
    ];
    for (const [t, f] of await readFundFees(db, wanted)) {
      secFees.set(t, { expense_ratio: f.expense_ratio, as_of: f.as_of, source_url: f.source_url });
    }
  }
  const benchmark = await readTreasuryBenchmark(db);
  const years = await readIraYears(db);
  const latest = [...years.values()].at(-1);
  const found = brokerageFindings({
    today,
    region,
    snapshot,
    policy,
    catalog: securities,
    secFees,
    benchmark: benchmark && {
      name: benchmark.name,
      yield: benchmark.yield,
      as_of: benchmark.as_of,
      source_url: benchmark.source_url,
    },
    memberships: latest?.memberships ?? [],
    planAccountIds: plans.map((p) => p.account_id),
  });
  ran.push(...found.ran);
  // No target, so no drift: an open one is withdrawn, not counted as fixed.
  if (picksOwn(policy)) suppressed.push("allocation_drift");
  warnings.push(...found.warnings);
  holdings.undecided_keys = [...(holdings.undecided_keys ?? []), ...found.undecided];
  holdings.brokerage_tickers = found.tickers;
  holdings.brokerage_cash = found.cash;
  return found.items;
}

/**
 * Bank cash above the buffer, priced against a Treasury bill fund (src/portfolio/spareCash.ts).
 * A fund is a security, so only for users with investing enabled.
 */
async function spareCashFindings(
  db: AgentDb,
  securities: SecurityCatalog,
  deposits: Comparison,
  today: string,
  ran: Detector[],
  warnings: string[],
  holdings: Detection["holdings"],
  claims: RothClaims,
): Promise<Misallocation[]> {
  const snapshot = await readSnapshot(db, today);
  if (!snapshot.investing_enabled) return [];
  const { rows: policies } = await db.query("select 1 from policy_version limit 1");
  if (policies.length === 0) return [];
  const policy = (await loadActivePolicy(db)).policy;
  const region = await readAgentRegion(db);
  const fundTickers = securities.securities.filter((s) => s.mix.cash).map((s) => s.ticker);
  const secFees = new Map<string, Fee>();
  if (features(region).usPublicFacts) {
    for (const [t, f] of await readFundFees(db, fundTickers)) {
      secFees.set(t, { expense_ratio: f.expense_ratio, as_of: f.as_of, source_url: f.source_url });
    }
  }
  const b = await readTreasuryBenchmark(db);
  const benchmark = b && { name: b.name, yield: b.yield, as_of: b.as_of, source_url: b.source_url };
  const { rows: plans } = await db.query<{ account_id: string }>(
    "select account_id from workplace_plan",
  );
  const cash = cashPosition(policy, snapshot);
  const debtFirst = evaluatePolicy(policy, snapshot).some(
    (f) => f.check === "extra_payment" && f.status === "action",
  );
  const found = spareCash({
    region,
    comparison: deposits,
    cashAccountIds: policy.cash.account_ids ?? null,
    buffer: cash.buffer,
    aboveBuffer: cash.aboveBuffer,
    tolerance: policy.cash.tolerance,
    debtFirst,
    fund: cashFund({ region, catalog: securities, secFees, benchmark }),
    benchmark,
    brokerages: pricedAccounts({ snapshot, planAccountIds: plans.map((p) => p.account_id) }),
    investTowardMix: !!policy.allocation && !picksOwn(policy),
    ownPicks: picksOwn(policy),
    todayOnly: cash.todayOnly,
    spareTo: policy.cash.spare_cash_to ?? null,
    setAside: { amount: claims.roth_ira, for: "your Roth IRA" },
    setAsideFrom: claims.roth_from,
    // The same rooms the planner checks (decision 0030), less what the Roth IRA takes from each.
    // Always today's: the planner measures every move against today's balances, so a spare move
    // sized on a 90-day average could ask an account for more than it has and be held whole.
    rooms: await (async () => {
      const rooms = cash.buffer ? await householdRooms(db, policy, snapshot) : null;
      if (!rooms) return null;
      return new Map(
        rooms.map((r) => {
          const left = new Big(r.room).minus(claims.roth_from.get(r.account_id) ?? 0);
          return [r.account_id, left.gt(0) ? left : new Big(0)];
        }),
      );
    })(),
  });
  if (found.ran) ran.push("spare_cash");
  if (found.spare !== null) holdings.spare_cash = found.spare;
  warnings.push(...found.warnings);
  return found.item ? [found.item] : [];
}

/**
 * Each bank account's room from the household (decision 0030), or null when it can't be read: a
 * detector then falls back to its own reckoning rather than failing the whole pass.
 */
async function householdRooms(
  db: AgentDb,
  policy: Parameters<typeof cashRooms>[0],
  snapshot: Parameters<typeof cashRooms>[1],
): Promise<ReturnType<typeof cashRooms> | null> {
  try {
    return cashRooms(policy, snapshot, await readKeeps(db));
  } catch (err) {
    console.warn(`Couldn't read what each bank account can give: ${loggable(err)}`);
    return null;
  }
}

const POLICY_ACTIONS: Partial<Record<KeyedFinding["check"], string>> = {
  card_statement: "Pay the statement in full by its due date, and every one after it.",
  extra_payment: "Put the spare cash toward the highest-APR debt.",
};

/**
 * The policy checks that put a yearly cost on what they find. A card statement only counts once
 * the card has actually charged interest: a statement that is simply due isn't money lost yet.
 */
/** Whether the active policy asks Tidysum to steer away from credit cards. */
export async function avoidsCreditCards(db: AgentDb): Promise<boolean> {
  const { rows } = await db.query("select 1 from policy_version limit 1");
  if (rows.length === 0) return false;
  return (await loadActivePolicy(db)).policy.cards.avoid_credit_cards === true;
}

async function policyFindings(
  db: AgentDb,
  today: string,
  ran: Detector[],
  warnings: string[],
  currency: string,
): Promise<Misallocation[]> {
  const { rows } = await db.query("select 1 from policy_version limit 1");
  if (rows.length === 0) {
    warnings.push("No policy is set, so card statements and debt payments aren't checked.");
    return [];
  }
  const loaded = await loadActivePolicy(db);
  ran.push("card_statement", "extra_payment");
  return evaluatePolicy(loaded.policy, await readSnapshot(db, today)).flatMap(
    (f): Misallocation[] => {
      const action = POLICY_ACTIONS[f.check];
      if (f.status !== "action" || !f.annual_cost || !action) return [];
      if (
        f.check === "card_statement" &&
        !new Big(String(f.numbers.interest_charged_365d ?? 0)).gt(0)
      ) {
        return [];
      }
      return [
        {
          key: f.key,
          category: f.category,
          detector: f.check as Detector,
          summary: f.summary,
          annual_cost: f.annual_cost,
          currency,
          account_ids: f.account_ids,
          product_id: null,
          action,
          inputs: { policy_version: loaded.versionId, numbers: f.numbers },
        },
      ];
    },
  );
}

/** Only the first letter lowered, for mid-sentence ("eligible Direct Deposit"); acronyms stay. */
const lowerFirst = (s: string) => s.replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase());

function depositFindings(
  comparison: ReturnType<typeof compareProducts>,
  catalog: Catalog,
  currency: string,
): Misallocation[] {
  const say = (amount: string | undefined) => formatPrice(amount, currency);
  const version = catalogVersion(catalog);
  return comparison.accounts.flatMap((a): Misallocation[] => {
    const best = a.alternatives[0];
    if (!best) return [];
    // The owner picked somewhere that doesn't pay more than today: nothing to fix here.
    if (a.chosen_product_id && best.product_id !== a.chosen_product_id) return [];
    const label = productLabel(best.provider, best.name);
    const where = a.institution_name ? ` at ${a.institution_name}` : "";
    const cond = best.requires ? ` (needs ${best.requires})` : "";
    // A higher rate the plan doesn't set up: said apart, and not counted.
    const better = best.better_with
      ? ` It pays ${best.better_with.apy}% with ${lowerFirst(best.better_with.requires)}, which isn't counted.`
      : "";
    // Part of the cash leaves for the brokerage or a Roth IRA first (withSpareCash): this move
    // is only for what stays, and says so, so the steps never move the same dollars twice.
    const leaving = [
      a.to_brokerage &&
        `${say(a.to_brokerage.amount)} goes to ${a.to_brokerage.to ?? "your brokerage account"}`,
      a.also_leaving && `${say(a.also_leaving)} goes to your Roth IRA`,
    ].filter(Boolean);
    const stays = a.stays
      ? ` on the ${say(a.stays)} that stays${leaving.length ? ` once ${leaving.join(" and ")}` : ""}`
      : "";
    return [
      {
        key: `deposit_rate:${a.account_id}`,
        category: "cash",
        detector: "deposit_rate",
        summary: a.keep
          ? `${a.account_name}${where} holds about ${say(a.balance)}, ${say(a.movable)} above the ` +
            `${say(a.keep)} it keeps, at ${a.current.effective_apy}%; ${label} pays ${best.apy}%${cond}${stays}.${better}`
          : `${a.account_name}${where} earns ${a.current.effective_apy}% on about ${say(a.balance)}; ` +
            `${label} pays ${best.apy}%${cond}${stays}.${better}`,
        annual_cost: best.annual_gain,
        currency,
        account_ids: [a.account_id],
        product_id: best.product_id,
        action: a.stays
          ? `Move what stays to ${label}.`
          : a.keep
            ? `Move what's above the ${say(a.keep)} it keeps to ${label}.`
            : `Move the balance to ${label}.`,
        inputs: {
          catalog: { name: "deposit-products", version },
          balance: a.balance,
          ...(a.keep ? { keep: a.keep, movable: a.movable } : {}),
          ...(a.stays
            ? {
                stays: a.stays,
                to_brokerage: a.to_brokerage ?? null,
                also_leaving: a.also_leaving ?? null,
              }
            : {}),
          balance_basis: a.balance_basis,
          current: a.current,
          alternative: {
            product_id: best.product_id,
            provider: best.provider,
            name: best.name,
            institutions: best.institutions,
            apy: best.apy,
            requires: best.requires,
            better_with: best.better_with,
            annual_gain_without_conditions: best.annual_gain_without_conditions,
            source_url: best.source_url,
            rates_as_of: best.rates_as_of,
            verified_on: best.verified_on,
            stale: best.stale,
          },
          chosen_by_owner: a.chosen_product_id === best.product_id,
        },
      },
    ];
  });
}

const cardUsageSummary = (amount: string, payees: number, currency: string) =>
  `${formatPrice(amount, currency)} a year paid from a bank account to ` +
  `${payees === 1 ? "a payee that takes" : `${payees} payees that take`} your cards, earning no rewards.`;

/**
 * Findings without the pieces the planner found settled elsewhere (decision 0030): a bill being
 * cancelled no longer moves to a card, and a fund swap leaves the paycheck elections to the
 * new-money action that already sets them. One left with nothing to do, or worth too little, is
 * held back instead.
 */
export function withoutParts(
  items: Misallocation[],
  trimmed: Trimmed[],
  currency: string,
): { items: Misallocation[]; held: Held[] } {
  const byKey = new Map(trimmed.map((t) => [t.key, t]));
  const held: Held[] = [];
  const out = items.flatMap((f): Misallocation[] => {
    const t = byKey.get(f.key);
    if (!t) return [f];
    const hold = () => {
      held.push({ key: t.key, label: t.label, reason: t.reason, behind: t.behind });
      return [];
    };
    if (f.detector === "card_usage") {
      const drop = new Set(t.parts.flatMap((p) => (p.kind === "payee" ? [p.payee] : [])));
      type Payee = { payee: string; merchant?: string; amount: string; reward?: string | null };
      const payees = ((f.inputs.payees ?? []) as Payee[]).filter(
        (p) => !drop.has(p.merchant ?? merchantKey(cleanPayee(p.payee))),
      );
      const gone = ((f.inputs.payees ?? []) as Payee[]).filter((p) => !payees.includes(p));
      const all = gone.every((p) => p.reward != null);
      // Without each payee's own reward (an older finding), leave the value as it was.
      const value = all
        ? gone.reduce((v, p) => v.minus(p.reward ?? 0), new Big(f.annual_cost))
        : new Big(f.annual_cost);
      if (!payees.length || value.lt(MIN_ANNUAL_COST)) return hold();
      const amount = payees.reduce((v, p) => v.plus(p.amount), new Big(0)).toFixed(2);
      const rewards = f.inputs.rewards as { current: string; with_bank_spending_on_cards: string };
      const less = new Big(f.annual_cost).minus(value);
      return [
        {
          ...f,
          annual_cost: value.toFixed(2),
          summary: cardUsageSummary(amount, payees.length, currency),
          inputs: {
            ...f.inputs,
            payees,
            from_bank_card_payable: amount,
            ...(rewards?.with_bank_spending_on_cards
              ? {
                  rewards: {
                    ...rewards,
                    with_bank_spending_on_cards: new Big(rewards.with_bank_spending_on_cards)
                      .minus(less)
                      .toFixed(2),
                  },
                }
              : {}),
            left_out: gone.map((p) => p.payee),
          },
        },
      ];
    }
    if (f.detector === "fund_fee" || f.detector === "brokerage_window") {
      // Its exchange still stands; where paychecks go is already being set.
      return [{ ...f, inputs: { ...f.inputs, paychecks_too: false } }];
    }
    // A finding with no way to drop a piece waits whole, like any other held finding.
    return hold();
  });
  return { items: out, held };
}

function cardUsageFindings(
  report: ReturnType<typeof compareCards>,
  catalog: CardCatalog,
  currency: string,
): Misallocation[] {
  const version = catalogVersion(catalog);
  const held = report.held_cards.map((h) => ({ account_id: h.account_id, card_id: h.card_id }));
  const out: Misallocation[] = [];

  // Card-payable spending paid from a bank account earns nothing; on the best card already held
  // it would earn that card's rate. Only payees still being paid and that a held card can pay.
  const movable = report.spending.bank_payees.filter((p) => p.status === "could_go_on_card");
  const usage = new Big(report.rewards.with_bank_spending_on_cards).minus(report.rewards.current);
  if (usage.gt(0)) {
    out.push({
      key: "card_usage",
      category: "card",
      detector: "card_usage",
      summary: cardUsageSummary(report.spending.from_bank_card_payable, movable.length, currency),
      annual_cost: money(usage),
      currency,
      account_ids: report.held_cards.flatMap((h) => (h.account_id ? [h.account_id] : [])),
      product_id: null,
      action: "Pay these bills and purchases with your best card, then pay the card in full.",
      inputs: {
        catalog: { name: "credit-cards", version },
        window: report.window,
        method: CARD_USAGE_METHOD,
        from_bank_card_payable: report.spending.from_bank_card_payable,
        payees: movable.map((p) => ({
          payee: p.payee,
          // Keyed the way Spending keys repeating charges, so a cancel there finds it here.
          merchant: merchantKey(cleanPayee(p.payee)),
          reward: p.reward ?? null,
          categories: p.categories,
          amount: p.amount,
          payments: p.payments,
          last_date: p.last_date,
        })),
        rewards: report.rewards,
        held_cards: held,
      },
    });
  }

  return out;
}

/** "the X Card", "the X Card and the Gold Card". */
const theCards = (names: string[]) =>
  names
    .map((n) => (/^the /i.test(n) ? n : `the ${n}`))
    .join(", ")
    .replace(/, (?=[^,]*$)/, " and ");

function cardFinding(pick: PlannedCard, catalog: CardCatalog, currency: string): Misallocation {
  const { report, recommendation: rec } = pick;
  const version = catalogVersion(catalog);
  const adds = new Big(pick.annual_gain).gte(MIN_ANNUAL_COST);
  const first = pick.after.length
    ? ` on top of ${theCards(pick.after)}, which ${pick.after.length > 1 ? "come" : "comes"} first`
    : "";
  return {
    key: `${CARD_KEY}${pick.card_id}`,
    category: "card",
    detector: "card_wallet",
    summary:
      (adds
        ? `Adding ${pick.name} would earn about ${formatPrice(pick.annual_gain, currency)} a year more on your spending, after its fees${first && `,${first}`}`
        : pick.annual_loss
          ? `Adding ${pick.name} would cost about ${formatPrice(pick.annual_loss, currency)} a year more than it earns on your spending${first && `,${first}`}`
          : `Adding ${pick.name} would earn almost nothing more on your spending${first && `,${first}`}`) +
      (rec?.membership_already_paid
        ? `. It needs ${rec.membership?.replace(/,.*$/, "")}, which you already pay for to get its IRA match`
        : "") +
      (rec?.kind === "debit"
        ? `. It's a debit card that spends ${rec.spends_from ? `your ${rec.spends_from}` : "an account's"} balance, so getting it needs no credit application.` +
          (rec.requires ? ` It counts its best rate, which needs ${lowerFirst(rec.requires)}.` : "")
        : ". Applying means a hard credit check, which lowers your credit score a little for a while."),
    annual_cost: pick.annual_gain,
    currency,
    account_ids: [],
    product_id: pick.card_id,
    action: `Get the ${pick.name} and use it where it earns the most.`,
    inputs: {
      catalog: { name: "credit-cards", version },
      card_name: pick.name,
      window: report.window,
      // The cards it was valued on top of: held ones, and the ones that come before it.
      held_cards: report.held_cards.map((h) => ({ account_id: h.account_id, card_id: h.card_id })),
      ...(pick.after.length ? { on_top_of: pick.after } : {}),
      ...(pick.annual_loss ? { annual_loss: pick.annual_loss } : {}),
      kind: rec?.kind ?? "credit",
      spends_from: rec?.spends_from ?? null,
      annual_fee: rec?.annual_fee ?? null,
      membership: rec?.membership ?? null,
      membership_already_paid: rec?.membership_already_paid ?? false,
      earns_on: rec?.earns_on ?? [],
      requires: rec?.requires ?? null,
      source_url: rec?.source_url ?? null,
      verified_on: rec?.verified_on ?? null,
    },
  };
}

function foreignFeeFindings(
  fees: Awaited<ReturnType<typeof readCardFees>>,
  currency: string,
): Misallocation[] {
  const say = (amount: string | undefined) => formatPrice(amount, currency);
  return fees
    .filter((f) => new Big(f.foreign_fees).gt(0))
    .map((f) => ({
      key: `foreign_fees:${f.account_id}`,
      category: "card" as const,
      detector: "foreign_fees" as const,
      summary: `${f.account_name} charged ${say(f.foreign_fees)} in foreign transaction fees in the last year.`,
      annual_cost: money(new Big(f.foreign_fees)),
      currency,
      account_ids: [f.account_id],
      product_id: null,
      action:
        "Use a card with no foreign transaction fee for purchases abroad or in other currencies.",
      inputs: { account_type: f.type, foreign_fees: f.foreign_fees, window_days: 365 },
    }));
}

export interface MisallocationReport {
  as_of: string;
  /** Sum of the open findings, leaving out ones the user dismissed. */
  annual_cost: string;
  monthly_cost: string;
  by_category: Record<Category, string>;
  items: (Misallocation & {
    /** new: not recorded yet. Otherwise the ledger state. */
    state: "new" | "open" | "dismissed";
    id: string | null;
    first_seen_at: string | null;
  })[];
  /** What no detector looks at yet, so a small total isn't read as "nothing to fix". */
  not_covered: string[];
  warnings: string[];
  disclosure: string;
  /** Welcome bonuses: which fit, what each is worth after tax, every downside (decision 0029). */
  bonus_plan?: BonusPlan;
  /** What the planner held back, and why (decision 0030). */
  held?: Held[];
}

const NOT_COVERED = [
  "securities: a fund's fee is priced only against a cheaper fund recorded as holding the same thing (holding_fee); a fund nothing else copies, like a sector or theme ETF, isn't compared, however dear.",
  "securities: uninvested brokerage cash is priced only at brokerages whose cash rate Tidysum lists (brokerage_cash); brokerages that report cash only in the balance, not as a holding, aren't seen.",
  "securities: IRA contributions are known only as recorded (roth_ira); Plaid doesn't say which tax year a contribution counts for.",
  "debt: loan refinancing is not priced yet.",
  "cash above the buffer is priced against a Treasury bill fund only for users with investing enabled (spare_cash); for others deposit_rate prices it at the best bank rate.",
  "Cards and accounts that aren't linked are invisible, so spending on them is missing.",
  "welcome bonuses: only offers in Tidysum's catalog, checked weekly against each provider's page; closed accounts and past bonuses are known only as recorded (record_bonus), and a state-limited offer needs your state.",
  "spending: whether a subscription is still worth it is your agent's call in its daily check-in (recurring_cancel, recurring_cheaper); Tidysum itself only finds price rises and services paid twice.",
];

/** The live detection, joined with what the ledger already knows about each finding. */
export async function misallocationReport(
  db: AgentDb,
  catalogs: Catalogs,
  today: string,
): Promise<MisallocationReport> {
  const detection = await detectMisallocations(db, catalogs, today);
  const { rows } = await db.query<{
    id: string;
    key: string;
    state: string;
    first_seen_at: string;
  }>("select id, key, state, first_seen_at from misallocation where key = any($1::text[])", [
    detection.items.map((m) => m.key),
  ]);
  const known = new Map(rows.map((r) => [r.key, r]));
  const items = detection.items.map((m) => {
    const row = known.get(m.key);
    const state: "new" | "open" | "dismissed" =
      row?.state === "dismissed" ? "dismissed" : row?.state === "open" ? "open" : "new";
    return { ...m, state, id: row?.id ?? null, first_seen_at: row?.first_seen_at ?? null };
  });
  const counted = items.filter((m) => m.state !== "dismissed");
  const total = counted.reduce((s, m) => s.plus(m.annual_cost), new Big(0));
  const byCategory = Object.fromEntries(
    CATEGORIES.map((c) => [
      c,
      money(
        counted.filter((m) => m.category === c).reduce((s, m) => s.plus(m.annual_cost), new Big(0)),
      ),
    ]),
  ) as Record<Category, string>;
  return {
    as_of: today,
    annual_cost: money(total),
    monthly_cost: money(total.div(12)),
    by_category: byCategory,
    items,
    not_covered: NOT_COVERED,
    warnings: detection.warnings,
    disclosure: DISCLOSURE,
    ...(detection.bonus_plan ? { bonus_plan: detection.bonus_plan } : {}),
    ...(detection.held?.length ? { held: detection.held } : {}),
  };
}

/** Whether the owner dismissed the spare-cash move: then their bank moves stand on their own. */
export async function spareDismissed(db: AgentDb): Promise<boolean> {
  const { rows } = await db.query(
    "select 1 from misallocation where key = 'spare_cash' and state = 'dismissed'",
  );
  return rows.length > 0;
}

/** Where a spare-cash finding takes the money from, and where it goes. */
export function spareFrom(m: Pick<Misallocation, "inputs"> | null | undefined) {
  const i = m?.inputs as
    | { from?: { account_id: string; amount: string }[]; to?: { name: string } | null }
    | undefined;
  return i ? { from: i.from ?? [], to: i.to ?? null } : null;
}

/**
 * The deposit comparison as the Cash page shows it: less the cash the open spare-cash finding
 * sends to the brokerage, the same way deposit_rate's findings are worked out.
 */
export async function compareWithSpare(db: AgentDb, catalog: Catalog, today: string) {
  const comparison = await readAndCompare(db, catalog, today);
  // Every open move of bank cash, after the planner held back what doesn't fit (decision 0030):
  // the Roth IRA contribution and the spare cash leave the bank, so no bank move or watched product
  // is priced on those dollars.
  const { rows } = await db.query<PlanSource>(
    `select key, detector, action, annual_cost::text as annual_cost, account_ids, inputs
     from misallocation
     where state = 'open' and detector in ('spare_cash', 'roth_ira', 'deposit_rate')
     order by case detector when 'roth_ira' then 0 when 'spare_cash' then 1 else 2 end, key`,
  );
  const spareRow = rows.find((r) => r.key === "spare_cash");
  const roth = rothTakes(rows);
  const spare = spareRow ? spareFrom(spareRow) : null;
  const leaving = new Map(roth);
  for (const f of spare?.from ?? []) {
    leaving.set(f.account_id, (leaving.get(f.account_id) ?? new Big(0)).plus(f.amount));
  }
  // Sign-up bonuses earned in one of these cash accounts whose money has to stay there a while
  // (met ones, and paid ones with a keep-open term, can still need it kept): moving the cash could
  // cost them. A paid bonus holds only by its keep-open day: its deadline no longer matters.
  const cashIds = comparison.accounts.map((a) => a.account_id);
  const { rows: bonuses } = await db.query<{ account_id: string; until: string | null }>(
    `select account_id, until::text as until from (
       select account_id,
         case when state = 'paid' then keep_until else coalesce(keep_until, deadline_on) end as until
       from bonus_claim
       where state in ('started', 'met', 'paid') and account_id = any($2::uuid[])
     ) b
     where until >= $1::date
     order by account_id`,
    [today, cashIds],
  );
  const adjusted = withSpareCash(comparison, spare, roth);
  const names = new Map(
    comparison.accounts.map((a) => [
      a.account_id,
      productLabel(a.institution_name, a.account_name),
    ]),
  );
  return {
    ...adjusted,
    plan: cashPlan(adjusted, rows),
    watching: watchList(catalog, adjusted, leaving, bonuses, names, today),
    /** What the plan's own moves take out of each cash account first. */
    leaving: Object.fromEntries([...leaving].map(([id, amount]) => [id, money(amount)])),
  };
}

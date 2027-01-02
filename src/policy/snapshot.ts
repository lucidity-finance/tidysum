import { loggable } from "../db/loggable.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { HELD, nextDue } from "../portfolio/held.js";
import { regionOf } from "../region.js";
import { type Pay, readWorkplacePlans, withPlanFunds } from "../retirement/workplace.js";
import { PAYCHECK_SQL } from "../spending/paychecks.js";
import {
  readMonthlySpending,
  readSpendingReport,
  type SpendingMonth,
} from "../spending/spending.js";
import { readAverageBalances } from "./balances.js";
import {
  type Deposit,
  depositPaydays,
  type PayCycle,
  type PlannedMoney,
  typicalPaycheck,
  type UpcomingBill,
  upcomingBills,
  workplacePaydays,
} from "./bills.js";
import { readUnseenDrops, takeOffBills } from "./billsLeft.js";
import { lessOnItsWay, readMoves, restartsAverage, totalsByAccount } from "./onItsWay.js";

// The numbers the policy engine works from, read in one go so every finding and every
// validation in a call uses the same data. All money is decimal strings.

export interface SnapshotAccount {
  id: string;
  name: string;
  official_name?: string | null;
  institution_name?: string | null;
  type: string;
  subtype: string | null;
  currency: string | null;
  current: string | null;
  available: string | null;
  balance_as_of: string | null;
  /**
   * Cash accounts only: the 90-day average balance (src/policy/balances.ts), the same one the
   * Cash page shows. Undefined or null when unknown; today's balance stands in.
   */
  average_balance?: string | null;
  /**
   * Bank accounts only: what was already sent from here that the bank doesn't show leaving yet
   * (src/policy/onItsWay.ts). `current` and `available` are already net of it.
   */
  on_its_way?: string;
  /** The owner added it themselves (decision 0048): no link reports it. */
  added?: boolean;
}

export interface SnapshotLiability {
  account_id: string;
  name: string;
  kind: string;
  apr_percentage: string | null;
  last_statement_balance: string | null;
  minimum_payment: string | null;
  next_payment_due_date: string | null;
  current_balance: string | null;
  /**
   * The owner added this debt themselves (decision 0048). It has no statements, so a card's
   * last_statement_balance is what they said it owes.
   */
  added?: boolean;
  /** Interest actually charged on this account in the 365 days before `today`. */
  interest_charged_365d: string;
  /** The card's bank, so its payment from a bank account can be told apart from its statement. */
  institution_name?: string | null;
  last_statement_issue_date?: string | null;
  /**
   * What the card took in payments after its last statement was issued: the larger of the
   * lender's last payment (when made after the statement) and the payments posted on the card.
   */
  paid_since_statement?: string | null;
  /**
   * What else came back to the card after that statement (refunds, credits): it clears the
   * statement as a payment does, but doesn't count toward the minimum payment.
   */
  refunded_since_statement?: string | null;
}

export interface SnapshotHolding {
  account_id: string;
  security_id?: string;
  ticker_symbol: string | null;
  security_name: string | null;
  is_cash_equivalent: boolean | null;
  security_type: string | null;
  institution_value: string;
  cost_basis?: string | null;
  /** Set on holdings the owner entered by hand: the one asset class the whole value is in. */
  asset_class?: string | null;
  /**
   * What a workplace-plan fund holds, from the plan's recorded lineup, when the fund has no
   * ticker ("The International Equity Index Fund"): asset classes or sleeves adding up to 1.
   */
  plan_mix?: Record<string, string>;
  /** A fund in the workplace plan's recorded lineup (not its brokerage window), mix known or not. */
  plan_fund?: boolean;
}

/**
 * A holding no data source reaches (Treasuries at TreasuryDirect), entered by the owner on its own.
 * What an account they added holds comes with `holdings`, under that account.
 */
export interface ManualHolding {
  id: string;
  name: string;
  asset_class: string;
  value: string;
  as_of: string;
}

export interface Snapshot {
  today: string;
  /**
   * The user's home currency (src/region.ts). Every amount below is in it: accounts in another
   * currency are left out rather than added up as if they were the same money.
   */
  currency?: string;
  /** The user's country (src/region.ts). */
  country?: string;
  /** Accounts left out because they are in another currency. */
  other_currency_accounts?: { id: string; name: string; currency: string }[];
  /** Whether this user gets allocation checks and securities proposals (app_user.investing_enabled). */
  investing_enabled: boolean;
  accounts: SnapshotAccount[];
  liabilities: SnapshotLiability[];
  holdings: SnapshotHolding[];
  /** Investments entered by hand; they belong to no account. */
  manual_holdings?: ManualHolding[];
  /**
   * Spending per calendar month for the three full months before `today`, as the Spending page
   * counts it, plus loan payments (`outflow`). The fixture form needs only month and outflow.
   */
  spending: ({ month: string; outflow: string } & Partial<SpendingMonth>)[];
  /**
   * The autopays and bills paid by hand due over the next two months (src/policy/bills.ts), each
   * time each comes due, with the account it's paid from: a "bills until payday" buffer covers
   * the ones before the next paycheck.
   */
  bills?: UpcomingBill[];
  /** The owner's next paydays, when a pay schedule is recorded or paychecks are seen landing. */
  pay?: PayCycle | null;
  /** Money expected on a day no schedule shows, from today on (decision 0040, planned_money). */
  planned?: PlannedMoney[];
  /**
   * investment-miner's newest completed run per list and the tickers it ranks: research
   * evidence for the research sleeve, shared by every user (not personal data).
   */
  research?: ResearchSnapshot;
}

export interface ResearchSnapshot {
  runs: { run_id: string; product: string; watchlist: string; as_of: string }[];
  /** Every ticker those runs rank (their imported top candidates), upper case. */
  tickers: string[];
}

export async function readSnapshot(db: AgentDb, today: string): Promise<Snapshot> {
  // Row-level security leaves only the session user's own row.
  const user = await db.query<{ investing_enabled: boolean; country: string }>(
    "select investing_enabled, country from app_user",
  );
  const { currency, country } = regionOf(user.rows[0]?.country);
  const accounts = await db.query<SnapshotAccount>(`
    select a.id, a.name, a.official_name, i.institution_name, a.type, a.subtype, a.currency,
      b.current, b.available, b.as_of as balance_as_of, i.source = 'csv' as added
    from account a
    join item i on i.id = a.item_id
    left join lateral (
      select s.current, s.available, s.as_of from balance_snapshot s
      where s.account_id = a.id order by s.as_of desc limit 1
    ) b on true
    order by a.name`);
  const liabilities = await db.query<SnapshotLiability>(
    `
    select l.account_id, a.name, l.kind, l.apr_percentage, i.source = 'csv' as added,
      coalesce(l.last_statement_balance,
        case when i.source = 'csv' and l.kind = 'credit' then b.current end)
        as last_statement_balance,
      l.minimum_payment, ${nextDue("$1")}::text as next_payment_due_date,
      b.current as current_balance, i.institution_name,
      l.last_statement_issue_date::text as last_statement_issue_date,
      greatest(
        case when l.last_payment_date > l.last_statement_issue_date
          then l.last_payment_amount else 0 end,
        -- Net of a payment returned unpaid (it posts back as a charge in the same category).
        coalesce((
          select -sum(t.amount) from transaction t
          where t.account_id = l.account_id and t.removed_at is null and not t.pending
            and t.date > l.last_statement_issue_date and t.date <= $1::date
            and (t.category_primary in ('LOAN_PAYMENTS', 'TRANSFER_IN')
              or t.category_detailed = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT')
        ), 0),
        0
      )::text as paid_since_statement,
      coalesce((
        select -sum(t.amount) from transaction t
        where t.account_id = l.account_id and t.removed_at is null and not t.pending
          and t.amount < 0
          and t.date > l.last_statement_issue_date and t.date <= $1::date
          -- Only what's plainly not a payment, which counts above: one the bank left without a
          -- category, or filed as a transfer, would count twice.
          and t.category_primary not in ('LOAN_PAYMENTS', 'TRANSFER_IN', 'TRANSFER_OUT', 'INCOME')
          and coalesce(t.category_detailed, '') <> 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
          and -t.amount is distinct from l.last_payment_amount
          -- A credit taken back, or for something bought after the statement: neither pays it.
          and not exists (select 1 from transaction c
            where c.account_id = t.account_id and c.removed_at is null
              and c.amount = -t.amount and c.date > l.last_statement_issue_date)
      ), 0)::text as refunded_since_statement,
      coalesce((
        select sum(t.amount) from transaction t
        where t.account_id = l.account_id and t.removed_at is null and not t.pending
          and t.amount > 0 and t.category_detailed = 'BANK_FEES_INTEREST_CHARGE'
          and t.date > $1::date - 365 and t.date <= $1::date
      ), 0)::text as interest_charged_365d
    from liability l
    join account a on a.id = l.account_id
    join item i on i.id = a.item_id
    left join lateral (
      select s.current from balance_snapshot s
      where s.account_id = a.id order by s.as_of desc limit 1
    ) b on true
    order by a.name`,
    [today],
  );
  const holdings = await db.query<SnapshotHolding>(`
    select h.account_id, h.security_id, h.ticker_symbol, h.security_name, h.is_cash_equivalent,
      h.security_type, h.institution_value, h.cost_basis, h.asset_class
    from ${HELD} h`);
  const plans = await readWorkplacePlans(db);
  holdings.rows = withPlanFunds(plans, holdings.rows);
  const manual = await db.query<ManualHolding>(
    `select id, name, asset_class, value::text as value, as_of::text as as_of
     from manual_holding where account_id is null order by name`,
  );
  // The buffer's months: the spending the Spending page counts, plus loan payments
  // (src/spending/spending.ts), so the two pages never disagree about what was spent.
  const spending = await readMonthlySpending(db, today, currency);
  // What leaves the bank before the next paycheck, for a "bills until payday" buffer.
  const coming = upcomingBills(await readSpendingReport(db, today, currency), today);
  const pay = await readPayCycle(
    db,
    today,
    plans.map((p) => p.facts),
  );
  const planned = await db.query<PlannedMoney>(
    `select id, to_char(date, 'YYYY-MM-DD') as date, round(amount, 2)::text as amount, direction,
       account_id, label, added_by
     from planned_money where removed_at is null and date >= $1::date order by date, added_at`,
    [today],
  );
  const runs = await db.query<ResearchSnapshot["runs"][number]>(
    `select distinct on (product, watchlist) run_id, product, watchlist,
       to_char(as_of at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as as_of
     from research_run order by product, watchlist, as_of desc`,
  );
  const ranked = runs.rows.length
    ? await db.query<{ ticker: string }>(
        "select distinct upper(ticker) as ticker from research_candidate where run_id = any($1::text[]) order by 1",
        [runs.rows.map((r) => r.run_id)],
      )
    : { rows: [] };
  const depository = accounts.rows.filter((a) => a.type === "depository");
  const averages = await readAverageBalances(
    db,
    today,
    depository.map((a) => a.id),
  );
  for (const a of depository) a.average_balance = averages.get(a.id)?.average_balance ?? null;
  // Money that already left for another account, which the bank doesn't show yet, is gone: counted
  // here too, it would be counted again where it landed.
  const moves = await readMoves(db).catch((err) => {
    console.warn(`Couldn't read the money on its way out: ${loggable(err)}`);
    return null;
  });
  const away = totalsByAccount(moves?.out ?? []);
  // A bill the account already paid, by its balance, isn't still to come.
  const drops = moves
    ? await readUnseenDrops(db, coming, today, moves).catch((err) => {
        console.warn(`Couldn't read what left before its transaction: ${loggable(err)}`);
        return new Map();
      })
    : new Map();
  const bills = takeOffBills(coming, liabilities.rows, drops, today);
  for (const a of depository) {
    const out = away.get(a.id);
    if (!out) continue;
    const restart = restartsAverage(a.current, out);
    a.current = lessOnItsWay(a.current, out);
    if (restart) a.average_balance = a.current;
    a.available = lessOnItsWay(a.available, out);
    a.on_its_way = out.toFixed(2);
  }
  // An account with no currency is taken as the home one, as Plaid leaves it off rarely.
  const other = accounts.rows.filter((a) => a.currency !== null && a.currency !== currency);
  const otherIds = new Set(other.map((a) => a.id));
  const home = <T extends { account_id: string }>(rows: T[]) =>
    rows.filter((r) => !otherIds.has(r.account_id));
  return {
    today,
    country,
    currency,
    ...(other.length
      ? {
          other_currency_accounts: other.map((a) => ({
            id: a.id,
            name: a.name,
            currency: a.currency ?? "",
          })),
        }
      : {}),
    investing_enabled: user.rows[0]?.investing_enabled ?? false,
    accounts: accounts.rows.filter((a) => !otherIds.has(a.id)),
    liabilities: home(liabilities.rows),
    holdings: home(holdings.rows),
    manual_holdings: manual.rows,
    spending,
    bills,
    pay,
    planned: planned.rows,
    research: { runs: runs.rows, tickers: ranked.rows.map((r) => r.ticker) },
  };
}

/** Paychecks into bank accounts over the last four months, as Plaid categorises them. */
async function readDeposits(db: AgentDb, today: string): Promise<Deposit[]> {
  const { rows } = await db.query<Deposit>(
    `select to_char(t.date, 'YYYY-MM-DD') as date,
       coalesce(nullif(t.merchant_name, ''), t.name, 'Paycheck') as payee,
       (-t.amount)::text as amount, t.account_id
     from transaction t join account a on a.id = t.account_id
     where t.removed_at is null and not t.pending and t.amount < 0
       and a.type = 'depository'
       and ${PAYCHECK_SQL}
       and t.date > $1::date - 120 and t.date <= $1::date
     order by t.date`,
    [today],
  );
  return rows;
}

/**
 * The next paydays: from a workplace plan's recorded pay schedule, else from paychecks seen
 * landing in a bank account, else unknown.
 */
async function readPayCycle(
  db: AgentDb,
  today: string,
  plans: { pay?: Pay }[],
): Promise<PayCycle | null> {
  const deposits = await readDeposits(db, today);
  const paycheck = typicalPaycheck(deposits, today);
  for (const p of plans) {
    if (!p.pay) continue;
    const days = workplacePaydays(p.pay, today);
    if (days.length) return { paydays: days, basis: "workplace", paycheck };
  }
  const seen = depositPaydays(deposits, today);
  return seen ? { paydays: seen, basis: "deposits", paycheck } : null;
}

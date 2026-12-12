import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { depositPaydays, workplacePaydays } from "../policy/bills.js";
import { readWorkplacePlans } from "../retirement/workplace.js";
import { PAYCHECK_SQL, payerKey } from "../spending/paychecks.js";
import { readAgentRegion } from "../users.js";
import type { BonusCatalog, BonusOffer } from "./catalog.js";
import {
  ASSUMED_TAX_RATE,
  type BonusClaim,
  type BonusFacts,
  type BonusProgress,
  type PayFacts,
  type PayoutHint,
} from "./find.js";

// What the welcome-bonus plan needs to know about the owner, read through the agent's own
// connection (row-level security keeps it to their rows). The rest (cards held, card spending,
// spare cash) comes from the detection run that already worked it out, so every page agrees.

/** Paychecks are looked for over this many days. */
const PAY_WINDOW_DAYS = 120;
/** A credit whose name says this, on a bonus account, is taken as the bonus being paid. */
const PAYOUT_NAME = "(bonus|promo|promotion|offer|reward)";

export async function readBonusClaims(db: AgentDb): Promise<BonusClaim[]> {
  const { rows } = await db.query<BonusClaim>(
    `select offer_id, state, account_id::text as account_id,
       to_char(started_on, 'YYYY-MM-DD') as started_on,
       to_char(deadline_on, 'YYYY-MM-DD') as deadline_on,
       to_char(keep_until, 'YYYY-MM-DD') as keep_until,
       to_char(paid_on, 'YYYY-MM-DD') as paid_on,
       paid_amount::numeric(19,2)::text as paid_amount, note, set_by,
       to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD') as updated_on
     from bonus_claim order by offer_id`,
  );
  return rows;
}

/** The 50 states and DC: purchase regions that aren't one of these (territories, abroad) are left out. */
const US_STATES = new Set(
  (
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH " +
    "NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY"
  ).split(" "),
);
/** Purchases are looked at over this many days to guess the home state. */
const STATE_WINDOW_DAYS = 180;
/** A guess needs purchases on at least this many days... */
const STATE_MIN_DAYS = 5;
/** ...and this share of the days with a known place. */
const STATE_MIN_SHARE = 0.6;

/**
 * The owner's US state: what they or their agent recorded, else where most of their in-person
 * purchases happened over the last six months (a trip doesn't move it), else null.
 */
export async function readHomeState(db: AgentDb, today: string): Promise<string | null> {
  const { rows } = await db.query<{ home_state: string | null }>(
    "select home_state from bonus_profile limit 1",
  );
  if (rows[0]?.home_state) return rows[0].home_state;
  return homeStateFrom(
    (
      await db.query<{ region: string; days: number }>(
        `select upper(t.region) as region, count(distinct t.date)::int as days
         from transaction t
         where t.removed_at is null and t.amount > 0 and t.region is not null
           and t.date > $1::date - $2::int
         group by 1`,
        [today, STATE_WINDOW_DAYS],
      )
    ).rows,
  );
}

/** The state most purchase days happened in, when it clearly stands out. */
export function homeStateFrom(regions: { region: string; days: number }[]): string | null {
  const states = regions.filter((r) => US_STATES.has(r.region));
  const total = states.reduce((s, r) => s + r.days, 0);
  const top = states.sort((a, b) => b.days - a.days)[0];
  if (!top || top.days < STATE_MIN_DAYS || top.days < total * STATE_MIN_SHARE) return null;
  return top.region;
}

/** The paycheck seen most often: its usual net amount and how often it comes. */
export function payFrom(
  deposits: { date: string; payee: string; amount: string }[],
): PayFacts | null {
  const byPayer = new Map<string, Map<string, Big>>();
  for (const d of deposits) {
    const key = payerKey(d.payee);
    const days = byPayer.get(key) ?? new Map<string, Big>();
    // A paycheck split between two accounts lands as two deposits within a few days (one bank
    // often posts it early): they add up to one paycheck, on the first day. Deposits come in date
    // order.
    const near = [...days.keys()].find(
      (day) => day <= d.date && (Date.parse(d.date) - Date.parse(day)) / 86_400_000 <= 3,
    );
    const day = near ?? d.date;
    days.set(day, (days.get(day) ?? new Big(0)).plus(d.amount));
    byPayer.set(key, days);
  }
  const best = [...byPayer.values()].filter((m) => m.size >= 2).sort((a, b) => b.size - a.size)[0];
  if (!best) return null;
  const dates = [...best.keys()].sort();
  const gaps = dates
    .slice(1)
    .map((d, i) => (Date.parse(d) - Date.parse(dates[i] as string)) / 86_400_000)
    .filter((g) => g > 3)
    .sort((a, b) => a - b);
  const gap = gaps[Math.floor(gaps.length / 2)];
  if (!gap || gap < 6 || gap > 35) return null;
  const amounts = [...best.values()].sort((a, b) => a.cmp(b));
  const median = amounts[Math.floor(amounts.length / 2)] ?? new Big(0);
  return { paycheck: median.toFixed(2), every_days: Math.round(gap), basis: "observed" };
}

/**
 * An offer whose window opens with the first direct deposit (`starts: first_deposit`) counts a
 * paycheck that landed up to this many days before the day recorded as its start: that day is
 * often the day after the paycheck was seen. The recorded dates (deadline, keep-open day) stay
 * as recorded, so every page and the planner keep one set of dates.
 */
const FIRST_DEPOSIT_SLACK_DAYS = 7;

/** Each recorded bonus with what its account shows since it started, for the agent's follow-ups. */
export type ClaimProgress = BonusClaim & {
  deposited?: string;
  first_deposit_on?: string | null;
  paid_seen?: string | null;
  hint?: PayoutHint | null;
};

export async function readBonusProgress(
  db: AgentDb,
  catalog?: BonusCatalog,
): Promise<ClaimProgress[]> {
  const claims = await readBonusClaims(db);
  const progress = await readProgress(db, claims, catalog, true);
  return claims.map((c) => {
    const p = progress.get(c.offer_id);
    return p
      ? {
          ...c,
          deposited: p.deposited,
          first_deposit_on: p.first_deposit_on,
          paid_seen: p.paid,
          hint: p.hint ?? null,
        }
      : c;
  });
}

/** A credit within this much of a tier's amount, or a balance rise this close above it, looks like it. */
const CREDIT_SLACK = "1.00";
/** A balance rise may carry a little interest on top of the bonus. */
const RISE_SLACK = "25.00";
/** A transaction this many days either side of a balance rise explains it. */
const RISE_TX_DAYS = 3;

async function readProgress(
  db: AgentDb,
  claims: BonusClaim[],
  catalog: BonusCatalog | undefined,
  hints: boolean,
) {
  const progress = new Map<string, BonusProgress>();
  for (const c of claims) {
    if (!c.started_on) continue;
    const offer = catalog?.offers.find((o) => o.id === c.offer_id);
    const req = offer?.requirement;
    const fromFirst = req?.starts === "first_deposit";
    let row: BonusProgress = { deposited: "0.00", deposits: 0, paid: null, first_deposit_on: null };
    if (c.account_id) {
      // Counted from the start, or from the first paycheck for an offer that starts with it.
      const { rows } = await db.query<BonusProgress>(
        `with first as (
           select min(t.date) as day from transaction t
           where $4 and t.account_id = $1 and t.removed_at is null and not t.pending
             and t.amount < 0 and ${PAYCHECK_SQL} and t.date >= $2::date - $3::int
         )
         select coalesce(sum(-t.amount) filter (where ${PAYCHECK_SQL}), 0)::numeric(19,2)::text
             as deposited,
           (count(*) filter (where ${PAYCHECK_SQL}))::int as deposits,
           null as paid,
           to_char((select day from first), 'YYYY-MM-DD') as first_deposit_on
         from transaction t
         where t.account_id = $1 and t.removed_at is null and not t.pending and t.amount < 0
           and t.date >= least($2::date, coalesce((select day from first), $2::date))`,
        [c.account_id, c.started_on, FIRST_DEPOSIT_SLACK_DAYS, fromFirst],
      );
      if (rows[0]) row = rows[0];
    }
    // Only a bonus still on its way can show up paid.
    const seen =
      c.state === "started" || c.state === "met"
        ? await readPayout(
            db,
            c,
            offer,
            // Accounts another live bonus is followed on; a finished one's account is fair game.
            claims.flatMap((o) =>
              o !== c && o.account_id && (o.state === "started" || o.state === "met")
                ? [o.account_id]
                : [],
            ),
            hints,
          )
        : { paid: null, hint: null };
    if (!c.account_id && !seen.paid && !seen.hint) continue;
    progress.set(c.offer_id, { ...row, paid: seen.paid, hint: seen.hint });
  }
  return progress;
}

/**
 * Whether the bonus shows as paid. A card bonus is looked for on the card alone. A bank or
 * brokerage bonus is looked for on every account of that kind at the provider (a bank often pays
 * it into the checking account beside the one the paycheck goes to), leaving out accounts another
 * bonus is followed on: a credit named as a bonus, else, for a bank, a hint for the agent to
 * confirm (a credit of about a tier's amount that isn't a paycheck or a transfer, or a balance
 * that rose by about that much with no transaction of that size beside it: balances are the
 * only sign some links give). Only what happened after the claim was last recorded counts as a
 * hint, so a hint the agent already looked into doesn't come back.
 */
async function readPayout(
  db: AgentDb,
  c: BonusClaim,
  offer: BonusOffer | undefined,
  others: string[],
  hints: boolean,
): Promise<{ paid: string | null; hint: PayoutHint | null }> {
  const fragments =
    offer?.kind === "card"
      ? []
      : (offer?.institutions ?? []).map((i) => `%${i.replace(/[%_\\]/g, "")}%`);
  const types = offer?.kind === "brokerage" ? ["depository", "investment"] : ["depository"];
  const accounts = `select a.id, a.name, a.type from account a join item i on i.id = a.item_id
     where a.id = $1::uuid or (lower(coalesce(i.institution_name, '')) like any($2::text[])
       and a.type = any($4::text[]) and not a.id = any($5::uuid[]))`;
  const args = [c.account_id, fragments, c.started_on, types, others];
  const { rows: named } = await db.query<{ paid: string | null }>(
    `select (max(-t.amount))::numeric(19,2)::text as paid
     from transaction t join (${accounts}) a on a.id = t.account_id
     where t.removed_at is null and not t.pending and t.amount < 0 and t.date >= $3::date
       and (t.name ~* $6 or t.merchant_name ~* $6)`,
    [...args, PAYOUT_NAME],
  );
  const paid = named[0]?.paid ?? null;
  const tiers = (offer?.bonus ?? []).map((t) => new Big(t.amount));
  if (paid || !hints || !tiers.length || offer?.kind !== "bank") return { paid, hint: null };
  // Hints start after the claim was last recorded (and never before it started).
  const since = c.updated_on && c.updated_on > (c.started_on ?? "") ? c.updated_on : c.started_on;
  const hintArgs = [...args, since];
  const near = (amount: string, slack: string, above: boolean) =>
    tiers.some((t) => {
      const d = new Big(amount).minus(t);
      return above ? d.gte(new Big(CREDIT_SLACK).neg()) && d.lte(slack) : d.abs().lte(slack);
    });
  // A credit of about a tier's amount that isn't a paycheck or a transfer: named some other way.
  const { rows: credits } = await db.query<PayoutHint>(
    `select 'credit' as how, (-t.amount)::numeric(19,2)::text as amount,
       to_char(t.date, 'YYYY-MM-DD') as "on", a.name as account_name
     from transaction t join (${accounts}) a on a.id = t.account_id
     where t.removed_at is null and not t.pending and t.amount < 0
       and t.date >= $3::date and t.date > $6::date
       and not coalesce(${PAYCHECK_SQL}, false)
       and coalesce(t.category_primary, '') not in ('TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS')
       and -t.amount <= $7::numeric
     order by t.date desc`,
    [...hintArgs, BigMax(tiers).plus(RISE_SLACK).toFixed(2)],
  );
  const credit = credits.find((r) => near(r.amount, CREDIT_SLACK, false));
  if (credit) return { paid: null, hint: credit };
  // A bank account's balance that rose by about a tier's amount between two readings, with no
  // transaction of that size beside it.
  const { rows: rises } = await db.query<PayoutHint>(
    `select 'balance' as how, (s.current - s.prev)::numeric(19,2)::text as amount,
       to_char(s.as_of at time zone 'UTC', 'YYYY-MM-DD') as "on", s.name as account_name
     from (
       select b.account_id, a.name, b.as_of, b.current,
         lag(b.current) over (partition by b.account_id order by b.as_of) as prev
       from balance_snapshot b join (${accounts}) a on a.id = b.account_id
       where b.as_of >= greatest($3::date, $6::date) - 1
     ) s
     where s.prev is not null and s.current > s.prev
       and (s.as_of at time zone 'UTC')::date > $6::date
       and s.current - s.prev <= $7::numeric
       and not exists (
         select 1 from transaction t
         where t.account_id = s.account_id and t.removed_at is null
           and t.date between (s.as_of at time zone 'UTC')::date - ${RISE_TX_DAYS}
             and (s.as_of at time zone 'UTC')::date + ${RISE_TX_DAYS}
           and abs(abs(t.amount) - (s.current - s.prev)) <= ${RISE_SLACK}
       )
     order by s.as_of desc`,
    [...hintArgs, BigMax(tiers).plus(RISE_SLACK).toFixed(2)],
  );
  const rise = rises.find((r) => near(r.amount, RISE_SLACK, true));
  return { paid: null, hint: rise ?? null };
}

const BigMax = (xs: Big[]) => xs.reduce((m, x) => (x.gt(m) ? x : m), new Big(0));

export interface BonusDbFacts
  extends Pick<
    BonusFacts,
    | "country"
    | "home_state"
    | "tax_rate"
    | "investing_enabled"
    | "accounts"
    | "pay"
    | "claims"
    | "progress"
  > {}

export async function readBonusFacts(
  db: AgentDb,
  today: string,
  catalog?: BonusCatalog,
): Promise<BonusDbFacts> {
  const region = await readAgentRegion(db);
  const [home, claims, plans] = await Promise.all([
    readHomeState(db, today),
    readBonusClaims(db),
    readWorkplacePlans(db),
  ]);
  const { rows: users } = await db.query<{ investing_enabled: boolean }>(
    "select investing_enabled from app_user limit 1",
  );
  const { rows: accounts } = await db.query<BonusFacts["accounts"][number]>(
    `select a.id::text as account_id, lower(i.institution_name) as institution, a.type, a.subtype,
       exists (
         select 1 from transaction t
         where t.account_id = a.id and t.removed_at is null and t.amount < 0
           and ${PAYCHECK_SQL} and t.date > $1::date - ${PAY_WINDOW_DAYS}
       ) as paychecks
     from account a join item i on i.id = a.item_id
     where i.status <> 'disconnected'`,
    [today],
  );
  const { rows: deposits } = await db.query<{ date: string; payee: string; amount: string }>(
    `select to_char(t.date, 'YYYY-MM-DD') as date,
       coalesce(nullif(t.merchant_name, ''), t.name, 'Paycheck') as payee,
       (-t.amount)::text as amount
     from transaction t join account a on a.id = t.account_id
     where t.removed_at is null and not t.pending and t.amount < 0 and a.type = 'depository'
       and ${PAYCHECK_SQL}
       and t.date > $1::date - ${PAY_WINDOW_DAYS} and t.date <= $1::date
     order by t.date`,
    [today],
  );
  let pay = payFrom(deposits);
  const salaryPlan = plans.find((p) => p.facts.pay?.salary);
  if (!pay && salaryPlan) {
    // Take-home is roughly 60% of gross once taxes and a typical 401(k) share are out.
    const per = new Big(salaryPlan.facts.pay.salary)
      .div(salaryPlan.facts.pay.paychecks_per_year)
      .times("0.6");
    pay = {
      paycheck: per.toFixed(2),
      every_days: Math.round(365 / salaryPlan.facts.pay.paychecks_per_year),
      basis: "workplace",
    };
  }
  // The coming paydays: the recorded workplace schedule first, else the deposits' rhythm.
  const schedule = plans.find((p) => p.facts.pay?.paychecks_per_year);
  const upcoming =
    (schedule ? workplacePaydays(schedule.facts.pay, today, 12) : null) ??
    depositPaydays(deposits, today, 12);
  if (pay && upcoming?.length) pay = { ...pay, paydays: upcoming };
  const rates = plans.map((p) => new Big(p.facts.marginal_tax_rate));
  const rate = rates.reduce<Big | null>((a, b) => (a?.gte(b) ? a : b), null);

  // The detection pass needs paychecks and a named payout, not the agent's hints.
  const progress = await readProgress(db, claims, catalog, false);

  return {
    country: region.country,
    home_state: home,
    tax_rate: rate
      ? { rate: rate.toFixed(), assumed: false }
      : { rate: ASSUMED_TAX_RATE, assumed: true },
    investing_enabled: users[0]?.investing_enabled === true,
    accounts,
    pay,
    claims,
    progress,
  };
}

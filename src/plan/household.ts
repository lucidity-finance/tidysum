import Big from "big.js";
import { payFrom } from "../bonuses/facts.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { cashAccounts, cashPosition, spendable } from "../policy/cash.js";
import type { Policy } from "../policy/policy.js";
import { readSnapshot, type Snapshot } from "../policy/snapshot.js";
import { loadActivePolicy } from "../policy/store.js";
import { PAYCHECK_SQL } from "../spending/paychecks.js";
import { addDays, type PlanHousehold, type PlanItem } from "./arbitrate.js";

// The household, read once for the planner (decision 0030): every institution the owner banks
// with (balance-only connections like a bank Plaid shows no transactions for count too), the cards
// they hold, what each bank account can give, the paycheck, and the bonuses already under way.
// The Cash page's numbers come from the same cash position (src/policy/cash.ts), so a suggestion
// can't reach for dollars the pages say are the buffer.

const ZERO = new Big(0);
const money = (b: Big) => b.toFixed(2);

export interface CashRoom {
  account_id: string;
  name: string;
  /** Spendable today. */
  spendable: string;
  /** What the account keeps on purpose (account.keep). */
  keep: string;
  /** What it can give to another bank account: spendable, less what it keeps. */
  free: string;
  /** What it can give out of the bank: less its share of the buffer too. */
  room: string;
}

/**
 * What each cash account can give without going under the buffer or what it keeps. What an
 * account keeps on purpose is kept apart from the buffer (an owner who keeps money for checks
 * there doesn't pay bills from it); the whole buffer sits first in the accounts the bills are paid
 * from, then in those that keep nothing set, largest first. With no buffer, an
 * account can give what is above what it keeps.
 */
export function cashRooms(
  policy: Policy,
  snapshot: Snapshot,
  keeps: Map<string, string | null>,
): CashRoom[] {
  const accounts = cashAccounts(policy, snapshot);
  const buffer = cashPosition(policy, snapshot).buffer ?? ZERO;
  const keepOf = (id: string) => new Big(keeps.get(id) ?? 0);
  const rows = accounts.map((a) => {
    const s = spendable(a);
    const keep = keepOf(a.id);
    const free = s.minus(keep);
    const f = free.gt(0) ? free : ZERO;
    return { a, s, keep, free: f, room: f };
  });
  let left = buffer;
  // The bills are paid from these accounts next: the buffer is there for them, so it sits there.
  const billsFrom = new Map<string, Big>();
  for (const b of snapshot.bills ?? []) {
    if (b.account_id)
      billsFrom.set(b.account_id, (billsFrom.get(b.account_id) ?? ZERO).plus(b.amount));
  }
  const paysBills = (id: string) => billsFrom.get(id) ?? ZERO;
  const order = [...rows].sort(
    (x, y) =>
      paysBills(y.a.id).cmp(paysBills(x.a.id)) ||
      Number(x.keep.gt(0)) - Number(y.keep.gt(0)) ||
      y.room.cmp(x.room),
  );
  for (const r of order) {
    if (left.lte(0)) break;
    const part = left.lt(r.room) ? left : r.room;
    r.room = r.room.minus(part);
    left = left.minus(part);
  }
  return rows.map((r) => ({
    account_id: r.a.id,
    name: r.a.name,
    spendable: money(r.s),
    keep: money(r.keep),
    free: money(r.free),
    room: money(r.room),
  }));
}

export async function readKeeps(db: AgentDb): Promise<Map<string, string | null>> {
  const { rows } = await db.query<{ id: string; keep: string | null }>(
    "select id::text as id, keep::numeric(19,2)::text as keep from account",
  );
  return new Map(rows.map((r) => [r.id, r.keep]));
}

export interface Household extends PlanHousehold {
  as_of: string;
  /** Bonuses the owner is going for: they keep the paychecks they need. */
  under_way: PlanItem[];
}

/** Reads the household for the planner. `card_ids`: the cards detection identified. */
export async function readHousehold(
  db: AgentDb,
  today: string,
  card_ids: string[],
): Promise<Household> {
  const { rows: accounts } = await db.query<{ institution: string | null }>(
    `select distinct lower(i.institution_name) as institution
     from account a join item i on i.id = a.item_id
     where i.status <> 'disconnected' and i.institution_name is not null`,
  );
  const { rows: policies } = await db.query("select 1 from policy_version limit 1");
  let cash: CashRoom[] = [];
  if (policies.length > 0) {
    const policy = (await loadActivePolicy(db)).policy;
    const snapshot = await readSnapshot(db, today);
    cash = cashRooms(policy, snapshot, await readKeeps(db));
  }
  const { rows: deposits } = await db.query<{ date: string; payee: string; amount: string }>(
    `select to_char(t.date, 'YYYY-MM-DD') as date,
       coalesce(nullif(t.merchant_name, ''), t.name, 'Paycheck') as payee,
       (-t.amount)::text as amount
     from transaction t join account a on a.id = t.account_id
     where t.removed_at is null and not t.pending and t.amount < 0 and a.type = 'depository'
       and ${PAYCHECK_SQL}
       and t.date > $1::date - 120 and t.date <= $1::date
     order by t.date`,
    [today],
  );
  const pay = payFrom(deposits);
  // A bonus under way keeps the paychecks it still needs until its deadline: nothing else may
  // take part of them (a split could leave it short).
  const { rows: claims } = await db.query<{
    offer_id: string;
    deadline_on: string | null;
    note: string | null;
  }>(
    `select offer_id, to_char(deadline_on, 'YYYY-MM-DD') as deadline_on, note
     from bonus_claim where state = 'started' and (deadline_on is null or deadline_on >= $1::date)`,
    [today],
  );
  return {
    as_of: today,
    institutions: accounts.flatMap((a) => (a.institution ? [a.institution] : [])),
    card_ids,
    cash: cash.map((c) => ({
      account_id: c.account_id,
      name: c.name,
      room: c.room,
      free: c.free,
    })),
    paycheck: pay?.paycheck ?? null,
    under_way: claims.map((c) => ({
      key: `welcome_bonus:${c.offer_id}`,
      label: "The sign-up bonus you're already earning",
      value: "0",
      committed: true,
      claims: [
        {
          kind: "paycheck",
          amount: null,
          from: today,
          until: c.deadline_on ?? addDays(today, 60),
          to: c.offer_id,
        },
      ],
    })),
  };
}

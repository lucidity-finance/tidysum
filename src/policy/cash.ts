import Big from "big.js";
import { billsUntilPayday } from "./bills.js";
import type { Policy } from "./policy.js";
import type { Snapshot, SnapshotAccount, SnapshotLiability } from "./snapshot.js";

// The owner's cash, worked out once: which accounts are cash, what they hold today and on
// average, the buffer the policy keeps, and how much sits above it. The Cash page, the policy
// checks, the spare-cash finding and the investment mix all read it from here, so they never
// disagree about the same dollars (decision 0021).
//
// Money above the buffer is counted the careful way: only what is above it both today and on
// average over the last 90 days. A paycheck that landed yesterday is about to pay bills, and a
// balance that averaged high but was just spent isn't there to move. Money short of the buffer is
// counted the same way round: short both today and on average.
//
// A "bills until payday" buffer (decision 0028) already holds the bills a fresh paycheck is about
// to pay, dated, so it is measured against today's balance alone: the average would hold back a
// paycheck's leftover for months, which is what that buffer is chosen to avoid.

export const CASH_SUBTYPES = new Set(["checking", "savings", "money market", "cash management"]);

const money = (b: Big) => b.toFixed(2);
const big = (s: string | null | undefined) => new Big(s ?? 0);
const ZERO = new Big(0);
const min = (a: Big, b: Big) => (a.lt(b) ? a : b);
const max = (a: Big, b: Big) => (a.gt(b) ? a : b);

export function cashAccounts(policy: Policy, snapshot: Snapshot): SnapshotAccount[] {
  const ids = policy.cash.account_ids;
  return snapshot.accounts.filter((a) =>
    ids ? ids.includes(a.id) : a.type === "depository" && CASH_SUBTYPES.has(a.subtype ?? ""),
  );
}

/**
 * Spendable cash: the lower of current and available. Available already nets out pending debits,
 * but some banks (Chase) fold an overdraft line or uncleared holds into it, which can push it
 * above the money actually in the account.
 */
export function spendable(a: SnapshotAccount): Big {
  if (a.available === null) return big(a.current);
  if (a.current === null) return big(a.available);
  return min(big(a.available), big(a.current));
}

/** The account's usual balance: its 90-day average, or what it holds today when that's unknown. */
function usual(a: SnapshotAccount): Big {
  return a.average_balance != null ? big(a.average_balance) : spendable(a);
}

export interface CashPosition {
  accounts: {
    id: string;
    name: string;
    spendable: string;
    /** The 90-day average balance, when known. */
    average: string | null;
    as_of: string | null;
  }[];
  /** Spendable today across the cash accounts. */
  liquid: Big;
  /** The usual balance: each account's 90-day average where known, else today's. */
  steady: Big;
  /** null when months_of_spending is set but there is no spending history to average. */
  buffer: Big | null;
  bufferBasis: Record<string, unknown>;
  /** Measured against today's balance alone (a bills-until-payday buffer), not the average too. */
  todayOnly: boolean;
  /** Above the buffer both today and on average; zero without a buffer. */
  aboveBuffer: Big;
  /** Short of the buffer both today and on average; zero without a buffer. */
  shortOfBuffer: Big;
}

/**
 * Debt worth paying off early: loans with a balance (a mortgage only when `withMortgage`) and
 * cards that charged interest in the last year. A card paid in full each month has a balance
 * too, but early payments on it save nothing.
 */
export function payableDebts(snapshot: Snapshot, withMortgage = true): SnapshotLiability[] {
  return snapshot.liabilities.filter(
    (l) =>
      big(l.current_balance).gt(0) &&
      (withMortgage || l.kind !== "mortgage") &&
      (l.kind !== "credit" || big(l.interest_charged_365d).gt(0)),
  );
}

/** Consumer debt, the kind "Debt-free first" clears before anything else: all of it but the house. */
export const consumerDebts = (snapshot: Snapshot) => payableDebts(snapshot, false);

function theBuffer(
  policy: Policy,
  snapshot: Snapshot,
): { buffer: Big | null; bufferBasis: Record<string, unknown> } {
  const starter = policy.cash.buffer_while_in_debt;
  const debts = starter ? consumerDebts(snapshot) : [];
  if (starter && debts.length > 0) {
    return {
      buffer: big(starter.amount),
      bufferBasis: {
        while_in_debt: starter.amount,
        debts: debts.map((d) => ({ account_id: d.account_id, kind: d.kind })),
      },
    };
  }
  const rule = policy.cash.buffer;
  if ("amount" in rule) return { buffer: big(rule.amount), bufferBasis: { fixed: rule.amount } };
  if ("bills_until_payday" in rule) {
    const due = billsUntilPayday({
      today: snapshot.today,
      bills: snapshot.bills ?? [],
      liabilities: snapshot.liabilities,
      pay: snapshot.pay,
      cashAccountIds: new Set(cashAccounts(policy, snapshot).map((a) => a.id)),
      payStatementInFull: policy.cards.pay_statement_in_full,
      ...(rule.late_days !== undefined ? { lateDays: rule.late_days } : {}),
      planned: snapshot.planned ?? [],
    });
    return {
      buffer: due.total.plus(rule.plus),
      bufferBasis: {
        bills_until_payday: {
          payday: due.payday,
          until: due.until,
          payday_basis: due.basis,
          plus: money(big(rule.plus)),
          late_days: rule.late_days ?? 0,
          bills_total: money(due.total),
          bills: due.bills,
        },
      },
    };
  }
  const months = snapshot.spending;
  if (months.length === 0) {
    return {
      buffer: null,
      bufferBasis: { months_of_spending: rule.months_of_spending, spending: [] },
    };
  }
  const average = months.reduce((sum, m) => sum.plus(m.outflow), ZERO).div(months.length);
  return {
    buffer: average.times(rule.months_of_spending),
    bufferBasis: {
      months_of_spending: rule.months_of_spending,
      spending: months,
      average_monthly_spending: money(average),
    },
  };
}

export function cashPosition(policy: Policy, snapshot: Snapshot): CashPosition {
  const accounts = cashAccounts(policy, snapshot);
  const liquid = accounts.reduce((sum, a) => sum.plus(spendable(a)), ZERO);
  const steady = accounts.reduce((sum, a) => sum.plus(usual(a)), ZERO);
  const { buffer, bufferBasis } = theBuffer(policy, snapshot);
  const todayOnly = "bills_until_payday" in bufferBasis;
  const above = buffer ? (todayOnly ? liquid : min(liquid, steady)).minus(buffer) : ZERO;
  const short = buffer ? buffer.minus(todayOnly ? liquid : max(liquid, steady)) : ZERO;
  return {
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      spendable: money(spendable(a)),
      average: a.average_balance != null ? money(big(a.average_balance)) : null,
      as_of: a.balance_as_of,
    })),
    liquid,
    steady,
    buffer,
    bufferBasis,
    todayOnly,
    aboveBuffer: above.gt(0) ? above : ZERO,
    shortOfBuffer: short.gt(0) ? short : ZERO,
  };
}

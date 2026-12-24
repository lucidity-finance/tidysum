import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { cashRooms, readKeeps } from "../plan/household.js";
import { cashPosition } from "../policy/cash.js";
import type { Policy } from "../policy/policy.js";
import type { Snapshot, SnapshotAccount, SnapshotHolding } from "../policy/snapshot.js";
import { backdoorConduit, readIraYears } from "../retirement/ira.js";
import { isIdleCash, pricedAccounts } from "./brokerage.js";
import type { SecurityCatalog } from "./securityCatalog.js";

// The cash the owner could invest today, and where it is (decision 0043): bank cash above the
// buffer, cash sitting in a brokerage account or an IRA, and funds that hold only cash. It says
// how much and where, never what to buy. The bank part is the same cash above the buffer the Cash
// page and the investment mix count (src/policy/cash.ts), less what already has a job.

export interface FreeCash {
  /** The account it sits in; null for bank cash, which can sit across several accounts. */
  account_id: string | null;
  name: string;
  institution: string | null;
  amount: string;
  /**
   * bank: above the buffer, one transfer away from a brokerage. cash: in the brokerage account,
   * ready to use. cash_fund: in a fund that holds only cash, which is sold first.
   */
  kind: "bank" | "cash" | "cash_fund";
  /** The cash fund's ticker. */
  fund: string | null;
}

export interface FreeToInvest {
  total: string;
  currency: string;
  /** Biggest first. */
  places: FreeCash[];
}

const ZERO = new Big(0);

/** A few cents left behind aren't money to invest. */
const MIN_PLACE = new Big(1);

/** Cash the owner can use at once, or a fund holding nothing but cash; null for anything else. */
function cashKind(h: SnapshotHolding, catalog?: SecurityCatalog): "cash" | "cash_fund" | null {
  if (isIdleCash(h)) return "cash";
  // A money market fund a brokerage keeps its cash in (VMFXX, SPAXX) is spent like cash.
  if (h.security_type === "cash" || h.is_cash_equivalent) return "cash";
  const ticker = h.ticker_symbol?.toUpperCase();
  const mix = ticker ? catalog?.securities.find((s) => s.ticker === ticker)?.mix : undefined;
  return mix?.cash && new Big(mix.cash).eq(1) ? "cash_fund" : null;
}

export function freeToInvest(
  policy: Policy,
  snapshot: Snapshot,
  catalog: SecurityCatalog | undefined,
  opts: {
    /** Workplace plans invest by their own elections: their cash isn't the owner's to place. */
    planAccountIds?: string[];
    /** Accounts whose cash is on its way somewhere (a backdoor Roth's traditional IRA). */
    skip?: (a: SnapshotAccount) => boolean;
    /** Bank cash above the buffer that already has a job, or "all" when a debt claims it. */
    bankClaimed?: Big | "all";
    /** What each bank account keeps on purpose (account.keep), apart from the buffer. */
    keeps?: Map<string, string | null>;
  } = {},
): FreeToInvest {
  const places: FreeCash[] = [];
  // The same cash the spare-cash move takes: above the buffer, less what accounts keep.
  const room = cashRooms(policy, snapshot, opts.keeps ?? new Map()).reduce(
    (s, r) => s.plus(r.room),
    ZERO,
  );
  const position = cashPosition(policy, snapshot).aboveBuffer;
  const above = room.lt(position) ? room : position;
  const bank = opts.bankClaimed === "all" ? ZERO : above.minus(opts.bankClaimed ?? 0);
  if (bank.gte(MIN_PLACE)) {
    places.push({
      account_id: null,
      name: "Bank cash above your buffer",
      institution: null,
      amount: bank.toFixed(2),
      kind: "bank",
      fund: null,
    });
  }
  for (const a of pricedAccounts({ snapshot, planAccountIds: opts.planAccountIds ?? [] })) {
    if (opts.skip?.(a)) continue;
    const found = new Map<string, FreeCash & { value: Big }>();
    for (const h of snapshot.holdings) {
      if (h.account_id !== a.id || h.plan_fund) continue;
      const kind = cashKind(h, catalog);
      if (!kind) continue;
      const fund = kind === "cash_fund" ? (h.ticker_symbol?.toUpperCase() ?? null) : null;
      const key = `${kind}:${fund ?? ""}`;
      found.set(key, {
        account_id: a.id,
        name: a.name,
        institution: a.institution_name ?? null,
        amount: "",
        kind,
        fund,
        value: (found.get(key)?.value ?? ZERO).plus(h.institution_value),
      });
    }
    // Cash owed to the broker (a margin loan) isn't cash to invest, and selling a cash fund in the
    // same account pays it back first.
    let owed = [...found.values()].reduce((s, p) => (p.value.lt(0) ? s.minus(p.value) : s), ZERO);
    for (const { value, ...place } of found.values()) {
      if (value.lte(0)) continue;
      const left = value.gt(owed) ? value.minus(owed) : ZERO;
      owed = owed.minus(value.minus(left));
      if (left.gte(MIN_PLACE)) places.push({ ...place, amount: left.toFixed(2) });
    }
  }
  places.sort((x, y) => new Big(y.amount).cmp(x.amount));
  return {
    total: places.reduce((s, p) => s.plus(p.amount), ZERO).toFixed(2),
    currency: snapshot.currency ?? "USD",
    places,
  };
}

/** `freeToInvest` for the session user, less the bank cash an open finding already claims. */
export async function readFreeToInvest(
  db: AgentDb,
  policy: Policy,
  snapshot: Snapshot,
  catalog: SecurityCatalog | undefined,
): Promise<FreeToInvest> {
  const { rows: plans } = await db.query<{ account_id: string }>(
    "select account_id from workplace_plan",
  );
  const { rows: claims } = await db.query<{
    detector: string;
    now: string | null;
    traditional: string | null;
  }>(
    `select detector, inputs->>'available_now' as now,
            inputs->'traditional_account'->>'id' as traditional
     from misallocation
     where state = 'open' and detector in ('extra_payment', 'roth_ira')`,
  );
  const planAccountIds = plans.map((p) => p.account_id);
  // Money put in a traditional IRA for a backdoor Roth is converted as cash, not invested there:
  // the same accounts the idle-cash finding leaves alone (withoutBackdoorCash).
  const backdoor = new Set(claims.flatMap((c) => c.traditional ?? []));
  const conduit = backdoorConduit({
    today: snapshot.today,
    accounts: snapshot.accounts,
    holdings: snapshot.holdings,
    planAccountIds,
    years: await readIraYears(db),
  });
  if (conduit) backdoor.add(conduit);
  return freeToInvest(policy, snapshot, catalog, {
    planAccountIds,
    keeps: await readKeeps(db),
    skip: (a) => backdoor.has(a.id),
    bankClaimed: claims.some((c) => c.detector === "extra_payment")
      ? "all"
      : claims.reduce((s, c) => s.plus(c.now ?? 0), ZERO),
  });
}

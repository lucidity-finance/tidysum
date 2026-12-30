import Big from "big.js";
import type { Comparison } from "../products/compare.js";
import { productLabel } from "../products/compare.js";

// The Cash page's one plan (decision 0030): every move the open suggestions make with the bank
// cash, as From, To, amount and why, and what stays in each account. It is read from the same
// open findings the Actions page shows, after the planner held back what doesn't fit, so it can't
// promise the same dollars twice. The page links to those actions instead of listing the moves.

export interface CashPlanMove {
  /** The finding the move belongs to: its action is the one to approve. */
  finding_key: string;
  from_id: string;
  from: string;
  from_institution: string | null;
  to: string;
  amount: string;
  why: string;
  /** What the move adds a year, when it is priced on its own (shared by a finding's rows). */
  annual_gain: string | null;
  /** A move to another bank: the money stays bank cash, and can still be the buffer. */
  within_bank?: boolean;
}

export interface CashPlanStay {
  account_id: string;
  name: string;
  institution: string | null;
  amount: string;
  /** What the account keeps on purpose (checks, Zelle), when it does. */
  keep: string | null;
}

export interface CashPlan {
  moves: CashPlanMove[];
  stays: CashPlanStay[];
}

/** An open finding as the plan reads it. */
export interface PlanSource {
  key: string;
  detector: string;
  action: string;
  annual_cost: string;
  account_ids: string[];
  inputs: Record<string, unknown>;
}

const money = (b: Big) => b.toFixed(2);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const ref = (v: unknown) => {
  const r = v as { id?: unknown; name?: unknown } | null | undefined;
  return r && typeof r.id === "string" ? { id: r.id, name: str(r.name) ?? "your account" } : null;
};

/** The Roth IRA contributions an open finding takes from each bank account now. */
export function rothTakes(findings: PlanSource[]): Map<string, Big> {
  const out = new Map<string, Big>();
  for (const f of findings) {
    if (f.detector !== "roth_ira" || f.inputs.kind === "convert") continue;
    const from = ref(f.inputs.from_account);
    const now = str(f.inputs.available_now);
    if (!from || !now || new Big(now).lte(0)) continue;
    out.set(from.id, (out.get(from.id) ?? new Big(0)).plus(now));
  }
  return out;
}

/** The plan over the comparison the Cash page shows (already less every move below). */
export function cashPlan(comparison: Comparison, findings: PlanSource[]): CashPlan {
  const moves: CashPlanMove[] = [];
  const byId = new Map(comparison.accounts.map((a) => [a.account_id, a]));
  const name = (id: string, fallback: string) => byId.get(id)?.account_name ?? fallback;
  const inst = (id: string) => byId.get(id)?.institution_name ?? null;
  for (const f of findings) {
    const i = f.inputs;
    if (f.detector === "roth_ira" && i.kind !== "convert") {
      const from = ref(i.from_account);
      const now = str(i.available_now);
      if (!from || !now || new Big(now).lte(0)) continue;
      const to = ref(i.traditional_account) ?? ref(i.roth_account);
      moves.push({
        finding_key: f.key,
        from_id: from.id,
        from: name(from.id, from.name),
        from_institution: inst(from.id),
        to: to?.name ?? "your IRA",
        amount: money(new Big(now)),
        why: f.action,
        // Its value is tax-free growth over the years, not interest this cash earns.
        annual_gain: null,
      });
    }
    if (f.detector === "spare_cash") {
      const from = Array.isArray(i.from)
        ? (i.from as { account_id?: unknown; name?: unknown; amount?: unknown }[])
        : [];
      const to = (i.to as { name?: unknown } | null)?.name;
      from.forEach((x, n) => {
        const id = str(x.account_id);
        const amount = str(x.amount);
        if (!id || !amount) return;
        moves.push({
          finding_key: f.key,
          from_id: id,
          from: name(id, str(x.name) ?? "your bank"),
          from_institution: inst(id),
          to: str(to) ?? "your brokerage",
          amount: money(new Big(amount)),
          why: f.inputs.own_picks
            ? "Cash above your buffer, free to invest in what you pick"
            : "Cash above your buffer, to be invested",
          annual_gain: n === 0 ? f.annual_cost : null,
        });
      });
    }
  }
  // A better-rate bank move is for what is left once the moves above are made.
  const leaving = (id: string) =>
    moves.filter((m) => m.from_id === id).reduce((s, m) => s.plus(m.amount), new Big(0));
  for (const f of findings) {
    if (f.detector !== "deposit_rate") continue;
    const a = byId.get(f.account_ids[0] ?? "");
    const best = a?.alternatives[0];
    if (!a || !best || new Big(best.annual_gain).lte(0)) continue;
    const left = new Big(a.today).minus(a.keep ?? 0).minus(leaving(a.account_id));
    if (left.lte(0)) continue;
    const label = productLabel(best.provider, best.name);
    moves.push({
      finding_key: f.key,
      from_id: a.account_id,
      from: a.account_name,
      from_institution: a.institution_name,
      to: label,
      amount: money(left),
      why: `It pays ${best.apy}% there instead of ${a.current.effective_apy}%`,
      annual_gain: best.annual_gain,
      within_bank: true,
    });
  }
  const stays = comparison.accounts
    .filter((a) => !a.skipped && new Big(a.today).gt(0))
    .map((a) => {
      const out = moves.filter((m) => m.from_id === a.account_id);
      const left = new Big(a.today).minus(out.reduce((s, m) => s.plus(m.amount), new Big(0)));
      return {
        account_id: a.account_id,
        name: a.account_name,
        institution: a.institution_name,
        amount: money(left.gt(0) ? left : new Big(0)),
        keep: a.keep ?? null,
      };
    })
    .filter((s) => new Big(s.amount).gt(0));
  return { moves, stays };
}

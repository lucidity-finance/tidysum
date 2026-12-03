import Big from "big.js";
import type { Misallocation } from "../misallocation/detect.js";
import { formatMoney } from "../region.js";
import type { Recurring, SpendingReport } from "./spending.js";

// Decision 0018: repeating charges that cost more than they need to, priced per year. A price
// that went up and a service paid from two accounts are found in the transactions alone. Whether
// a subscription is still worth it is a judgment, so the owner's agent makes it in its daily
// check-in (review_recurring); one it says to cancel or get cheaper becomes a finding here, and
// the owner approves the action or says no. Every one carries out on the provider's own site.

/** Inputs every spending finding carries, for its action's steps and the Spending page. */
export interface RecurringInputs {
  merchant: string;
  /** What the amounts are in. */
  currency: string;
  payee: string;
  kind: Recurring["kind"];
  cadence: Recurring["cadence"];
  amount: string;
  yearly: string;
  accounts: Recurring["accounts"];
  last_date: string;
}

export interface PriceIncreaseInputs extends RecurringInputs {
  from: string;
  to: string;
  since: string;
}

export interface DuplicateInputs extends RecurringInputs {
  /** The copy to keep: the dearest, as the fullest plan. The rest are cancelled. */
  keep: Recurring["accounts"][number];
  cancel: Recurring["accounts"];
}

export interface ReviewInputs extends RecurringInputs {
  verdict: "cancel" | "cheaper";
  reason: string;
  annual_saving: string | null;
  reviewed_at: string;
}

function inputsOf(r: Recurring, currency: string): RecurringInputs {
  return {
    merchant: r.key,
    currency,
    payee: r.payee,
    kind: r.kind,
    cadence: r.cadence,
    amount: r.amount,
    yearly: r.yearly,
    accounts: r.accounts,
    last_date: r.last_date,
  };
}

export function spendingFindings(report: SpendingReport): Misallocation[] {
  const out: Misallocation[] = [];
  const fmt = (s: string) => formatMoney(s, report.currency);
  // A charge's price to the cent ("$12.99"), a yearly sum in whole units.
  const price = (s: string) =>
    new Big(s).lt(100)
      ? `${formatMoney("0", report.currency).replace(/0$/, "")}${new Big(s).toFixed(2)}`
      : fmt(s);
  for (const r of report.recurring) {
    const ids = r.accounts.map((a) => a.id);
    const base = { category: "spending" as const, currency: report.currency, product_id: null };
    const verdict = r.review?.verdict;
    if (verdict === "cancel") {
      out.push({
        ...base,
        key: `recurring_cancel:${r.key}`,
        detector: "recurring_cancel",
        summary: `${r.payee} costs ${fmt(r.yearly)} a year, and your agent thinks you could do without it.`,
        annual_cost: r.yearly,
        account_ids: ids,
        action: `Cancel ${r.payee}.`,
        inputs: {
          ...inputsOf(r, report.currency),
          verdict,
          reason: r.review?.reason ?? "",
          annual_saving: null,
          reviewed_at: r.review?.reviewed_at ?? "",
        } satisfies ReviewInputs,
      });
      // Cancelling it fixes whatever else is wrong with it.
      continue;
    }
    if (verdict === "cheaper" && r.review?.annual_saving) {
      const saving = Big(r.review.annual_saving).gt(r.yearly) ? r.yearly : r.review.annual_saving;
      out.push({
        ...base,
        key: `recurring_cheaper:${r.key}`,
        detector: "recurring_cheaper",
        summary: `${r.payee} costs ${fmt(r.yearly)} a year; a cheaper plan or a lower price could save about ${fmt(saving)}.`,
        annual_cost: new Big(saving).toFixed(2),
        account_ids: ids,
        action: `Get ${r.payee} cheaper: ask for a lower price, or move to a cheaper plan.`,
        inputs: {
          ...inputsOf(r, report.currency),
          verdict,
          reason: r.review.reason,
          annual_saving: r.review.annual_saving,
          reviewed_at: r.review.reviewed_at,
        } satisfies ReviewInputs,
      });
    } else if (
      r.increase &&
      r.category !== "rent" &&
      !(verdict === "keep" && r.review && !r.review.stale)
    ) {
      // A rent rise comes with a lease, not a plan to change: the page shows it, nothing asks.
      // Nor when the agent looked at the new price and said it's still worth it.
      out.push({
        ...base,
        key: `price_increase:${r.key}`,
        detector: "price_increase",
        summary: `${r.payee} went up from ${price(r.increase.from)} to ${price(r.increase.to)} ${per(r)}, ${fmt(r.increase.yearly)} more a year.`,
        annual_cost: r.increase.yearly,
        account_ids: ids,
        action: `Ask ${r.payee} for the old price back, or find a plan that costs no more.`,
        inputs: {
          ...inputsOf(r, report.currency),
          from: r.increase.from,
          to: r.increase.to,
          since: r.increase.since,
        } satisfies PriceIncreaseInputs,
      });
    }
    if (r.accounts.length > 1) {
      const [keep, ...cancel] = [...r.accounts].sort((a, b) => new Big(b.yearly).cmp(a.yearly));
      if (!keep) continue;
      const cost = cancel.reduce((s, a) => s.plus(a.yearly), new Big(0));
      out.push({
        ...base,
        key: `duplicate_recurring:${r.key}`,
        detector: "duplicate_recurring",
        summary: `${r.payee} is charged to ${r.accounts.length} accounts, ${fmt(cost.toFixed(2))} a year for the extra ${cancel.length === 1 ? "copy" : "copies"}.`,
        annual_cost: cost.toFixed(2),
        account_ids: ids,
        action: `Keep ${r.payee} on ${keep.name} and cancel the ${cancel.length === 1 ? "one" : "ones"} on ${cancel.map((a) => a.name).join(" and ")}.`,
        inputs: { ...inputsOf(r, report.currency), keep, cancel } satisfies DuplicateInputs,
      });
    }
  }
  return out;
}

function per(r: Pick<Recurring, "cadence">): string {
  return r.cadence === "monthly" ? "a month" : r.cadence === "quarterly" ? "a quarter" : "a year";
}

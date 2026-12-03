import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { ReviewVerdict, SpendingReport } from "./spending.js";

/** A review's reason: one or two sentences the owner reads beside the charge. */
export const REASON_MAX = 500;

export type ReviewResult =
  | {
      saved: true;
      merchant: string;
      verdict: ReviewVerdict;
      annual_saving: string | null;
      /** What the owner sees next. */
      next: string;
    }
  | { saved: false; merchant: string; reason: string };

/** Repeating charges the agent hasn't reviewed, or whose price moved since it did. */
export function toReview(report: Pick<SpendingReport, "recurring">): string[] {
  return report.recurring.filter((r) => !r.review || r.review.stale).map((r) => r.key);
}

/**
 * The owner's agent says what a repeating charge is worth (decision 0018), as tidysum_proposer:
 * keep it, cancel it, or get it cheaper with what that saves a year. Row-level security limits
 * it to the owner's own rows and marks every review the agent's; a review the owner wrote is left
 * alone. Cancel and cheaper become findings, then actions the owner approves.
 */
export async function reviewRecurringAsAgent(
  proposer: AgentDb,
  report: Pick<SpendingReport, "recurring">,
  input: {
    merchant: string;
    verdict: ReviewVerdict;
    reason: string;
    annual_saving?: string | null;
  },
  source: string,
): Promise<ReviewResult> {
  const r = report.recurring.find((x) => x.key === input.merchant);
  const no = (reason: string): ReviewResult => ({ saved: false, merchant: input.merchant, reason });
  if (!r) {
    return no("No repeating charge with that key is still charging. get_spending lists them.");
  }
  const reason = input.reason.trim().replace(/\s+/g, " ").slice(0, REASON_MAX);
  if (!reason) return no("Say why, in a sentence the owner can read.");
  let saving: string | null = null;
  if (input.verdict === "cheaper") {
    if (!input.annual_saving || new Big(input.annual_saving).lte(0)) {
      return no(
        "A cheaper verdict needs annual_saving: what the lower price or plan saves a year.",
      );
    }
    if (new Big(input.annual_saving).gt(r.yearly)) {
      return no(`It only costs ${r.yearly} a year; to stop paying it all, say cancel.`);
    }
    saving = new Big(input.annual_saving).toFixed(2);
  }
  const { rowCount } = await proposer.query(
    `insert into recurring_review
       (user_id, merchant, verdict, reason, annual_saving, amount, reviewed_by, reviewed_at)
     values (tidysum_session_user(), $1, $2, $3, $4::numeric, $5::numeric, 'agent', now())
     on conflict (user_id, merchant) do update set
       verdict = excluded.verdict, reason = excluded.reason,
       annual_saving = excluded.annual_saving, amount = excluded.amount,
       reviewed_by = 'agent', reviewed_at = now()
     where recurring_review.reviewed_by = 'agent'`,
    [r.key, input.verdict, reason, saving, r.amount],
  );
  if (!rowCount) {
    return no("The owner reviewed this one themselves. Leave it as they said.");
  }
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'recurring.reviewed', null, $2)`,
    [
      source,
      { merchant: r.key, verdict: input.verdict, reason, annual_saving: saving, amount: r.amount },
    ],
  );
  return {
    saved: true,
    merchant: r.key,
    verdict: input.verdict,
    annual_saving: saving,
    next:
      input.verdict === "keep"
        ? "Nothing changes; it's marked as reviewed until its price moves."
        : "It becomes an action for the owner to approve on Tidysum's next refresh.",
  };
}

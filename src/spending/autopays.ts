import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, like } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ActionStep, auditEvent, policyVersion, proposal } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { approveProposal } from "../policy/proposals.js";
import { formatMoney } from "../region.js";
import {
  autopayOf,
  cadenceDays,
  merchantKey,
  type PayAccount,
  parseSwitchKey,
  type Recurring,
  readPaymentTxns,
  readSpendingTxns,
  type SpendingReport,
  SWITCH_PREFIX,
  switchKey,
} from "./spending.js";

// Autopays (decision 0021): every charge that repeats, and every payment that leaves a bank
// account on a schedule (a card's autopay, a loan, an investing transfer), with the account it's
// paid from. The owner picks another account for one on the Spending page: that pick is their
// yes, so it becomes an approved action at once, which their agent carries out on the payee's own
// site. The agent may suggest a move too (suggest_autopay_switch); that waits for the owner's yes
// like any other suggestion. A later sync confirms it: a charge came from the new account, or,
// once the agent finished, the charges stopped on the old one (some banks share no transactions).

const VALIDATION = { violations: [], warnings: [], numbers: {} };
/** Past the next charge's day by this much with nothing on the old account, it moved. */
const GRACE_DAYS = 15;
const DAY_MS = 86_400_000;

export type SwitchResult =
  | { ok: true; action_id: string | null; next: string }
  | { ok: false; reason: string };

/** "Chase Total Checking (••1234)": the account's own part of its name, its bank, its last digits. */
export function payLabel(
  a: Pick<PayAccount, "name" | "institution_name"> & { mask?: string | null },
) {
  const parts = a.name.split(/\s+-\s+/).filter((p) => !/^[*x•]+\d*$/i.test(p.trim()));
  const own = (parts.length > 1 ? parts[parts.length - 1] : parts[0])?.trim() || "account";
  const bank = (a.institution_name ?? "").split(/\s+-\s+/)[0]?.trim() ?? "";
  const first = bank.toLowerCase().split(" ")[0] ?? "";
  const named = bank && !own.toLowerCase().includes(first) ? `${bank} ${own}` : own;
  return a.mask ? `${named} (••${a.mask})` : named;
}

const per = (r: Pick<Recurring, "cadence">) =>
  r.cadence === "monthly" ? "a month" : r.cadence === "quarterly" ? "a quarter" : "a year";

/** Where it's paid from now, as a label: one account, or the first of several. */
function fromLabel(r: Recurring, accounts: PayAccount[]) {
  const a = r.accounts[0];
  if (!a) return "its current account";
  const known = accounts.find((x) => x.id === a.id);
  return payLabel({ name: a.name, institution_name: a.institution_name, mask: known?.mask });
}

/** Why a move can't happen, or null: a card can't pay a card, a loan or an investing transfer. */
export function cannotPay(r: Recurring, to: PayAccount): string | null {
  if (to.type === "credit" && (r.kind === "card_payment" || r.kind === "loan")) {
    return "A card can't pay a card or a loan; pick a bank account.";
  }
  if (to.type === "credit" && r.kind === "investing") {
    return "Investing transfers come from a bank account; pick one.";
  }
  if (to.type !== "credit" && to.type !== "depository") {
    return "Only a bank account or a card can pay it.";
  }
  return null;
}

/** The steps that move an autopay, done by the owner's agent on the payee's own site. */
export function switchSteps(r: Recurring, from: string, to: string, toType: string): ActionStep[] {
  const needs =
    toType === "credit"
      ? "Sign-in, and the card's number if the site asks for it"
      : "Sign-in, and the account and routing numbers if the site asks for them";
  const text =
    r.kind === "card_payment"
      ? `On the card's own site, set the autopay behind "${r.payee}" to pay from ${to} instead of ${from}`
      : r.kind === "investing"
        ? `At ${r.payee}, change the repeating transfer to come from ${to} instead of ${from}`
        : `At ${r.payee}, change how it's paid from ${from} to ${to}`;
  return [
    { text, by: "agent", needs_you: needs },
    {
      text: `Check the next ${r.payee} payment, due about ${r.next_date}, is set to come from ${to}`,
      by: "agent",
    },
  ];
}

function draftOf(r: Recurring, to: PayAccount, report: SpendingReport, why: string) {
  const from = fromLabel(r, report.pay_from);
  const toL = payLabel(to);
  const charge = formatMoney(r.amount, report.currency);
  return {
    title: `Pay ${r.payee} from ${toL}`,
    rationale:
      `${why} ${r.payee} (about ${charge} ${per(r)}, next due about ${r.next_date}) is paid ` +
      `from ${from} now. Tidysum confirms the move once a charge comes from ${toL}, or the ` +
      `charges stop on ${from} after your agent finishes.`,
    steps: switchSteps(r, from, toL, to.type),
    findingKey: switchKey(r.key, to.id),
  };
}

/** Looks up the autopay and the account, and says why the move can't happen, if it can't. */
function resolve(report: SpendingReport, merchant: string, toAccountId: string) {
  const r = autopayOf(report, merchant);
  if (!r) return { error: "No autopay with that key is still going. get_spending lists them." };
  const to = report.pay_from.find((a) => a.id === toAccountId);
  if (!to) return { error: "That account can't pay autopays: pick a linked bank account or card." };
  const no = cannotPay(r, to);
  if (no) return { error: no };
  const already = r.accounts.length === 1 && r.accounts[0]?.id === to.id;
  return { r, to, already };
}

/**
 * The owner moves an autopay to another account (the Spending page). Their pick is their yes:
 * the action is created and approved, after the same check every approval gets. Picking the
 * account it's paid from now takes back a move that hasn't been done yet. A move already under
 * way to another account is replaced.
 */
export async function switchAutopay(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  report: SpendingReport,
  input: { merchant: string; to_account_id: string },
  today: string,
  actor = "admin",
  now = new Date(),
): Promise<SwitchResult> {
  const found = resolve(report, input.merchant, input.to_account_id);
  if ("error" in found) return { ok: false, reason: found.error ?? "" };
  const { r, to, already } = found;
  const draft = draftOf(r, to, report, "You chose to move it.");

  const id = await db.transaction(async (tx) => {
    // What was on its way elsewhere (or here) and isn't done yet goes: the owner chose again.
    const live = await tx
      .select({ id: proposal.id, findingKey: proposal.findingKey, state: proposal.state })
      .from(proposal)
      .where(
        and(
          eq(proposal.userId, userId),
          like(proposal.findingKey, `${SWITCH_PREFIX}:${r.key}:%`),
          inArray(proposal.state, ["proposed", "blocked", "approved"]),
        ),
      )
      .for("update");
    for (const p of live) {
      if (!already && p.findingKey === draft.findingKey && p.state === "approved") return p.id;
      if (parseSwitchKey(p.findingKey)?.merchant !== r.key) continue;
      await tx
        .update(proposal)
        .set({ state: "dismissed", decidedAt: now })
        .where(eq(proposal.id, p.id));
      await tx.insert(auditEvent).values({
        userId,
        at: now,
        actor,
        event: "proposal.dismissed",
        proposalId: p.id,
        data: {
          why: already ? "The owner kept it where it is." : "The owner picked another account.",
        },
      });
    }
    if (already) return null;
    const [policy] = await tx
      .select({ id: policyVersion.id })
      .from(policyVersion)
      .where(eq(policyVersion.userId, userId))
      .orderBy(desc(policyVersion.activatedAt))
      .limit(1);
    if (!policy) throw new Error("No policy yet: pick a money style first.");
    const created = randomUUID();
    await tx.insert(proposal).values({
      id: created,
      userId,
      policyVersionId: policy.id,
      source: "owner",
      state: "proposed",
      title: draft.title,
      rationale: draft.rationale,
      category: "spending",
      expectedAnnualValue: null,
      findingKey: draft.findingKey,
      validation: VALIDATION,
      steps: draft.steps,
      createdAt: now,
    });
    await tx.insert(auditEvent).values({
      userId,
      at: now,
      actor,
      event: "proposal.created",
      proposalId: created,
      data: {
        state: "proposed",
        policy_version: policy.id,
        autopay: { merchant: r.key, from: r.accounts.map((a) => a.id), to: to.id },
        ...draft,
      },
    });
    return created;
  });
  if (!id) {
    return { ok: true, action_id: null, next: `${r.payee} stays on ${payLabel(to)}.` };
  }
  const approval = await approveProposal(db, agentDb, userId, id, today, actor);
  if (!approval.approved && approval.reason === "blocked_now") {
    return {
      ok: false,
      reason: `Your rules block it: ${approval.validation.violations.join("; ")}`,
    };
  }
  return {
    ok: true,
    action_id: id,
    next: `Your agent moves ${r.payee} to ${payLabel(to)}; it's under In progress on the Actions page.`,
  };
}

/**
 * The owner's agent suggests paying an autopay from another account (suggest_autopay_switch), as
 * tidysum_proposer: it waits on the Actions page for the owner's yes. A move the owner already
 * chose, or one already waiting, is left alone.
 */
export async function suggestAutopaySwitchAsAgent(
  proposer: AgentDb,
  report: SpendingReport,
  input: { merchant: string; to_account_id: string; reason: string },
  policyVersionId: string,
  source: string,
): Promise<SwitchResult> {
  const found = resolve(report, input.merchant, input.to_account_id);
  if ("error" in found) return { ok: false, reason: found.error ?? "" };
  const { r, to, already } = found;
  if (already) return { ok: false, reason: `${r.payee} is already paid from ${payLabel(to)}.` };
  const live = report.switches.find((s) => s.merchant === r.key);
  if (live) {
    return {
      ok: false,
      reason:
        live.source === "owner"
          ? "The owner already chose where this one goes. Leave it as they said."
          : `A move for it is already waiting (action ${live.action_id}).`,
    };
  }
  const reason = input.reason.trim().replace(/\s+/g, " ").slice(0, 500);
  if (reason.length < 3) return { ok: false, reason: "Say why, in a sentence the owner can read." };
  const draft = draftOf(r, to, report, `Your agent suggests it: ${reason.replace(/\.?$/, ".")}`);
  const id = randomUUID();
  const client = await proposer.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into proposal
         (id, user_id, policy_version_id, source, title, rationale, state, validation, category,
          finding_key, steps)
       values ($1, tidysum_session_user(), $2, $3, $4, $5, 'proposed', $6, 'spending', $7, $8)`,
      [
        id,
        policyVersionId,
        source,
        draft.title,
        draft.rationale,
        VALIDATION,
        draft.findingKey,
        JSON.stringify(draft.steps),
      ],
    );
    await client.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, 'proposal.created', $2, $3)`,
      [
        source,
        id,
        {
          state: "proposed",
          policy_version: policyVersionId,
          autopay: { merchant: r.key, from: r.accounts.map((a) => a.id), to: to.id },
          reason,
          ...draft,
        },
      ],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return {
    ok: true,
    action_id: id,
    next: "Waiting for the owner on Tidysum's Actions page; once they approve, carry it out.",
  };
}

const addDays = (day: string, n: number) =>
  new Date(Date.parse(day) + Math.round(n) * DAY_MS).toISOString().slice(0, 10);

/**
 * Confirms autopay moves the data shows happened: a charge from the new account after the owner's
 * yes, or, once the agent finished, no charge on the old account a cadence and a grace past it.
 * Runs after each sync. Returns how many it confirmed.
 */
export async function settleAutopaySwitches(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  today: string,
  now = new Date(),
): Promise<number> {
  const live = await db
    .select({
      id: proposal.id,
      state: proposal.state,
      findingKey: proposal.findingKey,
      decidedAt: proposal.decidedAt,
    })
    .from(proposal)
    .where(
      and(
        eq(proposal.userId, userId),
        like(proposal.findingKey, `${SWITCH_PREFIX}:%`),
        inArray(proposal.state, ["approved", "done"]),
      ),
    );
  if (!live.length) return 0;
  const [spend, pay] = await Promise.all([
    readSpendingTxns(agentDb, today),
    readPaymentTxns(agentDb, today),
  ]);
  const txns = [...spend, ...pay].filter((t) => Number(t.amount) > 0);
  let confirmed = 0;
  for (const p of live) {
    const k = parseSwitchKey(p.findingKey);
    if (!k || !p.decidedAt) continue;
    const since = p.decidedAt.toISOString().slice(0, 10);
    const charges = txns.filter((t) => merchantKey(t.payee) === k.merchant);
    const after = charges.filter((t) => t.date > since);
    const landed = after.find((t) => t.account_id === k.to);
    let data: object | null = landed ? { charged: landed.date, account_id: k.to } : null;
    if (!data && p.state === "done" && !after.length) {
      const before = [...new Set(charges.filter((t) => t.date <= since).map((t) => t.date))];
      const last = before[before.length - 1];
      const due = last ? addDays(last, cadenceDays(before) + GRACE_DAYS) : null;
      if (due && today > due && due > since) data = { stopped_after: last, no_charge_by: due };
    }
    if (!data) continue;
    const moved = await db
      .update(proposal)
      .set({ state: "confirmed", decidedAt: now })
      .where(and(eq(proposal.id, p.id), inArray(proposal.state, ["approved", "done"])))
      .returning({ id: proposal.id });
    if (!moved.length) continue;
    await db.insert(auditEvent).values({
      userId,
      at: now,
      actor: "tidysum",
      event: "proposal.confirmed",
      proposalId: p.id,
      data: { autopay: k.merchant, ...data },
    });
    confirmed++;
  }
  return confirmed;
}

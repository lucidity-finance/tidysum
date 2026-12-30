import { and, desc, eq, ilike, or, type SQL, sql } from "drizzle-orm";
import { settleFinished } from "../actions/actions.js";
import { endAction, pauseAction, reportStep, startAction } from "../actions/agentRun.js";
import { type ScheduleInput, scheduleAction } from "../actions/schedule.js";
import type { Db } from "../db/client.js";
import { account, auditEvent, misallocation, proposal, transaction } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { approveProposal } from "../policy/proposals.js";
import { DEMO_TOOL_REPORT } from "./tools.js";

// The made-up person has used Tidysum for a few weeks: some actions are done, some are under way
// with their agent, some wait for a day. Played through the same calls a real owner (approving on
// the page) and a real agent (over MCP) make, then dated back, so every page reads it as history.
// The demo is rebuilt on any day of the month, so each story is dated from the household's own
// bills: a cancellation comes after the last charge it stops, never before one.

const AGENT = DEMO_TOOL_REPORT.actor;
const OWNER = "admin";

/** The actions no finding is behind, by their titles. */
export const RENEWAL = "Compare car insurance before Geico renews";
export const BENEFICIARY = "Add a beneficiary to your Vanguard account";

type Step =
  | { approve: true }
  | { start: true }
  | { step: number; status: "done" | "your_turn"; note?: string }
  | { finish: string }
  | { pause: { step: number; until: string; next: string; note?: string } };

/** One action's history: which action (by its finding), then each move, oldest first. */
interface Story {
  finding: (key: string) => boolean;
  /** An action the agent put on the list itself, with no finding behind it. */
  scheduled?: ScheduleInput;
  moves: { daysAgo: number; do: Step }[];
}

/** When the household's last bills came, in days before today. */
interface Anchors {
  /** The Spotify plan charged to the Citi card. */
  citiSpotify: number;
  geico: number;
  payday: number;
}

const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The made-up person is paid on the 1st and the 15th: the next payday after today. */
export function nextPayday(today: string): string {
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  if (d < 15) return `${today.slice(0, 7)}-15`;
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/** The day after a bill, or today when the bill came today. */
const after = (billDaysAgo: number) => Math.max(billDaysAgo - 1, 0);

function stories(today: string, last: Anchors): Story[] {
  const spotify = after(last.citiSpotify);
  const geico = after(last.geico);
  const rate = after(last.payday);
  return [
    // Done: the forgotten second Spotify plan, cancelled after its last charge; its next billing
    // day confirms it.
    {
      finding: (k) => k === "duplicate_recurring:spotify",
      moves: [
        { daysAgo: spotify + 3, do: { approve: true } },
        { daysAgo: spotify, do: { start: true } },
        {
          daysAgo: spotify,
          do: {
            step: 1,
            status: "done",
            note: "Cancelled the plan on the Citi card's account; the one on the Chase card stays.",
          },
        },
        { daysAgo: spotify, do: { finish: "Second Spotify plan cancelled." } },
      ],
    },
    // Done: Geico put the old price back after its last bill; the next bill shows it.
    {
      finding: (k) => k === "price_increase:geico",
      moves: [
        { daysAgo: geico + 1, do: { approve: true } },
        { daysAgo: geico, do: { start: true } },
        {
          daysAgo: geico,
          do: {
            step: 1,
            status: "done",
            note: "Asked in Geico's chat; they put the old price back from the next bill.",
          },
        },
        { daysAgo: geico, do: { finish: "Geico agreed to the old price from the next bill." } },
      ],
    },
    // Scheduled: the 401(k) rate was changed after the last paycheck; the agent checks the next
    // one, the first at the new rate.
    {
      finding: (k) => k.startsWith("retirement_rate:"),
      moves: [
        { daysAgo: rate + 1, do: { approve: true } },
        { daysAgo: rate, do: { start: true } },
        {
          daysAgo: rate,
          do: {
            step: 1,
            status: "done",
            note: "Changed on Fidelity's 401(k) site; it starts with the next paycheck.",
          },
        },
        {
          daysAgo: rate,
          do: {
            pause: {
              step: 2,
              until: addDays(nextPayday(today), 1),
              next: "Check the first paycheck at the new rate",
              note: "The new rate starts with the next paycheck.",
            },
          },
        },
      ],
    },
    // Scheduled: the PayPal Debit card is ordered; the agent looks for it in about a week.
    {
      finding: (k) => k === "card_wallet:paypal-debit",
      moves: [
        { daysAgo: 4, do: { approve: true } },
        { daysAgo: 3, do: { start: true } },
        {
          daysAgo: 3,
          do: {
            step: 1,
            status: "done",
            note: "Ordered in the PayPal app; it says the card arrives in about a week.",
          },
        },
        {
          daysAgo: 3,
          do: {
            pause: {
              step: 2,
              until: addDays(today, 8),
              next: "Check that the card arrived and link it",
              note: "The card is in the mail.",
            },
          },
        },
      ],
    },
    // Done, with nothing left to check: a beneficiary on the brokerage account.
    {
      finding: () => false,
      scheduled: {
        title: BENEFICIARY,
        rationale:
          "Your Vanguard account has no beneficiary, so it would go through probate court. Naming one is free and takes a few minutes.",
        category: "spending",
        steps: [
          { text: "Open Beneficiaries on Vanguard's site and fill in the form.", by: "agent" },
          { text: "Check the name and press submit.", by: "you" },
        ],
        due_by: addDays(today, 30),
      },
      moves: [
        { daysAgo: 12, do: { approve: true } },
        { daysAgo: 11, do: { start: true } },
        { daysAgo: 11, do: { step: 1, status: "done", note: "Filled in the form." } },
        { daysAgo: 11, do: { step: 2, status: "done", note: "You submitted it." } },
        { daysAgo: 11, do: { finish: "Beneficiary added at Vanguard." } },
      ],
    },
    // Scheduled: the agent compares car insurance shortly before the policy renews.
    {
      finding: () => false,
      scheduled: {
        title: RENEWAL,
        rationale:
          "Your Geico policy renews every six months. The weeks before are the easiest time to switch, because nothing is cancelled early.",
        category: "spending",
        steps: [
          { text: "Get quotes for the same cover from three other insurers.", by: "agent" },
          { text: "Show you the best one beside Geico's renewal price.", by: "agent" },
          { text: "Say whether to switch or stay with Geico.", by: "you" },
        ],
        not_before: addDays(today, 26),
        due_by: addDays(today, 40),
      },
      moves: [{ daysAgo: 2, do: { approve: true } }],
    },
    // Working on it: the monthly Vanguard buy is split; the agent is on the 401(k) next.
    {
      finding: (k) => k === "new_money",
      moves: [
        { daysAgo: 2, do: { approve: true } },
        { daysAgo: 1, do: { start: true } },
        {
          daysAgo: 1,
          do: {
            step: 1,
            status: "done",
            note: "Set the monthly buy at Vanguard to put that share into VTI.",
          },
        },
        {
          daysAgo: 1,
          do: { step: 2, status: "done", note: "Set the rest of the monthly buy to go into VXUS." },
        },
      ],
    },
  ];
}

/** The day of the newest transaction matching `name` (and, given, an account name), as days ago. */
async function lastBill(db: Db, userId: string, today: string, name: string, accountName = "%") {
  const [row] = await db
    .select({ date: transaction.date })
    .from(transaction)
    .innerJoin(account, eq(account.id, transaction.accountId))
    .where(
      and(
        eq(account.userId, userId),
        ilike(account.name, accountName),
        or(ilike(transaction.name, name), ilike(transaction.merchantName, name)),
        sql`${transaction.date} <= ${today}`,
      ),
    )
    .orderBy(desc(transaction.date))
    .limit(1);
  // Not found: as if it came a week ago.
  return row ? daysBetween(row.date, today) : 7;
}

/**
 * Sets audit events back to when the made-up person did what they record. The audit log is
 * append-only, enforced by a trigger; in the demo's own throwaway database (which the demo resets,
 * as a superuser, on a server of its own) this one statement skips it, in a transaction of its own,
 * as replication would.
 */
async function dateBack(db: Db, where: SQL | undefined, when: Date) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.update(auditEvent).set({ at: when }).where(where);
  });
}

/**
 * Plays the made-up person's history over the actions `draftActions` just drafted, oldest move
 * first, so the audit log is in order: linking, finding and drafting dated to the first day (what
 * the seed wrote since `seedStart`), a few days before the oldest move, then each approval (their
 * evening) and each agent report (its morning check-in) dated to its day. Nothing is later than
 * today's first minutes, so it is all past whenever the page is built. A story whose action isn't
 * drafted, or that Tidysum refuses on the day, is left out.
 */
export async function playDemoHistory(
  db: Db,
  agentDb: AgentDb,
  proposer: AgentDb,
  userId: string,
  today: string,
  seedStart: string,
): Promise<void> {
  const last: Anchors = {
    citiSpotify: await lastBill(db, userId, today, "%spotify%", "%citi%"),
    geico: await lastBill(db, userId, today, "%geico%"),
    payday: await lastBill(db, userId, today, "%payroll%"),
  };
  const all = stories(today, last);
  const put = new Map<Story, string>();
  for (const story of all) {
    if (!story.scheduled) continue;
    put.set(story, (await scheduleAction(db, userId, story.scheduled, AGENT, today)).id);
  }

  // Hours are UTC; the made-up person lives in Denver. An approval is their evening (2 UTC), an
  // agent's report its morning check-in (15 UTC), or today's first minutes for a move today.
  const morning = new Date(`${today}T00:00:00Z`).getTime();
  const at = (daysAgo: number, hour: number, minute = 0) =>
    new Date(morning - daysAgo * 86_400_000 + hour * 3_600_000 + (7 + minute) * 60_000);
  const hourOf = (m: { daysAgo: number; do: Step }) =>
    m.daysAgo === 0 ? 0 : "approve" in m.do ? 2 : 15;

  const started = Math.max(...all.flatMap((s) => s.moves.map((m) => m.daysAgo))) + 3;
  const first = at(started, 15);
  await dateBack(
    db,
    and(eq(auditEvent.userId, userId), sql`${auditEvent.at} >= ${seedStart}::timestamptz`),
    first,
  );
  await db.update(proposal).set({ createdAt: first }).where(eq(proposal.userId, userId));
  await db
    .update(misallocation)
    .set({ firstSeenAt: first })
    .where(eq(misallocation.userId, userId));

  const open = await db
    .select({ id: proposal.id, key: proposal.findingKey })
    .from(proposal)
    .where(and(eq(proposal.userId, userId), eq(proposal.state, "proposed")));
  const moves = all.flatMap((story) => {
    const row = open.find((p) => p.id === put.get(story) || (p.key && story.finding(p.key)));
    // Moves at the same hour a minute apart, in the story's order.
    return row
      ? story.moves.map((m, i) => ({
          id: row.id,
          key: row.key,
          m: m.do,
          when: at(m.daysAgo, hourOf(m), i),
        }))
      : [];
  });
  moves.sort((a, b) => a.when.getTime() - b.when.getTime());

  const refused = new Set<string>();
  for (const { id, key, m, when } of moves) {
    if (refused.has(id)) continue;
    const [{ since }] = (await db.execute(sql`select clock_timestamp() as since`)).rows as [
      { since: string },
    ];
    try {
      if ("approve" in m) {
        const r = await approveProposal(db, agentDb, userId, id, today, OWNER);
        if (!r.approved) throw new Error(r.reason);
      } else if ("start" in m) {
        await startAction(agentDb, proposer, id, AGENT);
      } else if ("step" in m) {
        await reportStep(agentDb, proposer, { id, ...m }, AGENT);
      } else if ("finish" in m) {
        await endAction(agentDb, proposer, { id, outcome: "finished", note: m.finish }, AGENT);
        // Tidysum marks a finished action done.
        await settleFinished(db, userId, when);
      } else {
        await pauseAction(agentDb, proposer, { id, ...m.pause }, AGENT, today);
      }
    } catch (err) {
      // A story that doesn't fit today's numbers is left out rather than failing the demo.
      console.warn(`demo history: left out ${key}: ${(err as Error).message}`);
      refused.add(id);
    }
    await dateBack(
      db,
      and(eq(auditEvent.proposalId, id), sql`${auditEvent.at} >= ${since}::timestamptz`),
      when,
    );
    if (!refused.has(id) && ("approve" in m || "finish" in m)) {
      await db.update(proposal).set({ decidedAt: when }).where(eq(proposal.id, id));
    }
  }
}

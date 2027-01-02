import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { PoolClient } from "pg";
import type { Db } from "../db/client.js";
import { type ActionStep, auditEvent, proposal, proposalAction } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import {
  type ProposalCategory,
  type ProposedAction,
  proposalCategory,
  type Validation,
  validateProposal,
} from "../policy/engine.js";
import type { LoadedPolicy } from "../policy/policy.js";
import { readSnapshot } from "../policy/snapshot.js";
import { loadActivePolicy } from "../policy/store.js";
import { HELD } from "../portfolio/held.js";
import { TIDYSUM_SOURCE } from "./actions.js";
import { ActionRefused, checkNote } from "./agentRun.js";

// What an agent may do with its own suggestion while the owner hasn't decided it (decision 0005):
// change what it does, or take it back, always with a reason the owner sees. And the one change
// Tidysum makes to it: a sale of something the owner no longer holds comes off. (A sale of several
// kept the step for a position its owner had sold themselves, and the only way to drop it was a
// second action and a No thanks on the first.)

interface Waiting {
  title: string;
  rationale: string;
  value: string | null;
  /** `actions` for create_proposal's, `steps` for schedule_action's, null when Tidysum wrote them. */
  shape: "actions" | "steps" | null;
}

/** The agent's own action, still waiting for the owner; refuses anything else. */
async function waiting(proposer: AgentDb, id: string): Promise<Waiting> {
  const { rows } = await proposer.query<
    Omit<Waiting, "shape"> & { state: string; source: string; shape: string | null }
  >(
    `select p.title, p.rationale, p.expected_annual_value::text as value, p.state, p.source,
        case when exists (select 1 from proposal_action a where a.proposal_id = p.id) then 'actions'
          when exists (select 1 from audit_event e where e.proposal_id = p.id
            and e.event = 'proposal.created' and e.data ->> 'scheduled' = 'true') then 'steps'
        end as shape
       from proposal p where p.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new ActionRefused("No such action. list_actions has the ids.");
  if (!row.source.startsWith("mcp:")) {
    throw new ActionRefused(
      row.source === "owner"
        ? "The owner wrote this action, so only they change it or take it back."
        : "Tidysum drafted this action from its finding and keeps it up to date itself. If it's " +
            "wrong, say so with report_problem.",
    );
  }
  if (row.state !== "proposed" && row.state !== "blocked") {
    throw new ActionRefused(
      row.state === "approved"
        ? "The owner approved this action as it stands. If it no longer fits, stop_action with why " +
            "and suggest what should replace it."
        : "The owner already decided this action, so it stays as it was.",
    );
  }
  return {
    title: row.title,
    rationale: row.rationale,
    value: row.value,
    shape: row.shape === "actions" || row.shape === "steps" ? row.shape : null,
  };
}

const JUST_DECIDED = "The owner decided this action just now; it stays as it was.";

/** Runs `work` in one transaction as tidysum_proposer. */
async function inTransaction(proposer: AgentDb, work: (client: PoolClient) => Promise<void>) {
  const client = await proposer.connect();
  try {
    await client.query("begin");
    await work(client);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Why, as the owner reads it. */
function because(reason: string): string {
  const note = checkNote(reason);
  if (!note) throw new ActionRefused("Say why, in a line: the owner sees it.");
  return note;
}

/**
 * The owner's agent takes back an action it suggested, before the owner decided it. It leaves
 * their list, and the Agent page says who withdrew it and why. What it fixed stays open: this
 * isn't the owner's no, so Tidysum or the agent may suggest it again.
 */
export async function withdrawAction(
  proposer: AgentDb,
  input: { id: string; reason: string },
  actor: string,
): Promise<{ id: string; title: string; withdrawn: true }> {
  const note = because(input.reason);
  const { title } = await waiting(proposer, input.id);
  await inTransaction(proposer, async (client) => {
    const { rowCount } = await client.query(
      `update proposal set state = 'dismissed', decided_at = now()
        where id = $1 and state in ('proposed', 'blocked')`,
      [input.id],
    );
    if (!rowCount) throw new ActionRefused(JUST_DECIDED);
    await client.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, 'proposal.withdrawn', $2, $3)`,
      [actor, input.id, { note, by_agent: true }],
    );
  });
  return { id: input.id, title, withdrawn: true };
}

export interface ReviseInput {
  id: string;
  reason: string;
  title?: string | undefined;
  rationale?: string | undefined;
  /** Every action it should have now, for one create_proposal made. */
  actions?: ProposedAction[] | undefined;
  /** Every step it should have now, for one schedule_action made. */
  steps?: ActionStep[] | undefined;
  expected_annual_value?: string | undefined;
}

export interface Revised {
  id: string;
  title: string;
  state: "proposed" | "blocked";
  validation?: Validation;
}

/**
 * The owner's agent changes what an action it suggested does, before the owner decided it: the
 * whole list of actions or steps as it should now stand, checked against the rules like a new one.
 * The card says it changed and why, and an approval of the version before is refused.
 */
export async function reviseAction(
  proposer: AgentDb,
  loaded: LoadedPolicy,
  input: ReviseInput,
  actor: string,
  today: string,
): Promise<Revised> {
  const note = because(input.reason);
  const before = await waiting(proposer, input.id);
  if (!before.shape) {
    throw new ActionRefused(
      "Tidysum writes this action's steps and keeps them up to date. Withdraw it with " +
        "withdraw_action if it no longer fits.",
    );
  }
  const given = before.shape === "actions" ? input.actions : input.steps;
  if (!given?.length || (before.shape === "actions" ? input.steps : input.actions)) {
    throw new ActionRefused(
      `Give all of this action's ${before.shape} as they should now stand` +
        `${before.shape === "actions" ? ", not steps" : ", not actions"}. For its words alone, ` +
        "use reword_action; to take it back, withdraw_action.",
    );
  }
  for (const s of input.steps ?? []) checkNote(s.text);
  const title = input.title?.trim() || before.title;
  const rationale = input.rationale?.trim() || before.rationale;
  const value = input.expected_annual_value ?? before.value;

  let checked: {
    state: "proposed" | "blocked";
    category: ProposalCategory;
    validation: Validation;
    evidence: unknown;
  } | null = null;
  if (input.actions) {
    const snapshot = await readSnapshot(proposer, today);
    const validation = validateProposal(loaded.policy, snapshot, input.actions);
    checked = {
      state: validation.violations.length ? "blocked" : "proposed",
      category: proposalCategory(snapshot, input.actions),
      validation,
      evidence: snapshot,
    };
  }
  await inTransaction(proposer, async (client) => {
    const { rowCount } = checked
      ? await client.query(
          `update proposal set title = $2, rationale = $3, expected_annual_value = $4::numeric,
              state = $5, category = $6, validation = $7, policy_version_id = $8
            where id = $1 and state in ('proposed', 'blocked')`,
          [
            input.id,
            title,
            rationale,
            value,
            checked.state,
            checked.category,
            checked.validation,
            loaded.versionId,
          ],
        )
      : await client.query(
          `update proposal set title = $2, rationale = $3, expected_annual_value = $4::numeric,
              steps = $5
            where id = $1 and state in ('proposed', 'blocked')`,
          [input.id, title, rationale, value, JSON.stringify(input.steps)],
        );
    if (!rowCount) throw new ActionRefused(JUST_DECIDED);
    if (input.actions) {
      await client.query("delete from proposal_action where proposal_id = $1", [input.id]);
      for (const [i, a] of input.actions.entries()) {
        await client.query(
          `insert into proposal_action
             (user_id, proposal_id, seq, kind, from_account_id, to_account_id, side, symbol, amount,
              sell_all)
           values (tidysum_session_user(), $1, $2, $3, $4, $5, $6, $7, $8::numeric, $9)`,
          [
            input.id,
            i + 1,
            a.kind,
            a.from_account_id,
            a.to_account_id ?? null,
            a.side ?? null,
            a.symbol?.toUpperCase() ?? null,
            a.amount,
            a.kind === "trade" && a.side === "sell" && a.sell_all === true,
          ],
        );
      }
    }
    await client.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, 'suggestion.revised', $2, $3)`,
      [
        actor,
        input.id,
        {
          note,
          before: { title: before.title, rationale: before.rationale, value: before.value },
          after: { title, rationale, value },
          ...(input.actions ? { actions: input.actions } : { steps: input.steps }),
          ...(checked
            ? {
                state: checked.state,
                policy_version: loaded.versionId,
                validation: checked.validation,
                evidence: checked.evidence,
              }
            : {}),
        },
      ],
    );
  });
  return {
    id: input.id,
    title,
    state: checked?.state ?? "proposed",
    ...(checked ? { validation: checked.validation } : {}),
  };
}

export interface SoldSale {
  proposal_id: string;
  title: string;
  seq: number;
  symbol: string;
  account: string;
  /** When Tidysum first saw it gone and it stayed gone since; null when it hasn't noted it yet. */
  since: string | null;
  /** The last look at its account: a sync, or now for one the owner uploads files to. */
  seen: string | null;
}

/** Written by Tidysum, shown nowhere: a waiting sale's position is missing, or there again. */
const GONE = "suggestion.position_gone";
const BACK = "suggestion.position_back";
/** One sync can miss a holding, or a ticker: it's sold once it has been gone this long. */
export const GONE_FOR_HOURS = 24;

/**
 * Sales in an agent's waiting actions whose position was there when the action was written and is
 * missing now: the owner sold it themselves, or a sync missed it (`since` tells them apart). An
 * account whose holdings all vanished while it isn't known to be empty is always taken for a sync
 * that missed them. Runs as tidysum_agent.
 */
export async function readSoldSales(db: AgentDb): Promise<SoldSale[]> {
  const { rows } = await db.query<SoldSale>(
    `select p.id as proposal_id, p.title, s.seq, s.symbol,
        coalesce(nullif(a.name, ''), a.official_name, 'the account') as account,
        case when g.event = '${GONE}' then g.at end as since,
        case when i.source <> 'csv' then coalesce(i.last_synced_at, 'epoch') end as seen
       from proposal p
       join proposal_action s on s.proposal_id = p.id
       join account a on a.id = s.from_account_id
       join item i on i.id = a.item_id
       left join lateral (select b.current from balance_snapshot b
         where b.account_id = a.id order by b.as_of desc limit 1) b on true
       left join lateral (select e.event, e.at from audit_event e
         where e.proposal_id = p.id and e.event in ('${GONE}', '${BACK}')
           and e.data ->> 'symbol' = s.symbol and e.data ->> 'account' = a.id::text
         order by e.id desc limit 1) g on true
       -- Seen there when its agent wrote it, or any time they revised it.
       join lateral (select array_agg(x ->> 'security_id') as securities
         from audit_event e
         cross join lateral jsonb_array_elements(
           case when jsonb_typeof(e.data -> 'evidence' -> 'holdings') = 'array'
             then e.data -> 'evidence' -> 'holdings' else '[]'::jsonb end) x
         where e.proposal_id = p.id and e.event in ('proposal.created', 'suggestion.revised')
           and x ->> 'account_id' = a.id::text
           and upper(x ->> 'ticker_symbol') = upper(s.symbol)) was on was.securities is not null
      where p.state in ('proposed', 'blocked') and p.source like 'mcp:%'
        and s.kind = 'trade' and s.side = 'sell'
        and not exists (select 1 from ${HELD} h
          where h.account_id = a.id and h.quantity is distinct from 0
            and (upper(h.ticker_symbol) = upper(s.symbol) or h.security_id = any(was.securities)))
        and (b.current < 1 or exists (select 1 from ${HELD} h where h.account_id = a.id))
      order by p.created_at, p.id, s.seq`,
  );
  return rows;
}

/**
 * Those gone for `hours` or more: sold, not missed by a sync. Up to the last sync, not to now: a
 * bank that stopped syncing has said nothing since.
 */
export const goneFor = (sales: SoldSale[], hours: number, now: Date) =>
  sales.filter((s) => {
    if (!s.since) return false;
    const seen = s.seen === null ? now.getTime() : new Date(s.seen).getTime();
    return Math.min(seen, now.getTime()) - new Date(s.since).getTime() >= hours * 3_600_000;
  });

/** Notes which positions went missing since the last look, and which came back. */
async function noteGone(db: Db, userId: string, missing: SoldSale[], now: Date) {
  const { rows } = await db.execute<{ proposal_id: string; symbol: string; account: string }>(
    sql`select proposal_id, symbol, account from (
          select distinct on (e.proposal_id, e.data ->> 'symbol', e.data ->> 'account')
              e.proposal_id, e.data ->> 'symbol' as symbol, e.data ->> 'account' as account, e.event
            from audit_event e join proposal p on p.id = e.proposal_id
           where e.user_id = ${userId} and e.event in (${GONE}, ${BACK})
             and p.state in ('proposed', 'blocked')
           order by e.proposal_id, e.data ->> 'symbol', e.data ->> 'account', e.id desc) last
         where event = ${GONE}`,
  );
  const accounts = await db
    .select({
      proposal_id: proposalAction.proposalId,
      seq: proposalAction.seq,
      account: proposalAction.fromAccountId,
    })
    .from(proposalAction)
    .where(
      and(
        eq(proposalAction.userId, userId),
        inArray(proposalAction.proposalId, [...new Set(missing.map((s) => s.proposal_id))]),
      ),
    );
  const at = (s: SoldSale) =>
    accounts.find((a) => a.proposal_id === s.proposal_id && a.seq === s.seq)?.account ?? "";
  const note = (event: string, proposalId: string, symbol: string, account: string) =>
    db.insert(auditEvent).values({
      userId,
      at: now,
      actor: TIDYSUM_SOURCE,
      event,
      proposalId,
      data: { symbol, account },
    });
  for (const s of missing) if (!s.since) await note(GONE, s.proposal_id, s.symbol, at(s));
  for (const r of rows) {
    const still = missing.some(
      (s) => s.proposal_id === r.proposal_id && s.symbol === r.symbol && at(s) === r.account,
    );
    if (!still) await note(BACK, r.proposal_id, r.symbol, r.account);
  }
}

const list = (xs: string[]) =>
  xs.length < 3 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

/**
 * Takes the sales of what has been gone for a day off their waiting actions, checks what's left
 * against the rules again, and withdraws an action with nothing left. Its agent looks at its
 * words and value next, which may still count what was sold (the screen check
 * actions.sold_still_counted). Runs as the owner, after each sync.
 */
export async function dropSoldSales(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  today: string,
  now = new Date(),
): Promise<number> {
  const missing = await readSoldSales(agentDb);
  await noteGone(db, userId, missing, now);
  const byAction = new Map<string, SoldSale[]>();
  for (const s of goneFor(missing, GONE_FOR_HOURS, now)) {
    byAction.set(s.proposal_id, [...(byAction.get(s.proposal_id) ?? []), s]);
  }
  if (!byAction.size) return 0;
  const { policy } = await loadActivePolicy(agentDb);
  const snapshot = await readSnapshot(agentDb, today);
  let changed = 0;
  for (const [id, gone] of byAction) {
    await db.transaction(async (tx) => {
      const me = and(eq(proposal.userId, userId), eq(proposal.id, id));
      const [row] = await tx
        .select({ id: proposal.id })
        .from(proposal)
        .where(and(me, inArray(proposal.state, ["proposed", "blocked"])))
        .for("update");
      if (!row) return;
      const mine = and(eq(proposalAction.userId, userId), eq(proposalAction.proposalId, id));
      const all = await tx
        .select()
        .from(proposalAction)
        .where(mine)
        .orderBy(asc(proposalAction.seq));
      // Its agent may have revised it since they were read.
      const sold = gone.filter((s) => all.some((a) => a.seq === s.seq && a.symbol === s.symbol));
      if (!sold.length) return;
      changed++;
      const held = [...new Set(sold.map((s) => `${s.symbol} in ${s.account}`))];
      const audit = (event: string, note: string) =>
        tx.insert(auditEvent).values({
          userId,
          at: now,
          actor: TIDYSUM_SOURCE,
          event,
          proposalId: id,
          data: { note, dropped: sold.map(({ symbol, account }) => ({ symbol, account })) },
        });
      const left = all.filter((a) => !sold.some((s) => s.seq === a.seq));
      if (!left.length) {
        // Its actions stay on it, as the record of what it was.
        await tx.update(proposal).set({ state: "dismissed", decidedAt: now }).where(me);
        await audit("proposal.withdrawn", `you no longer hold ${list(held)}`);
        return;
      }
      const seqs = sold.map((s) => s.seq);
      await tx.delete(proposalAction).where(and(mine, inArray(proposalAction.seq, seqs)));
      const validation = validateProposal(
        policy,
        snapshot,
        left.map((a) => ({
          kind: a.kind,
          from_account_id: a.fromAccountId ?? "",
          ...(a.toAccountId ? { to_account_id: a.toAccountId } : {}),
          ...(a.side ? { side: a.side } : {}),
          ...(a.symbol ? { symbol: a.symbol } : {}),
          amount: a.amount,
        })),
      );
      await tx
        .update(proposal)
        .set({ validation, state: validation.violations.length ? "blocked" : "proposed" })
        .where(me);
      await audit(
        "suggestion.sale_dropped",
        `You no longer hold ${list(held)}, so ${sold.length > 1 ? "those sales" : "that sale"} came off.`,
      );
    });
  }
  return changed;
}

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import {
  appUser,
  auditEvent,
  policyVersion,
  proposal,
  proposalCategory,
  proposalWaitFor,
} from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { LoadedPolicy } from "../policy/policy.js";
import { type Action, type ActionQueue, isExtra, listActions, localDay } from "./actions.js";
import { checkNote } from "./agentRun.js";
import { PAGE_ACTOR } from "./progress.js";

// Scheduled actions (decision 0006). Some fixes have a day: next year's 401(k) percent can only be
// set after this year's last payday, and a paystub can only be checked once it's out. An action
// can carry the first day it may be carried out (not_before) and the last day it still does its
// job (due_by). The owner approves it whenever they like, ahead of time included; an approved
// action waits under Scheduled until its first day, then joins the work in progress. Nothing here
// approves anything: the owner's yes holds until they take it back.
//
// Agents act only when asked, so Tidysum itself watches the days: `checkSchedule` runs every hour
// while `tidysum serve` runs. It notes in the audit log when an action comes due, is about to
// run out of time, or did; tells the owner (a notification on their computer); and, if the owner
// set TIDYSUM_AGENT_COMMAND, starts their own agent once a day on everything they approved that is
// ready for it, scheduled actions that came due included.

const day = z.iso.date();
const money = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/, "must be a decimal string like 120.00");

const Step = z
  .object({
    text: z.string().trim().min(3).max(500),
    by: z.enum(["agent", "you"]),
    needs_you: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const ScheduleInput = z
  .object({
    title: z.string().trim().min(3).max(120),
    rationale: z.string().trim().min(10).max(4000),
    category: z.enum(proposalCategory),
    steps: z.array(Step).min(1).max(20),
    /** The first day it may be carried out. */
    not_before: day.optional(),
    /** The last day it still does its job. */
    due_by: day.optional(),
    expected_annual_value: money.optional(),
    /** The finding it fixes or follows up on; it may not be in the ledger (yet). */
    finding_key: z.string().trim().min(1).max(200).optional(),
    /**
     * The approved or done action this one checks, by id or by its finding key: finishing the
     * check confirms it, for changes no sync can see (a 401(k) election).
     */
    follows_up: z.string().trim().min(1).max(200).optional(),
    /**
     * A condition to wait for besides the days (decision 0008): `calm_markets` holds it until
     * the VIX has been calm for a few closes, for a sale that leaves money out of the market.
     */
    wait_for: z.enum(proposalWaitFor).optional(),
  })
  .strict()
  .refine((s) => s.not_before || s.due_by || s.wait_for, "give not_before, due_by or wait_for")
  .refine(
    (s) => !s.not_before || !s.due_by || s.due_by >= s.not_before,
    "due_by can't be before not_before",
  );
export type ScheduleInput = z.infer<typeof ScheduleInput>;

export class ScheduleRefused extends Error {}

export function parseSchedule(json: unknown): ScheduleInput {
  const r = ScheduleInput.safeParse(json);
  if (!r.success) {
    throw new ScheduleRefused(
      `invalid scheduled action: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    );
  }
  return r.data;
}

/** Live actions one user may have waiting on a day, so a runaway agent can't flood the queue. */
const MAX_SCHEDULED = 50;

function check(input: ScheduleInput, today: string, investing: boolean, waiting: number) {
  if (input.due_by && input.due_by < today) {
    throw new ScheduleRefused(`due_by ${input.due_by} has already passed.`);
  }
  if (input.category === "securities" && !investing) {
    throw new ScheduleRefused(
      "Investment actions are only for users who have investing turned on.",
    );
  }
  if (waiting >= MAX_SCHEDULED) {
    throw new ScheduleRefused(`There are already ${waiting} scheduled actions waiting.`);
  }
  // Notes and steps never carry secrets (decision 0005); the same rule as an agent's reports.
  for (const s of input.steps) checkNote(s.text);
}

const VALIDATION = { violations: [], warnings: [], numbers: {} };

/** The action a follow-up checks: by id, or the newest approved or done one for a finding key. */
const FOLLOWED = `select id from proposal
  where (id::text = $1 or finding_key = $1) and state in ('approved', 'done', 'confirmed')
  order by created_at desc limit 1`;

const notFollowable = (ref: string) =>
  new ScheduleRefused(
    `No approved, done or confirmed action ${ref} to follow up; use an id from list_actions.`,
  );

export interface Scheduled {
  id: string;
  state: "proposed";
  not_before: string | null;
  due_by: string | null;
  next: string;
}

const NEXT =
  "Waiting for the owner on Tidysum's Actions page. They can approve it now; it waits under Scheduled until its first day.";

/** The owner side (the CLI): stores a scheduled action for the owner to approve. */
export async function scheduleAction(
  db: Db,
  userId: string,
  input: ScheduleInput,
  source: string,
  today: string,
  now = new Date(),
): Promise<Scheduled> {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ investing: appUser.investingEnabled })
      .from(appUser)
      .where(eq(appUser.id, userId));
    if (!user) throw new ScheduleRefused(`no user ${userId}`);
    const live = await tx
      .select({ id: proposal.id, notBefore: proposal.notBefore, dueBy: proposal.dueBy })
      .from(proposal)
      .where(and(eq(proposal.userId, userId), inArray(proposal.state, ["proposed", "approved"])));
    check(input, today, user.investing, live.filter((p) => p.notBefore || p.dueBy).length);
    const [policy] = await tx
      .select({ id: policyVersion.id })
      .from(policyVersion)
      .where(eq(policyVersion.userId, userId))
      .orderBy(desc(policyVersion.activatedAt))
      .limit(1);
    if (!policy) throw new ScheduleRefused("No policy yet: run `tidysum policy set` first.");
    let followUpOf: string | null = null;
    if (input.follows_up) {
      const [row] = await tx
        .select({ id: proposal.id })
        .from(proposal)
        .where(
          and(
            eq(proposal.userId, userId),
            inArray(proposal.state, ["approved", "done", "confirmed"]),
            or(
              sql`${proposal.id}::text = ${input.follows_up}`,
              eq(proposal.findingKey, input.follows_up),
            ),
          ),
        )
        .orderBy(desc(proposal.createdAt))
        .limit(1);
      if (!row) throw notFollowable(input.follows_up);
      followUpOf = row.id;
    }
    const id = randomUUID();
    await tx.insert(proposal).values({
      id,
      userId,
      policyVersionId: policy.id,
      source,
      state: "proposed",
      title: input.title,
      rationale: input.rationale,
      category: input.category,
      expectedAnnualValue: input.expected_annual_value ?? null,
      findingKey: input.finding_key ?? null,
      validation: VALIDATION,
      steps: input.steps,
      notBefore: input.not_before ?? null,
      dueBy: input.due_by ?? null,
      waitFor: input.wait_for ?? null,
      followUpOf,
      createdAt: now,
    });
    await tx.insert(auditEvent).values({
      userId,
      at: now,
      actor: source,
      event: "proposal.created",
      proposalId: id,
      data: {
        state: "proposed",
        policy_version: policy.id,
        scheduled: true,
        ...input,
        follow_up_of: followUpOf,
      },
    });
    return {
      id,
      state: "proposed" as const,
      not_before: input.not_before ?? null,
      due_by: input.due_by ?? null,
      next: NEXT,
    };
  });
}

/** An agent's suggestion over MCP (schedule_action), as tidysum_proposer for one user. */
export async function scheduleActionAsAgent(
  proposer: AgentDb,
  loaded: LoadedPolicy,
  input: ScheduleInput,
  source: string,
  today: string,
): Promise<Scheduled> {
  const { rows: user } = await proposer.query<{ investing_enabled: boolean }>(
    "select investing_enabled from app_user",
  );
  const { rows: live } = await proposer.query<{ n: number }>(
    `select count(*)::int as n from proposal
      where state in ('proposed', 'approved') and (not_before is not null or due_by is not null)`,
  );
  check(input, today, user[0]?.investing_enabled ?? false, live[0]?.n ?? 0);
  let followUpOf: string | null = null;
  if (input.follows_up) {
    const { rows } = await proposer.query<{ id: string }>(FOLLOWED, [input.follows_up]);
    if (!rows[0]) throw notFollowable(input.follows_up);
    followUpOf = rows[0].id;
  }
  const id = randomUUID();
  const client = await proposer.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into proposal
         (id, user_id, policy_version_id, source, title, rationale, state, validation, category,
          expected_annual_value, finding_key, steps, not_before, due_by, follow_up_of, wait_for)
       values ($1, tidysum_session_user(), $2, $3, $4, $5, 'proposed', $6, $7, $8::numeric, $9,
               $10, $11, $12, $13, $14)`,
      [
        id,
        loaded.versionId,
        source,
        input.title,
        input.rationale,
        VALIDATION,
        input.category,
        input.expected_annual_value ?? null,
        input.finding_key ?? null,
        JSON.stringify(input.steps),
        input.not_before ?? null,
        input.due_by ?? null,
        followUpOf,
        input.wait_for ?? null,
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
          policy_version: loaded.versionId,
          scheduled: true,
          ...input,
          follow_up_of: followUpOf,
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
    id,
    state: "proposed",
    not_before: input.not_before ?? null,
    due_by: input.due_by ?? null,
    next: NEXT,
  };
}

// Watching the days ---------------------------------------------------------------------------

/** Tells the owner something, outside Tidysum's page. */
export type Notify = (title: string, body: string) => Promise<void>;

/**
 * Tidysum.app's own program (decision 0038), when the app can post notifications: in
 * /Applications or ~/Applications, as the installer puts it. Older copies of the app can't; their
 * Info.plist lacks `TidysumNotify`.
 */
export function notifierApp(
  home = homedir(),
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): string | undefined {
  for (const dir of ["/Applications", join(home, "Applications")]) {
    const app = join(dir, "Tidysum.app", "Contents");
    try {
      if (read(join(app, "Info.plist")).includes("<key>TidysumNotify</key>")) {
        return join(app, "MacOS", "Tidysum");
      }
    } catch {
      // Not there.
    }
  }
  return undefined;
}

/** What Tidysum.app's `--notify` exits with when the owner turned its notifications off. */
const NOTIFICATIONS_OFF = 3;

const run = (file: string, args: string[], timeout: number) =>
  new Promise<{ code: number | null; message: string } | null>((resolve) => {
    execFile(file, args, { timeout }, (err, _stdout, stderr) => {
      if (!err) return resolve(null);
      const code =
        typeof (err as { code?: unknown }).code === "number"
          ? (err as { code: number }).code
          : null;
      resolve({ code, message: String(stderr).trim() || err.message });
    });
  });

/**
 * A macOS notification. Through Tidysum.app when it is there, so it comes from Tidysum with its
 * icon and a click opens the page; else (or if the app can't, say before the owner answered
 * macOS's question) through osascript, which shows Script Editor's icon. When the owner turned
 * Tidysum's notifications off in System Settings, nothing. The text goes in as arguments, never
 * into a script, so a title with quotes in it can't change what runs.
 */
export const macNotify =
  (app: () => string | undefined = notifierApp, page?: string): Notify =>
  async (title, body) => {
    const program = app();
    if (program) {
      // The page a click opens: this Tidysum's, which the app can't always work out itself.
      const args = ["--notify", title, body, ...(page ? [page] : [])];
      const failed = await run(program, args, 15_000);
      if (!failed || failed.code === NOTIFICATIONS_OFF) return;
      console.error("notification through Tidysum.app failed:", failed.message);
    }
    const failed = await run(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 2 of argv) with title (item 1 of argv)",
        "-e",
        "end run",
        title,
        body,
      ],
      10_000,
    );
    if (failed) console.error("notification failed:", failed.message);
  };

export const logNotify: Notify = async (title, body) => {
  console.log(`${title}: ${body}`);
};

/**
 * Starts the owner's agent on the day's work: the approved actions it can carry out now, in the
 * order to do them. Resolves once it has been started, not when it finishes.
 */
export type Wake = (work: Action[]) => Promise<void>;

/** How long an agent's run may go without a report before Tidysum counts it as dropped. */
const DROPPED_AFTER_MS = 6 * 3_600_000;

/**
 * The owner's agent's work, today (decision 0006, item 8): every approved action it carries out
 * that is ready now, in the owner's order. Ready means not started yet, back from a pause, or
 * started by a run that went quiet hours ago (a crash, a timeout), or with steps ticked on the
 * Actions page and some of the agent's left (no agent is on those: the next one carries on).
 * Not ones waiting for the
 * owner (your_turn), ones an agent stopped with a reason for them, or ones past their last day,
 * unless the owner approved it on that day or later: then they want it done all the same.
 */
export function agentWork(queue: Pick<ActionQueue, "in_progress">, now = new Date()): Action[] {
  return queue.in_progress.filter((a) => {
    if (a.carried_by !== "agent") return false;
    const p = a.progress;
    // Paused to a day past its last one: its agent had checked it still does its job.
    const waited = p?.status === "paused" && !!a.due_by && (p.paused?.until ?? "") > a.due_by;
    if (a.timing === "overdue" && !a.approved_late && !waited) return false;
    if (!p || p.status === "paused") return true;
    // Ticked on the page with the agent's steps still to do (all done: the owner says when).
    if (p.status === "working" && p.agent === PAGE_ACTOR) {
      return a.steps.some((s, i) => s.by === "agent" && !p.done.includes(i + 1));
    }
    return p.status === "working" && now.getTime() - Date.parse(p.updated_at) >= DROPPED_AFTER_MS;
  });
}

/**
 * The owner's own agent, as a shell command (TIDYSUM_AGENT_COMMAND), started once for the day's
 * work. Any agent or harness works: the request is in TIDYSUM_AGENT_PROMPT, and the actions' ids
 * in TIDYSUM_ACTION_IDS. TIDYSUM_ACTION_PROMPT and TIDYSUM_ACTION_ID (the first action) are the
 * same for commands written before the daily run. The command is the owner's own configuration,
 * run by their shell; Tidysum passes it nothing else. One run at a time: `busy` says one is
 * still going.
 */
export function agentRunner(timeoutMinutes = 60, ended?: RunEnded) {
  let running = 0;
  return {
    busy: () => running > 0,
    wake:
      (command: string, note?: string): Wake =>
      async (work) => {
        const ids = work.map((a) => a.id);
        const prompt = note ? `${note}\n\n${agentPrompt(work)}` : agentPrompt(work);
        const started = new Date();
        running++;
        const child = execFile(
          "/bin/sh",
          ["-c", command],
          {
            timeout: timeoutMinutes * 60_000,
            maxBuffer: 4 * 1024 * 1024,
            env: {
              ...process.env,
              PATH: agentPath(process.env.PATH),
              TIDYSUM_AGENT_PROMPT: prompt,
              TIDYSUM_ACTION_IDS: ids.join(" "),
              TIDYSUM_ACTION_PROMPT: prompt,
              TIDYSUM_ACTION_ID: ids[0] ?? "",
            },
          },
          (err, stdout, stderr) => {
            running--;
            const tail = (s: string) => s.trim().split("\n").slice(-5).join("\n");
            if (err) console.error(`agent run failed: ${err.message}\n${tail(stderr)}`);
            else console.log(`agent run ended:\n${tail(stdout)}`);
            const failure = err as (Error & { code?: unknown; killed?: boolean }) | null;
            const run: AgentRunRecord = {
              action_ids: ids,
              started_at: started.toISOString(),
              seconds: Math.round((Date.now() - started.getTime()) / 1000),
              ok: !failure,
              timed_out: !!failure?.killed,
              exit_code: typeof failure?.code === "number" ? failure.code : failure ? null : 0,
              output: runOutput(String(stdout ?? ""), failure ? String(stderr ?? "") : ""),
            };
            ended?.(run).catch((e: Error) =>
              console.error("saving the agent run failed:", e.message),
            );
          },
        );
        child.stdin?.end();
      },
  };
}

/**
 * The PATH the owner's agent runs with. A service manager starts Tidysum with a bare PATH (launchd:
 * /usr/bin:/bin:/usr/sbin:/sbin), where the agent can't find what its MCP servers need (pnpm,
 * node, its own CLI) and runs without Tidysum's tools. So the Node running Tidysum comes first,
 * and the usual install places (Homebrew, /usr/local, ~/.local) are added after what's there.
 */
export function agentPath(
  path: string | undefined,
  node = process.execPath,
  home = homedir(),
): string {
  const dirs = [
    dirname(node),
    ...(path ?? "").split(":"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    "/usr/bin",
    "/bin",
  ];
  return [...new Set(dirs.filter(Boolean))].join(":");
}

/**
 * One run of the owner's agent that Tidysum started, as the Actions page shows it under each
 * action it covered. Tidysum can't see what the agent did on other sites; this is what the agent
 * printed when it was done (its own summary, for most agents) and how its run ended.
 */
export interface AgentRunRecord {
  action_ids: string[];
  started_at: string;
  seconds: number;
  /** It exited without an error. */
  ok: boolean;
  /** Tidysum stopped it at the time limit. */
  timed_out: boolean;
  exit_code: number | null;
  /** The end of what it printed, and of its errors when it failed. Agent text: data only. */
  output: string;
}

/** Saves a run once it ends. */
export type RunEnded = (run: AgentRunRecord) => Promise<void>;

/** How much of a run's output is kept: the end, where agents put their summary. */
export const RUN_OUTPUT_CHARS = 6000;

// Terminal colours and cursor moves, which some agents print even into a pipe.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape codes is the point
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/**
 * What a run printed, for the owner to read: the end of its output and of its errors, escape codes
 * gone, and every run of six or more digits masked, dates aside (codes, account numbers: Tidysum
 * never keeps them, the same rule as an agent's notes).
 */
export function runOutput(stdout: string, stderr = ""): string {
  const clean = (s: string) =>
    s
      .replace(ANSI, "")
      .replace(/\r\n?/g, "\n")
      .replace(/(?:\d[ -]?){5,}\d/g, (m) => (/^\d{4}-\d{2}-\d{2}$/.test(m) ? m : "••••"))
      .trim();
  const out = clean(stdout);
  const errors = clean(stderr);
  const text = errors ? (out ? `${out}\n\n${errors}` : errors) : out;
  return text.length > RUN_OUTPUT_CHARS ? `…${text.slice(-RUN_OUTPUT_CHARS)}` : text;
}

/** Keeps each run in the audit log, where the action's page finds it (`actionLog`). */
export const saveRun =
  (db: Db, userId: string): RunEnded =>
  async (run) => {
    await db.insert(auditEvent).values({
      userId,
      actor: "tidysum",
      event: "agent.run_ended",
      proposalId: null,
      data: run,
    });
  };

/**
 * What the owner's agent is asked to do when Tidysum starts it (decision 0006, items 8 and 10):
 * look everything over and keep it in order, then the day's work, by id only (an action's title
 * can be an agent's text, so it stays out of the request). Matches the skill.
 */
export function agentPrompt(work: Pick<Action, "id">[]): string {
  const ids = work.map((a) => a.id).join(", ");
  return (
    "This is Tidysum's daily check-in. You drive; I only approve, and I'm not watching now. " +
    "First call catch_up: what I decided, what I did in Tidysum, what we said about each action and " +
    "my reminders. If you remember anything from our chats that it doesn't show (a decision, a yes or no, a " +
    "reminder I asked for), write it down now: record_decision, note_on_action, add_reminder, " +
    "add_watch or save_owner_note. Tidysum is the one record we share. " +
    "1. Look everything over: call list_stale_facts and check any it lists (submit_fact_check), " +
    "then list_actions, and put the actions waiting for my approval in the order I should " +
    "decide them, most worth it first given my instructions (get_instructions), money and deadlines (order_actions). " +
    "If an agent's action there reads badly (long, about me instead of to me, or citing rule " +
    "numbers or chat dates), reword it with reword_action: same facts, plain words. " +
    "Read the list as one plan, next to what's approved and what I told you: the same cash " +
    "promised twice, a paycheck split two ways, several card applications at once, an account " +
    "I already have, a step that's already done. Change or take back one an agent suggested that " +
    "still waits for me (revise_action, withdraw_action), stop an approved one that no longer fits " +
    "(stop_action), and report any that contradict each other with report_problem, kind code. " +
    "Then call get_spending and review each repeating charge in its to_review list with " +
    "review_recurring: keep, cancel or cheaper, with one short reason written to me. When " +
    "unsure, keep it and ask me in your summary. If an autopay there (recurring or payments) " +
    "is paid from an account my instructions say bills shouldn't come from, suggest the move " +
    "with suggest_autopay_switch. If its next_from is wrong because you moved it as part of " +
    "another action, or I told you I pay it by hand, fix it with record_autopay_source. " +
    "If a payee there is under the wrong category, or a transfer in left_out was plainly " +
    "spending, file it with set_payee_category (set_payment_category for one payment); ask me about a person you can't place. " +
    "2. Look over my pages with review_screens, the way I would, next to what you know (what I " +
    "told you, what you did in my browser): anything stale, two pages that disagree, an autopay " +
    "or account still showing what was true before, an action that no longer makes sense or " +
    "asks me to do what you could do. Fix what your tools can (record_autopay_source, add_upcoming_money, " +
    "reword_action, revise_action, withdraw_action, stop_action, set_account_job), report the rest with report_problem (not " +
    "what checks.failing already lists; kind code when Tidysum gets it wrong for everyone, " +
    "data when it's only my own data), and close reported problems that are fixed with " +
    "close_problem. " +
    "3. Go through what I told you (owner_notes): worries, ideas and plans you saved from our " +
    "chats. Work on each open one if there's something to do now (look into it, propose an " +
    "action if one is needed), and record what you found or did with update_owner_note, with " +
    "done: true once it's settled. If I said I already did an action myself, close it with " +
    "owner_did_action. " +
    "Then look at what you're watching for me (list_watches): look once at each watch it lists " +
    'as due, on the pages its "how" names, and record what you found with check_watch. Say ' +
    'happened: true only when you saw it happen yourself; then act on its "afterwards" the ' +
    "way you would on a note (propose an action, or tell me in your summary). If you can't " +
    "open web pages, record no look and say so once. Don't mention a watch with nothing new. " +
    "4. Look for what would make my money work better, the way an adviser would: call " +
    "list_ideas and weigh each idea marked to_decide against my instructions, what I told you, " +
    "and what's approved or under way (list_actions, list_bonuses: a sign-up bonus that needs my " +
    "paycheck, an account I just opened). Suggest the ones I'd want with suggest_idea, with one " +
    "plain reason, and a not_before when it should wait; one account switch at a time, and only " +
    "where its fits is null or your not_before comes after what holds it. Pass on the others " +
    "with pass_on_idea and why, with revisit_after for when it may fit. Never suggest what it " +
    "lists as held. " +
    (work.length
      ? `5. Carry out the actions I approved that are ready for you (${ids}): call todays_work ` +
        "for the list, in order, and carry out each one as the tidysum-actions skill (or the " +
        "carry_out_action prompt) says: start_action, report every step, finish_action. When a " +
        "step needs me (a sign-in, a code, a signature, the Submit button on a trade), report it " +
        "with report_step status your_turn, saying in plain words what is happening and the one " +
        "thing I need to do (see the rules), and go on to the next " +
        "action instead of waiting. If one can't go on, call stop_action with why. "
      : "5. Nothing I approved is ready for you today, so there's nothing to carry out. ") +
    "6. Don't guess: if something looks wrong or you're unsure (a number that doesn't match, " +
    "an action that no longer makes sense), stop that action with why, or say it in your " +
    "summary. Before you call a card statement or bill unpaid, look past the transactions, " +
    "which often get a payment a day or two late: get_liabilities (a card's current balance " +
    "far below its statement balance, or a last payment after the statement was issued) and " +
    "the paying account's latest balance. Call it unpaid only when none of them shows it. " +
    "Do nothing else. End with a short summary: the order you set and why, what you " +
    "fixed or reported on my pages, what you suggested or passed on and why, what you did " +
    "on each action and on what I told you, " +
    "what's left, and any question for me. I read it in Tidysum."
  );
}

export interface ScheduleCheck {
  due: string[];
  due_soon: string[];
  overdue: string[];
  /** The actions handed to the owner's agent in this pass, in the order it got them. */
  dispatched: string[];
  /** Due once markets were calm, waiting again since they turned jumpy (decision 0008). */
  waiting: string[];
  /** Whether this pass started the owner's agent: its daily check-in, with or without work. */
  woke: boolean;
}

export interface ScheduleOptions {
  notify?: Notify;
  /** Starts the owner's agent on the day's work; unset, the owner is only told. */
  wake?: Wake;
  /** True while an agent run Tidysum started is still going: it isn't started twice. */
  busy?: () => boolean;
  /** The local hour now, 0-23: the agent is only started inside `hours`. */
  hour?: number;
  /** Local hours the owner's agent may be started in, [from, to). */
  hours?: [number, number];
  now?: Date;
  /**
   * The owner's own date today, which "once a day" counts in: the agent's hours are local, so the
   * day is too. Defaults to `today`.
   */
  day?: string;
}

/** How many runs Tidysum starts the owner's agent on for one action before leaving it to them. */
const MAX_DISPATCHES = 3;

/**
 * Whether Tidysum may still hand an action to the owner's agent by itself: fewer than three
 * hand-overs since its agent last paused it, or since the owner last approved it (an action that
 * went back to them with new numbers starts over). The owner's own "wake it now" doesn't count.
 */
function triesLeft(
  a: Action,
  events: { at: Date; proposalId: string | null; event: string; data: unknown }[],
): boolean {
  const pausedAt = a.progress?.paused ? Date.parse(a.progress.paused.at) : Number.NEGATIVE_INFINITY;
  const approvedAt = a.decided_at ? new Date(a.decided_at).getTime() : Number.NEGATIVE_INFINITY;
  const since = Math.max(pausedAt, approvedAt);
  const tries = events.filter(
    (e) =>
      e.proposalId === a.id &&
      e.event === "proposal.dispatched" &&
      e.at.getTime() > since &&
      (e.data as { by?: string } | null)?.by !== "owner",
  );
  return tries.length < MAX_DISPATCHES;
}

const plusDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const short = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

/**
 * Watches the owner's actions, once an hour: notes each that comes due, is due tomorrow, or ran
 * out of time while still not done, telling the owner once for each. And once a day, when the
 * owner set up their agent, starts it on everything it can carry out now (`agentWork`): the
 * first pass in the agent's hours hands it the day's work, and a later pass only when something
 * new is ready that it hasn't had today (an action approved or come due since).
 */
export async function checkSchedule(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  today: string,
  opts: ScheduleOptions = {},
): Promise<ScheduleCheck> {
  const result: ScheduleCheck = {
    due: [],
    due_soon: [],
    overdue: [],
    dispatched: [],
    waiting: [],
    woke: false,
  };
  const now = opts.now ?? new Date();
  const { queue, in_progress, scheduled } = await listActions(agentDb, today);
  // Sign-up bonuses are optional extras the owner looks at on the Bonuses page when they like
  // (decision 0029): never a notification, waiting or approved. An approved one still goes to the
  // owner's agent with the rest of its work.
  const open = [...queue, ...in_progress].filter(
    (a) => !isExtra(a) && (a.timing === "due" || a.timing === "overdue"),
  );
  // Waiting for calm markets again after being told they were calm.
  const held = [...queue, ...scheduled].filter(
    (a) => !isExtra(a) && a.wait_for && a.timing === "waiting",
  );
  const work = opts.wake ? agentWork({ in_progress }, now) : [];
  // The daily check-in (item 10): once a day the agent looks everything over, work or not.
  const day = opts.day ?? today;
  const canWake = !!opts.wake && !opts.busy?.() && inHours(opts.hour, opts.hours);
  const checkedIn = canWake ? await checkedInOn(db, userId, day, queue.length) : true;
  if (!open.length && !held.length && !work.length && checkedIn) return result;
  const ids = [...new Set([...open, ...held, ...work].map((a) => a.id))];
  const seen = await db
    .select({
      id: auditEvent.id,
      at: auditEvent.at,
      proposalId: auditEvent.proposalId,
      event: auditEvent.event,
      data: auditEvent.data,
    })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        inArray(auditEvent.proposalId, ids),
        inArray(auditEvent.event, [
          "proposal.due",
          "proposal.due_soon",
          "proposal.overdue",
          "proposal.dispatched",
          "proposal.waiting",
        ]),
      ),
    );
  const has = (id: string, event: string) =>
    seen.some((e) => e.proposalId === id && e.event === event);
  /** The newest such event's id, 0 for none. */
  const last = (id: string, event: string) =>
    Math.max(0, ...seen.filter((e) => e.proposalId === id && e.event === event).map((e) => e.id));
  /** When the owner's agent last paused it (decision 0006): it comes due afresh after that. */
  const pausedAt = (a: Action) =>
    a.progress?.paused ? Date.parse(a.progress.paused.at) : Number.NEGATIVE_INFINITY;
  const since = (a: Action) =>
    seen.filter((e) => e.proposalId === a.id && e.at.getTime() > pausedAt(a));
  // An action waiting for calm markets is due afresh each time they settle again, and a paused
  // one each time its day comes.
  const dueNoted = (a: Action) =>
    last(a.id, "proposal.due") > last(a.id, "proposal.waiting") &&
    since(a).some((e) => e.event === "proposal.due");
  const note = (id: string, event: string, data: object) =>
    db.insert(auditEvent).values({
      userId,
      at: now,
      actor: "tidysum",
      event: `proposal.${event}`,
      proposalId: id,
      data,
    });

  // The agent's work: what it hasn't had too often since its last pause, all of it in one run,
  // started on the day's check-in, and again when some of it hasn't gone to the agent today.
  const handedToday = (a: Action) =>
    seen.some(
      (e) =>
        e.proposalId === a.id &&
        e.event === "proposal.dispatched" &&
        (e.data as { day?: string } | null)?.day === day,
    );
  const ready = work.filter((a) => triesLeft(a, seen));
  const waking = canWake && (!checkedIn || ready.some((a) => !handedToday(a)));
  const handing = new Set(waking ? ready.map((a) => a.id) : []);

  for (const a of held) {
    if (!dueNoted(a)) continue;
    await note(a.id, "waiting", { wait_for: a.wait_for, market: a.market });
    result.waiting.push(a.id);
    await opts.notify?.(
      "Tidysum: markets turned jumpy",
      `${a.title} waits again${a.market?.vix ? `: the VIX is ${Number(a.market.vix).toFixed(1)}` : ""}. Don't start it until Tidysum says markets are calm.`,
    );
  }

  for (const a of open) {
    const finished = a.progress?.status === "finished";
    if (finished) continue;
    // A paused action is named by what happens next ("Check for a card invite").
    const name = a.progress?.status === "paused" && a.next_step ? a.next_step : a.title;
    const approved = a.state === "approved";
    const agentCan = approved && a.carried_by === "agent";
    const days = { not_before: a.not_before, due_by: a.due_by };
    if (a.timing === "overdue") {
      if (!has(a.id, "proposal.overdue")) {
        await note(a.id, "overdue", days);
        result.overdue.push(a.id);
        await opts.notify?.(
          "Tidysum: past due",
          `${name} was due ${short(a.due_by ?? today)} and isn't done.`,
        );
      }
      continue;
    }
    // Due: say so once, on the first day.
    if (!dueNoted(a)) {
      await note(
        a.id,
        "due",
        a.wait_for ? { ...days, wait_for: a.wait_for, market: a.market } : days,
      );
      result.due.push(a.id);
      const what = !approved
        ? "Approve it on the Actions page."
        : handing.has(a.id)
          ? "Your agent is starting on it."
          : agentCan
            ? "It's ready for your agent."
            : "It's ready for you.";
      await opts.notify?.(
        a.wait_for === "calm_markets" ? "Tidysum: markets are calm" : "Tidysum: due now",
        a.wait_for === "calm_markets" && a.market?.vix
          ? `${name}. The VIX is ${a.market.vix}. ${what}`
          : `${name}. ${what}`,
      );
    } else if (
      a.due_by &&
      a.due_by <= plusDays(today, 1) &&
      a.not_before !== a.due_by &&
      !has(a.id, "proposal.due_soon")
    ) {
      await note(a.id, "due_soon", days);
      result.due_soon.push(a.id);
      await opts.notify?.(
        "Tidysum: last day soon",
        `${name} is due ${a.due_by === today ? "today" : "tomorrow"} and isn't done yet.`,
      );
    }
  }

  if (waking && opts.wake) {
    for (const a of ready) await note(a.id, "dispatched", { day, run: ready.length });
    await noteWoken(db, userId, now, day, ready, "tidysum");
    result.dispatched = ready.map((a) => a.id);
    result.woke = true;
    // The ones that came due were named above; say once that the agent is on the rest.
    // Sign-up bonuses aside: they never notify.
    const told = ready.filter((a) => !isExtra(a));
    const unnamed = told.filter((a) => !result.due.includes(a.id)).length;
    if (unnamed > 0) {
      await opts.notify?.(
        "Tidysum: your agent is on it",
        `It's carrying out ${told.length === 1 ? "an approved action" : `${told.length} approved actions`}. Anything that needs you shows on the Actions page.`,
      );
    }
    await opts.wake(ready);
  }
  return result;
}

/** Each time Tidysum starts the owner's agent: the day, what it handed over, and who asked. */
async function noteWoken(
  db: Db,
  userId: string,
  at: Date,
  day: string,
  work: Pick<Action, "id">[],
  by: "tidysum" | "owner",
) {
  await db.insert(auditEvent).values({
    userId,
    at,
    actor: by === "owner" ? "admin" : "tidysum",
    event: "agent.woken",
    proposalId: null,
    data: { day, action_ids: work.map((a) => a.id), by },
  });
}

/** Whether the agent already had its check-in on `day` (hand-overs before item 10 count too). */
/** How many check-ins a day Tidysum starts before it leaves a failing one until tomorrow. */
const CHECK_INS_A_DAY = 3;

/**
 * Whether the day's check-in is done. Being started isn't enough: one whose agent couldn't reach
 * Tidysum (its tools failed to start, say) leaves the owner's list in no order. So while two or
 * more actions wait for approval, the check-in counts once the agent put them in order since its
 * first start that day, or after three starts; the hourly pass starts it again until then.
 */
async function checkedInOn(db: Db, userId: string, day: string, waiting: number): Promise<boolean> {
  const rows = await db
    .select({ id: auditEvent.id, event: auditEvent.event })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        inArray(auditEvent.event, ["agent.woken", "proposal.dispatched"]),
        sql`${auditEvent.data}->>'day' = ${day}`,
      ),
    );
  if (!rows.length) return false;
  const starts = rows.filter((r) => r.event === "agent.woken");
  // Hand-overs from before the check-in (item 10) count as the day's start.
  if (!starts.length || starts.length >= CHECK_INS_A_DAY || waiting < 2) return true;
  const first = Math.min(...starts.map((r) => r.id));
  const [ordered] = await db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        eq(auditEvent.event, "actions.ordered"),
        gt(auditEvent.id, first),
      ),
    )
    .limit(1);
  return !!ordered;
}

function inHours(hour: number | undefined, hours: [number, number] | undefined): boolean {
  if (hour === undefined || !hours) return true;
  return hour >= hours[0] && hour < hours[1];
}

// The daily run, for the Actions page ------------------------------------------------------------

/** What the Actions page says about the owner's agent. */
export interface AgentRunStatus {
  /** Whether the owner set up an agent for Tidysum to start (TIDYSUM_AGENT_COMMAND). */
  set_up: boolean;
  /**
   * The owner's agent checks in on its own schedule (start_check_in, decision 0031): Tidysum
   * doesn't start one, and its last check-in was in the last 30 days (the page says when one is
   * overdue).
   */
  own_schedule: boolean;
  /** Tidysum wakes that agent a few minutes after the owner approves (TIDYSUM_AGENT_WAKE_URL). */
  wakes_on_approval: boolean;
  /** Tidysum's last try at waking it (decision 0032), so a failing address shows on the page. */
  last_wake: { at: string; ok: boolean; status: number | null; error: string | null } | null;
  /** A run Tidysum started is still going. */
  running: boolean;
  /** Approved actions ready for the agent now. */
  ready: number;
  /**
   * Of those, how many Tidysum stopped handing over by itself after three tries: they go to the
   * agent again only when the owner wakes it.
   */
  gave_up: number;
  /** The last time Tidysum started the agent, for how many actions, and who woke it. */
  last: { at: string; actions: number; by: "tidysum" | "owner" | "agent" } | null;
  /** How the last run Tidysum started ended, and the end of what the agent printed. */
  last_run: {
    at: string;
    seconds: number;
    ok: boolean;
    timed_out: boolean;
    output: string;
  } | null;
  /** When the agent last put the actions waiting for approval in order, and why. Agent text. */
  ordered: { at: string; note: string | null } | null;
  /**
   * When Tidysum next starts the agent: the first hourly check in the agent's hours, today if
   * it hasn't had its check-in today or something ready hasn't gone to it. Null when not set up.
   */
  next: string | null;
}

/**
 * How long after its last check-in an agent on its own schedule still counts as one: past a day or
 * two the page says it hasn't checked in since, rather than forgetting it checked in at all.
 */
const OWN_SCHEDULE_QUIET_MS = 30 * 86_400_000;

export interface AgentRunSettings {
  command: string | undefined;
  hours: [number, number];
  /** Where to wake an agent on its own schedule after an approval (decision 0032). */
  wake?: { url: string; token?: string };
  /**
   * Or a command on this computer that starts it on the approved work (decision 0032), for an
   * agent whose scheduler can't be started from an address. It wins over the address.
   */
  wakeCommand?: string;
}

/**
 * Wakes an agent that runs on its own schedule (decision 0032): one POST to the owner's URL with
 * the request as `text` (what a Claude Code scheduled task's API trigger takes) and the ready
 * actions' ids. Resolves to the HTTP status, or rejects when the request fails.
 */
export type WakeHook = (
  wake: { url: string; token?: string },
  body: { text: string; reason: "approved" | "test"; action_ids: string[] },
) => Promise<number>;

/** What an agent Tidysum starts after an approval is told first (decision 0032). */
export const WAKE_COMMAND_NOTE =
  "Tidysum started you because the owner just approved something. Tidysum keeps this run in its " +
  "log itself, so don't call start_check_in or finish_check_in: carry out the work below.";

/** How far back a wake looks for check-ins, hand-overs and earlier wakes. */
const WAKE_LOOKBACK_MS = 7 * 86_400_000;
/** A check-in an agent opened itself stays open this long, as finish_check_in allows. */
const CHECK_IN_OPEN_MS = 3 * 3_600_000;
/** How long a woken agent gets to open its check-in before another approval wakes it again. */
const WAKE_ARRIVES_MS = 15 * 60_000;

/** The anthropic-version a Claude Code API trigger needs; other webhooks ignore the header. */
const WAKE_API_VERSION = "2026-10-21";

export const postWake: WakeHook = async (wake, body) => {
  const res = await fetch(wake.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": WAKE_API_VERSION,
      ...(wake.token ? { authorization: `Bearer ${wake.token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
    // A redirect could carry the request somewhere the https rule would refuse: it counts as failed.
    redirect: "manual",
  });
  await res.body?.cancel();
  return res.status;
};

/** Which address and token a wake went to, without them: a changed setting starts afresh. */
export const wakeKey = (wake: { url: string; token?: string }) =>
  createHash("sha256")
    .update(`${wake.url}\n${wake.token ?? ""}`)
    .digest("hex")
    .slice(0, 8);

/** What a woken agent is asked to do: by id only, since an action's title can be an agent's text. */
export function wakeText(ids: string[]): string {
  return (
    `Tidysum: the owner approved something, and ${ids.length === 1 ? "an approved action is" : `${ids.length} approved actions are`} ` +
    `ready for you now (${ids.join(", ")}). Open a check-in with start_check_in, carry out ` +
    "todays_work, and close it with finish_check_in."
  );
}

/** Starts one agent run at a time: `agentRunner`, or a stand-in in tests. */
export interface Runner {
  busy(): boolean;
  /** `note` goes before the request, e.g. why Tidysum started it. */
  wake(command: string, note?: string): Wake;
}

/**
 * The owner's daily run, shared by serve's hourly check and the Actions page: one run at a time,
 * when the next check comes, when the agent last got work, and the owner's "wake it now".
 */
export class AgentRuns {
  /** When serve's hourly check next runs; the check sets it. */
  nextCheck: Date | null = null;
  /** The schedule pass serve runs (checkSchedule with the agent), for the extra passes below. */
  pass: (() => Promise<unknown>) | null = null;
  /** When the pass after the owner's latest approval runs, while one is pending. */
  soonAt: Date | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly db: Db,
    private readonly agentDb: AgentDb,
    private readonly userId: string,
    private readonly settings: () => AgentRunSettings,
    readonly runner: Runner = agentRunner(60, saveRun(db, userId)),
    private readonly wakeHook: WakeHook = postWake,
  ) {}

  async status(today: string, now = new Date()): Promise<AgentRunStatus> {
    const { command, hours, wake, wakeCommand } = this.settings();
    const actions = await listActions(this.agentDb, today);
    const work = agentWork(actions, now);
    const latest = async (events: string[]) =>
      (
        await this.db
          .select({ at: auditEvent.at, event: auditEvent.event, data: auditEvent.data })
          .from(auditEvent)
          .where(and(eq(auditEvent.userId, this.userId), inArray(auditEvent.event, events)))
          .orderBy(desc(auditEvent.id))
          .limit(1)
      )[0];
    // Starts before the check-in (item 10) left only a hand-over per action.
    let last = await latest(["agent.woken", "proposal.dispatched"]);
    const ended = await latest(["agent.run_ended"]);
    const ordered = await latest(["actions.ordered"]);
    const run = ended?.data as Partial<AgentRunRecord> | undefined;
    let next: string | null = null;
    let gaveUp = 0;
    if (command) {
      const day = localDay(now);
      const handed = work.length
        ? await this.db
            .select({
              at: auditEvent.at,
              proposalId: auditEvent.proposalId,
              event: auditEvent.event,
              data: auditEvent.data,
            })
            .from(auditEvent)
            .where(
              and(
                eq(auditEvent.userId, this.userId),
                eq(auditEvent.event, "proposal.dispatched"),
                inArray(
                  auditEvent.proposalId,
                  work.map((a) => a.id),
                ),
              ),
            )
        : [];
      // What the hourly check would still hand over by itself, and whether any of it is new today.
      const ready = work.filter((a) => triesLeft(a, handed));
      gaveUp = work.length - ready.length;
      const fresh = ready.some(
        (a) =>
          !handed.some(
            (e) => e.proposalId === a.id && (e.data as { day?: string } | null)?.day === day,
          ),
      );
      const checkedIn = await checkedInOn(this.db, this.userId, day, actions.queue.length);
      const coming = [this.soonAt, this.nextCheck]
        .filter((t): t is Date => !!t && t > now)
        .sort((a, b) => a.getTime() - b.getTime());
      const from = coming[0] ?? new Date(now.getTime() + 60_000);
      // Every day has a check-in; a second one that day only for something newly ready.
      next = nextRun(from, hours, !checkedIn || fresh ? null : day).toISOString();
    }
    // An agent that opens its own check-ins (decision 0031); one quiet for a month no longer counts.
    // Its own check-ins only: a run Tidysum started for it after an approval doesn't count.
    const woken = command
      ? undefined
      : (
          await this.db
            .select({ at: auditEvent.at, event: auditEvent.event, data: auditEvent.data })
            .from(auditEvent)
            .where(
              and(
                eq(auditEvent.userId, this.userId),
                eq(auditEvent.event, "agent.woken"),
                sql`${auditEvent.data}->>'by' = 'agent'`,
              ),
            )
            .orderBy(desc(auditEvent.id))
            .limit(1)
        )[0];
    const ownSchedule =
      !!woken &&
      (woken.data as { by?: string } | null)?.by === "agent" &&
      now.getTime() - woken.at.getTime() < OWN_SCHEDULE_QUIET_MS;
    // Its last check-in is its own, not a run Tidysum started after an approval (so a missed day
    // still shows).
    if (woken) last = woken;
    const lastData = (last?.data ?? {}) as { run?: number; action_ids?: string[]; by?: string };
    // The address's last try, while the address is what Tidysum uses.
    const pinged = !command && wake && !wakeCommand ? await latest(["agent.pinged"]) : undefined;
    const ping = (pinged?.data ?? {}) as {
      ok?: boolean;
      status?: number | null;
      error?: string | null;
      key?: string;
    };
    return {
      set_up: !!command,
      own_schedule: ownSchedule,
      wakes_on_approval: !command && (!!wake || !!wakeCommand),
      // A try at another address or token says nothing about this one.
      last_wake:
        pinged && wake && ping.key === wakeKey(wake)
          ? {
              at: pinged.at.toISOString(),
              ok: ping.ok === true,
              status: ping.status ?? null,
              error: ping.error ?? null,
            }
          : null,
      running: this.runner.busy(),
      ready: work.length,
      gave_up: gaveUp,
      last: last
        ? {
            at: last.at.toISOString(),
            actions:
              last.event === "agent.woken"
                ? (lastData.action_ids?.length ?? 0)
                : (lastData.run ?? 1),
            by: lastData.by === "owner" ? "owner" : lastData.by === "agent" ? "agent" : "tidysum",
          }
        : null,
      last_run: ended
        ? {
            at: ended.at.toISOString(),
            seconds: run?.seconds ?? 0,
            ok: run?.ok === true,
            timed_out: run?.timed_out === true,
            output: run?.output ?? "",
          }
        : null,
      ordered: ordered
        ? {
            at: ordered.at.toISOString(),
            note: ((ordered.data as { note?: string | null } | null)?.note ?? null) || null,
          }
        : null,
      next,
    };
  }

  /**
   * After the owner approves something (or moves it up to today), the agent gets to it soon
   * rather than at tomorrow's check-in (decision 0006, item 11): one schedule pass a few minutes
   * later, pushed back by each further approval so several in a row make one run. The pass keeps
   * every rule: the agent's hours, one run at a time, three tries per action.
   */
  afterApproval(delayMs = APPROVAL_DELAY_MS, now = new Date()): Date | null {
    const { command, wake, wakeCommand } = this.settings();
    if (command ? !this.pass : !wake && !wakeCommand) return null;
    if (this.soon) clearTimeout(this.soon);
    this.soonAt = new Date(now.getTime() + delayMs);
    this.soon = setTimeout(() => {
      this.soon = null;
      this.soonAt = null;
      if (command) {
        void this.pass?.();
        return;
      }
      void this.wakeAgent()
        .then((r) => {
          // The agent is on a check-in now: try again once it's had time to finish it.
          if (r.busy) this.afterApproval(delayMs);
        })
        .catch((err: Error) => console.error("waking the agent failed:", err.message));
    }, delayMs);
    this.soon.unref?.();
    // Outside the agent's hours the pass starts nothing; the next check-in picks it up.
    return inHours(this.soonAt.getHours(), this.settings().hours) ? this.soonAt : null;
  }

  /**
   * Wakes an agent on its own schedule (decision 0032) on what's newly ready for it, inside its
   * hours: one POST to the owner's wake URL, kept in the audit log as `agent.pinged`. Nothing new
   * (an approval with a later day, or work it already has), outside the hours, or no URL: nothing
   * is sent. While it's on a check-in (or one it was just woken for hasn't opened yet), `busy`.
   */
  async wakeAgent(now = new Date()): Promise<{ sent: boolean; status?: number; busy?: boolean }> {
    const { command, wake, wakeCommand, hours } = this.settings();
    if (command || (!wake && !wakeCommand) || !inHours(now.getHours(), hours)) {
      return { sent: false };
    }
    // The same day the page and start_check_in use.
    const day = now.toISOString().slice(0, 10);
    const work = agentWork(await listActions(this.agentDb, day), now);
    if (!work.length) return { sent: false };
    const ids = work.map((a) => a.id);
    const since = new Date(now.getTime() - WAKE_LOOKBACK_MS);
    const seen = await this.db
      .select({
        at: auditEvent.at,
        actor: auditEvent.actor,
        event: auditEvent.event,
        proposalId: auditEvent.proposalId,
        data: auditEvent.data,
      })
      .from(auditEvent)
      .where(
        and(
          eq(auditEvent.userId, this.userId),
          gt(auditEvent.at, since),
          or(
            and(eq(auditEvent.event, "proposal.dispatched"), inArray(auditEvent.proposalId, ids)),
            inArray(auditEvent.event, ["agent.pinged", "agent.woken", "agent.run_ended"]),
          ),
        ),
      )
      .orderBy(auditEvent.id);
    const data = (e: (typeof seen)[number]) =>
      (e.data ?? {}) as { by?: string; ok?: boolean; action_ids?: string[] };
    // On a check-in of its own (decision 0031) that hasn't ended, or just woken and not there yet.
    // `seen` is in log order, as finish_check_in reads it.
    const at = (pick: (e: (typeof seen)[number]) => boolean) => seen.findLastIndex(pick);
    const start = at((e) => e.event === "agent.woken" && data(e).by === "agent");
    const startEv = seen[start];
    const open =
      !!startEv &&
      now.getTime() - startEv.at.getTime() < CHECK_IN_OPEN_MS &&
      at((e) => e.event === "agent.run_ended" && e.actor === startEv.actor) < start;
    const ping = at((e) => e.event === "agent.pinged" && data(e).ok === true);
    const pingEv = seen[ping];
    const coming =
      !!pingEv && now.getTime() - pingEv.at.getTime() < WAKE_ARRIVES_MS && start < ping;
    if (open || coming || (wakeCommand && this.runner.busy())) return { sent: false, busy: true };
    // New: not handed to it, and not woken for, since the owner approved it.
    const fresh = work.filter((a) => {
      const from = a.decided_at ? new Date(a.decided_at).getTime() : 0;
      return !seen.some(
        (e) =>
          e.at.getTime() >= from &&
          ((e.event === "proposal.dispatched" && e.proposalId === a.id) ||
            (e.event === "agent.pinged" && data(e).ok && data(e).action_ids?.includes(a.id))),
      );
    });
    if (!fresh.length) return { sent: false };
    if (wakeCommand) {
      // Started here, like the daily run: handed over, then the run kept as agent.run_ended.
      const today = localDay(now);
      for (const a of work) {
        await this.db.insert(auditEvent).values({
          userId: this.userId,
          at: now,
          actor: "tidysum",
          event: "proposal.dispatched",
          proposalId: a.id,
          data: { day: today, run: work.length, by: "tidysum", reason: "approved" },
        });
      }
      await noteWoken(this.db, this.userId, now, today, work, "tidysum");
      await this.runner.wake(wakeCommand, WAKE_COMMAND_NOTE)(work);
      return { sent: true };
    }
    if (!wake) return { sent: false };
    let status: number | null = null;
    let error: string | null = null;
    try {
      status = await this.wakeHook(wake, {
        text: wakeText(ids),
        reason: "approved",
        action_ids: ids,
      });
    } catch (err) {
      // Only the kind of failure: fetch's own message can quote the whole address.
      const cause = (err as { cause?: { code?: string } }).cause?.code;
      error = cause ?? ((err as Error).name === "TimeoutError" ? "timed out" : "request failed");
    }
    const ok = status !== null && status >= 200 && status < 300;
    // The URL and token stay out of the log: the token is a secret, and the URL can carry one too.
    await this.db.insert(auditEvent).values({
      userId: this.userId,
      at: now,
      actor: "tidysum",
      event: "agent.pinged",
      proposalId: null,
      data: { action_ids: ids, ok, status, error, reason: "approved", key: wakeKey(wake) },
    });
    if (!ok) console.error(`waking the agent failed: ${error ?? `HTTP ${status}`}`);
    return { sent: ok, ...(status !== null ? { status } : {}) };
  }

  /**
   * The owner's "wake it now": the check-in and everything ready, at once, whatever the hour.
   * With nothing ready it still looks everything over.
   */
  async wakeNow(today: string, now = new Date()): Promise<{ started: number }> {
    const { command } = this.settings();
    if (!command) {
      throw new ScheduleRefused(
        "No agent is set up yet: run `tidysum agent setup`, or set TIDYSUM_AGENT_COMMAND.",
      );
    }
    if (this.runner.busy()) throw new ScheduleRefused("Your agent is still on its last run.");
    const work = agentWork(await listActions(this.agentDb, today), now);
    const day = localDay(now);
    for (const a of work) {
      await this.db.insert(auditEvent).values({
        userId: this.userId,
        at: now,
        actor: "admin",
        event: "proposal.dispatched",
        proposalId: a.id,
        data: { day, run: work.length, by: "owner" },
      });
    }
    await noteWoken(this.db, this.userId, now, day, work, "owner");
    await this.runner.wake(command)(work);
    return { started: work.length };
  }
}

/** How long after the owner's last approval Tidysum starts the agent on it. */
export const APPROVAL_DELAY_MS = 5 * 60_000;

/**
 * Notices the computer slept (decision 0006, item 11): called every minute, it says so when far
 * more time passed since the last call than a minute, so serve can run the schedule at once and
 * a check-in the computer slept through happens on waking, not up to an hour later.
 */
export function sleepWatch(gapMs = 5 * 60_000, start = Date.now()) {
  let last = start;
  return (now = Date.now()): boolean => {
    const slept = now - last > gapMs;
    last = now;
    return slept;
  };
}

/**
 * The first hourly check from `from` that falls in the agent's hours, skipping the day `skip`
 * (today, when everything ready already went to the agent).
 */
export function nextRun(from: Date, hours: [number, number], skip: string | null): Date {
  let t = from;
  for (let i = 0; i < 24 * 3; i++, t = new Date(t.getTime() + 3_600_000)) {
    const hour = t.getHours();
    if (hour >= hours[0] && hour < hours[1] && localDay(t) !== skip) return t;
  }
  return t;
}

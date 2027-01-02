import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { decideAction, listActions, localDay, setActionOrder } from "../src/actions/actions.js";
import { agentLog } from "../src/actions/agentLog.js";
import { checkNote } from "../src/actions/agentRun.js";
import {
  addReminder,
  endReminder,
  listReminders,
  ownerWriter,
  tellReminders,
  updateReminder,
} from "../src/actions/reminders.js";
import { agentPrompt } from "../src/actions/schedule.js";
import { connect } from "../src/db/client.js";
import { appUser, financialPlan, proposal } from "../src/db/schema.js";
import {
  addDecision,
  clearInstructions,
  InstructionsTooLong,
  MAX_INSTRUCTIONS_LENGTH,
  saveEditedInstructions,
  setInstructions,
} from "../src/instructions/instructions.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { approveProposal } from "../src/policy/proposals.js";
import { activatePolicy, loadActivePolicy } from "../src/policy/store.js";

// One record for the owner and every agent (decision 0046).

const owner = connect(inject("databaseUrl"));
const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
const day = (n: number) => localDay(new Date(Date.now() + n * 86_400_000));
const today = () => day(0);

async function newUser(name: string) {
  const [u] = await owner.db
    .insert(appUser)
    .values({ displayName: name })
    .returning({ id: appUser.id });
  if (!u) throw new Error("no user");
  await activatePolicy(owner.db, u.id, policy);
  return {
    id: u.id,
    agentDb: connectAgent(inject("databaseUrl"), u.id),
    proposer: connectProposer(inject("databaseUrl"), u.id),
  };
}
type User = Awaited<ReturnType<typeof newUser>>;

const users: User[] = [];
const clients: Client[] = [];
let me: User;
let other: User;

beforeAll(async () => {
  me = await newUser("One record test");
  other = await newUser("One record test, someone else");
  users.push(me, other);
});

afterAll(async () => {
  for (const c of clients) await c.close();
  for (const u of users) {
    await u.agentDb.end();
    await u.proposer.end();
  }
  await owner.close();
});

async function agentOf(u: User, name = "claude-code") {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(u.agentDb, {
    proposer: u.proposer,
    loadPolicy: () => loadActivePolicy(u.agentDb),
    today,
  }).connect(serverSide);
  const client = new Client({ name, version: "0" });
  await client.connect(clientSide);
  clients.push(client);
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const [first] = res.content as { type: string; text: string }[];
    if (res.isError) throw new Error(first?.text);
    return JSON.parse(first?.text ?? "null");
  };
}

const markdownOf = async (u: User) =>
  (await owner.db.select().from(financialPlan).where(eq(financialPlan.userId, u.id)))[0]?.markdown;

const schedule = (title: string) => ({
  title,
  rationale: "You asked for it, so it is ready for your yes.",
  category: "cash",
  not_before: day(3),
  steps: [{ text: "Set the new rate on the plan's own site", by: "agent" }],
});

describe("reminders", () => {
  it("go straight under Scheduled with no approval, and carry a phone number", async () => {
    const chat = await agentOf(me);
    const r = await chat("add_reminder", {
      what: "Call the 401(k) provider about moving the Roth money",
      on: day(20),
      time: "10:00",
      details: "Call 1-800-555-0100.\nAsk: is there a fee each time?",
    });
    expect(r).toMatchObject({ state: "scheduled", on: day(20), time: "10:00", told: false });
    expect(r.details).toContain("1-800-555-0100");
    const actions = await listActions(me.agentDb, today());
    expect(actions.queue).toEqual([]);
    // The same one twice, a day gone by, a bad time, an account number.
    await expect(chat("add_reminder", { what: r.what.toUpperCase(), on: day(20) })).rejects.toThrow(
      /already a reminder/,
    );
    await expect(chat("add_reminder", { what: "Too late", on: day(-1) })).rejects.toThrow(/passed/);
    await expect(
      chat("add_reminder", { what: "Bad time", on: day(1), time: "25:00" }),
    ).rejects.toThrow(/HH:MM/);
    await expect(
      chat("add_reminder", { what: "Check account 123456789012", on: day(1) }),
    ).rejects.toThrow(/account numbers/);
    // The same words on another day are another reminder.
    const next = await chat("add_reminder", { what: r.what, on: day(50) });
    expect(next.id).not.toBe(r.id);
    await chat("update_reminder", { id: next.id, status: "dropped" });
    // Another day moves it, and nobody else sees it.
    const moved = await chat("update_reminder", { id: r.id, on: day(25) });
    expect(moved).toMatchObject({ on: day(25), time: "10:00", details: r.details });
    expect(await listReminders(other.agentDb)).toEqual([]);
    await expect(
      (await agentOf(other))("update_reminder", { id: r.id, status: "done" }),
    ).rejects.toThrow(/No reminder/);
  });

  it("tell the owner once, at their time, and end with what came of it", async () => {
    const chat = await agentOf(me);
    const r = await chat("add_reminder", { what: "Pay the gardener", on: day(1), time: "15:30" });
    const sent: string[] = [];
    const notify = async (_: string, body: string) => void sent.push(body);
    const at = (h: number, m: number, n = 1) => {
      const d = new Date(Date.now() + n * 86_400_000);
      d.setHours(h, m, 0, 0);
      return d;
    };
    expect(await tellReminders(owner.db, me.agentDb, me.id, notify, at(15, 29))).toEqual([]);
    expect(await tellReminders(owner.db, me.agentDb, me.id, notify, at(15, 30))).toEqual([r.id]);
    expect(await tellReminders(owner.db, me.agentDb, me.id, notify, at(15, 31))).toEqual([]);
    expect(sent).toEqual(["Pay the gardener"]);
    // More details, or the same day again, don't tell them twice.
    await chat("update_reminder", { id: r.id, on: day(1), details: "In cash." });
    expect(await tellReminders(owner.db, me.agentDb, me.id, notify, at(15, 32))).toEqual([]);
    // A computer asleep all day tells them the next morning; moved to another day, it tells again.
    await chat("update_reminder", { id: r.id, on: day(2) });
    expect(await tellReminders(owner.db, me.agentDb, me.id, notify, at(8, 0, 3))).toEqual([r.id]);
    const due = (await listReminders(me.agentDb, { now: at(8, 0, 3) })).find((m) => m.id === r.id);
    expect(due).toMatchObject({ state: "due", told: true });

    await expect(chat("update_reminder", { id: r.id, outcome: "Paid" })).rejects.toThrow(/status/);
    const done = await chat("update_reminder", {
      id: r.id,
      status: "done",
      outcome: "Paid in cash",
    });
    expect(done).toMatchObject({ state: "done", outcome: "Paid in cash" });
    await expect(chat("update_reminder", { id: r.id, on: day(4) })).rejects.toThrow(/already done/);
    expect(await endReminder(owner.db, me.agentDb, me.id, r.id, "dropped")).toBe(false);

    const second = await chat("add_reminder", { what: "Renew the passport", on: day(5) });
    expect(await endReminder(owner.db, other.agentDb, other.id, second.id, "done")).toBe(false);
    expect(await endReminder(owner.db, me.agentDb, me.id, second.id, "done")).toBe(true);
    const log = await agentLog(me.agentDb, { everyone: true });
    expect(log.events.find((e) => e.event === "reminder.done" && e.actor === "admin")?.title).toBe(
      "Renew the passport",
    );
    expect(log.events.find((e) => e.event === "reminder.told")?.title).toBe("Pay the gardener");
  });
});

describe("the owner's own reminders", () => {
  it("are added and changed on the page with no agent and no approval, and agents see them", async () => {
    const u = await newUser("One record test, by hand");
    users.push(u);
    const mine = ownerWriter(owner.db, u.id);
    const r = await addReminder(u.agentDb, mine, {
      what: "Call the insurer",
      on: day(3),
      time: "14:30",
      details: "1-800-555-0100",
    });
    expect(r).toMatchObject({ state: "scheduled", time: "14:30", saved_by: "admin" });
    await expect(
      addReminder(u.agentDb, mine, { what: "call the insurer", on: day(3) }),
    ).rejects.toThrow("You already have that reminder on that day.");
    await updateReminder(u.agentDb, mine, { id: r.id, on: day(4), details: "" });
    expect(await listReminders(u.agentDb)).toMatchObject([
      { id: r.id, on: day(4), time: "14:30", details: null },
    ]);
    await updateReminder(u.agentDb, mine, { id: r.id, what: "Call the new insurer" });
    // Nobody else can change it, and it is never an action.
    await expect(
      updateReminder(other.agentDb, ownerWriter(owner.db, other.id), { id: r.id, on: day(5) }),
    ).rejects.toThrow(/No reminder/);
    const actions = await listActions(u.agentDb, today());
    expect([...actions.queue, ...actions.scheduled]).toEqual([]);
    const seen = await (await agentOf(u))("catch_up");
    expect(seen.reminders).toMatchObject([{ id: r.id, on: day(4) }]);
    expect(
      seen.owner_did_in_tidysum.changes.map((c: { what: string; about: string }) => [
        c.what,
        c.about,
      ]),
    ).toEqual([
      ["changed a reminder", "Call the new insurer"],
      ["changed a reminder", "Call the insurer"],
      ["set a reminder", "Call the insurer"],
    ]);
    const log = await agentLog(u.agentDb, { everyone: true });
    expect(log.events.find((e) => e.event === "reminder.added")).toMatchObject({
      actor: "admin",
      title: "Call the insurer",
    });
  });
});

describe("where the owner isn't at the computer", () => {
  it("their today can be this clock's yesterday, and the tool promises no notification", async () => {
    const away = await newUser("One record test, hosted");
    users.push(away);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createTidysumMcpServer(away.agentDb, {
      proposer: away.proposer,
      loadPolicy: () => loadActivePolicy(away.agentDb),
      hosted: true,
    }).connect(serverSide);
    const client = new Client({ name: "x", version: "0" });
    await client.connect(clientSide);
    clients.push(client);
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "add_reminder")?.description).toMatch(/no notification/);
    const add = async (on: string) =>
      (await client.callTool({ name: "add_reminder", arguments: { what: "Water the plants", on } }))
        .isError ?? false;
    expect(await add(day(-2))).toBe(true);
    expect(await add(day(-1))).toBe(false);
    const [m] = await listReminders(away.agentDb);
    expect(m?.state).toBe("due");
    await endReminder(owner.db, away.agentDb, away.id, m?.id ?? 0, "dropped");
  });
});

describe("what was said about an action", () => {
  it("is a yes only to the action as it was, and leads only until the list is put in order", async () => {
    const u = await newUser("One record test, a yes");
    users.push(u);
    const chat = await agentOf(u);
    const a = await chat("schedule_action", schedule("Move five hundred dollars to savings"));
    const b = await chat("schedule_action", schedule("Lower the other rate"));
    const ids = async () => (await listActions(u.agentDb, today())).queue.map((x) => x.id);
    const yes = async (id: string) =>
      (await listActions(u.agentDb, today())).queue.find((x) => x.id === id)?.said?.owner?.yes;
    const sayYes = (id: string) =>
      chat("note_on_action", { id, owner_said: "Yes, do it", said_yes: true });
    await sayYes(a.id);
    expect(await yes(a.id)).toBe(true);
    await setActionOrder(owner.db, u.id, [b.id, a.id]);
    expect(await ids()).toEqual([b.id, a.id]);
    await sayYes(a.id);
    expect(await ids()).toEqual([a.id, b.id]);
    // Reworded by the agent, it isn't what they said yes to.
    await chat("reword_action", { id: a.id, title: "Move everything to the new broker" });
    expect(await yes(a.id)).toBe(false);
    await sayYes(a.id);
    expect(await yes(a.id)).toBe(true);
    // Nor once Tidysum redraws it in place with much more money; a little drift is still it.
    const redraw = (title: string) =>
      owner.db.update(proposal).set({ title }).where(eq(proposal.id, a.id));
    await redraw("Move $1,000 to savings");
    await sayYes(a.id);
    await redraw("Move $1,020 to savings");
    expect(await yes(a.id)).toBe(true);
    await redraw("Move $48,000 to savings");
    expect(await yes(a.id)).toBe(false);
  });

  it("shows on it, puts a yes first, and approves nothing", async () => {
    const chat = await agentOf(me);
    const first = await chat("schedule_action", schedule("Lower the plan's rate"));
    const second = await chat("schedule_action", schedule("Raise the plan's rate"));
    await chat("order_actions", { ids: [first.id, second.id] });
    await expect(chat("note_on_action", { id: second.id })).rejects.toThrow(/owner_said/);
    await expect(
      chat("note_on_action", { id: second.id, note: "Waiting", said_yes: true }),
    ).rejects.toThrow(/quote/);
    const r = await chat("note_on_action", {
      id: second.id,
      owner_said: "just go ahead and do it",
      said_yes: true,
      note: "It goes in tomorrow: the plan takes one change a day.",
    });
    expect(r.state).toBe("proposed");
    expect(r.next).toMatch(/only their click/);
    let { queue } = await listActions(me.agentDb, today());
    expect(queue.map((a) => a.id)).toEqual([second.id, first.id]);
    expect(queue[0]).toMatchObject({
      state: "proposed",
      said: {
        owner: { text: "just go ahead and do it", yes: true, by: "mcp:claude-code" },
        agent: { text: "It goes in tomorrow: the plan takes one change a day." },
      },
    });
    await expect(chat("start_action", { id: second.id })).rejects.toThrow(/hasn't approved/);

    // The yes was to the action as it stood: changed since, it no longer counts as one.
    await chat("revise_action", {
      id: second.id,
      reason: "The plan's limit changed.",
      steps: [{ text: "Set the other rate on the plan's own site", by: "agent" }],
    });
    ({ queue } = await listActions(me.agentDb, today()));
    expect(queue.map((a) => a.id)).toEqual([first.id, second.id]);
    expect(queue[1]?.said?.owner).toMatchObject({ text: "just go ahead and do it", yes: false });

    // Nor after the owner took an approval back; a later word replaces it.
    await chat("note_on_action", { id: first.id, owner_said: "yes", said_yes: true });
    expect(
      (await approveProposal(owner.db, me.agentDb, me.id, first.id, today(), "admin")).approved,
    ).toBe(true);
    const note = "The total here leaves out after-tax money.";
    await chat("note_on_action", { id: first.id, note });
    await chat("note_on_action", { id: first.id, note: "Still waiting for its day." });
    const { scheduled } = await listActions(me.agentDb, today());
    expect(scheduled[0]).toMatchObject({ id: first.id, state: "approved" });
    await decideAction(owner.db, me.id, first.id, "start_now", "admin", today());
    const started = await chat("start_action", { id: first.id });
    expect(started.said.map((x: { who: string; text: string }) => [x.who, x.text])).toEqual([
      ["owner", "yes"],
      ["agent", note],
      ["agent", "Still waiting for its day."],
    ]);
    await decideAction(owner.db, me.id, first.id, "unapprove", "admin", today());
    ({ queue } = await listActions(me.agentDb, today()));
    expect(queue.find((a) => a.id === first.id)?.said?.owner?.yes).toBe(false);
    await expect(
      (await agentOf(other))("note_on_action", { id: first.id, note: "Hello" }),
    ).rejects.toThrow(/No action/);
  });
});

describe("decisions", () => {
  it("are added by an agent as a line, and nothing else of the instructions changes", async () => {
    const before =
      "# Mine\n\n## Rules\n\n1. Keep it simple.\n\n## What I decided\n\n- 2026-12-01: No new cards.\n\n## Later\n\nAsk me.";
    await setInstructions(owner.db, me.id, before);
    const chat = await agentOf(me);
    const r = await chat("record_decision", { decision: "Keep  the old\naccount open." });
    expect(r).toMatchObject({ recorded: true, new: true, on: today() });
    expect(await markdownOf(me)).toBe(
      before.replace(
        "No new cards.\n",
        `No new cards.\n- ${today()}: Keep the old account open.\n`,
      ),
    );
    expect(await chat("record_decision", { decision: "Keep the old account open." })).toMatchObject(
      { new: false },
    );
    await expect(chat("record_decision", { decision: "My number is 123-45-6789" })).rejects.toThrow(
      /Social Security/,
    );
    // The role behind the agent can only add a line, signed as an agent, for its own user.
    await expect(me.proposer.query("update financial_plan set markdown = 'x'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      me.proposer.query("select tidysum_add_decision('x', current_date, 'admin')"),
    ).rejects.toThrow(/signs as/);
    await expect(
      me.agentDb.query("select tidysum_add_decision('x', current_date, 'mcp:x')"),
    ).rejects.toThrow(/permission denied/);
    expect(await markdownOf(other)).toBeUndefined();
    // Nothing the session makes for itself stands in for what the function calls.
    const [fn] = (
      await owner.db.execute(
        "select proconfig::text as config from pg_proc where proname = 'tidysum_add_decision'",
      )
    ).rows;
    expect(fn?.config).toMatch(/pg_catalog, public, pg_temp/);
  });

  it("read the same whichever way they were added", async () => {
    for (const start of [
      null,
      "Just one line.",
      "## What I decided",
      "## What I decided\n\n- 2026-12-01: A.\n\n\n",
      "# X\n\n## what i decided\n\nSome words.\n\n# Y\n\nEnd.",
    ]) {
      const results: (string | undefined)[] = [];
      for (const [u, add] of [
        [me, () => addDecision(owner.db, me.id, { text: "B.", on: "2026-12-02", by: "cli" })],
        [
          other,
          () => other.proposer.query("select tidysum_add_decision('B.', '2026-12-02', 'mcp:test')"),
        ],
      ] as const) {
        if (start === null) await clearInstructions(owner.db, u.id);
        else await setInstructions(owner.db, u.id, start);
        await add();
        results.push((await markdownOf(u))?.trim());
      }
      expect(results[1]).toBe(results[0]);
      expect(results[0]).toContain("- 2026-12-02: B.");
    }
  });

  it("survive an edit that was open when they were recorded, but not one that removes them", async () => {
    const was = "## Rules\n\nOld rule.\n\n## What I decided\n\n- 2026-12-01: A.";
    await setInstructions(owner.db, me.id, was);
    await (await agentOf(me))("record_decision", { decision: "C.C.", on: "2026-12-03" });
    await saveEditedInstructions(owner.db, me.id, was.replace("Old", "New"), was);
    const now = await markdownOf(me);
    expect(now).toBe(`${was.replace("Old", "New")}\n- 2026-12-03: C.C.`);
    await saveEditedInstructions(owner.db, me.id, was, now);
    expect(await markdownOf(me)).toBe(was);
    // Too long with what came in meanwhile: refused in words, and nothing is lost.
    await (await agentOf(me))("record_decision", { decision: "D.D.", on: "2026-12-04" });
    const full = `${was}\n\n## More\n\n${"x".repeat(MAX_INSTRUCTIONS_LENGTH - was.length - 15)}`;
    await expect(saveEditedInstructions(owner.db, me.id, full, was)).rejects.toThrow(
      InstructionsTooLong,
    );
    expect(await markdownOf(me)).toContain("D.D.");
    await saveEditedInstructions(owner.db, me.id, was, undefined);
  });
});

describe("catching up", () => {
  it("gives any agent what was decided, done on the page and waiting", async () => {
    const r = await (await agentOf(me, "another-agent"))("catch_up");
    expect(r.decided[0]).toEqual({ on: "2026-12-01", text: "A." });
    expect(
      r.owner_did_in_tidysum.changes.map((c: { what: string; about: string }) => [c.what, c.about]),
    ).toEqual(
      expect.arrayContaining([
        ["withdrew their approval", "Lower the plan's rate"],
        ["approved", "Lower the plan's rate"],
        ["did what a reminder was for", "Renew the passport"],
      ]),
    );
    expect(r.waiting_for_approval).toHaveLength(2);
    expect(r.waiting_for_approval[0].said.owner.text).toBeTruthy();
    expect(r.reminders.some((m: { state: string }) => m.state === "scheduled")).toBe(true);
    expect(r.write_back).toMatch(/record_decision/);
    const theirs = await (await agentOf(other))("catch_up");
    expect(theirs).toMatchObject({ waiting_for_approval: [], reminders: [] });
  });

  it("is the first thing every agent is told to do", async () => {
    expect(agentPrompt([])).toMatch(/First call catch_up/);
    const skill = readFileSync(
      new URL("../skills/tidysum-actions/SKILL.md", import.meta.url),
      "utf8",
    );
    for (const tool of ["catch_up", "record_decision", "note_on_action", "add_reminder"]) {
      expect(skill).toContain(tool);
      expect(agentPrompt([])).toContain(tool);
    }
  });
});

describe("notes", () => {
  it("let a day and a phone number through, never an account number", () => {
    expect(checkNote("Goes in on 2027-01-02.")).toBe("Goes in on 2027-01-02.");
    for (const phone of [
      "1-800-555-0100",
      "(212) 555-0100",
      "+1 212 555 0100",
      "+44 20 7946 0958",
      "+44 (0)20 7946 0958",
      "+49 30 123456",
      "+442079460958",
      "+33 1 23 45 67 89",
      "+12125550100",
    ]) {
      expect(checkNote(`Call ${phone} then`)).toContain(phone);
      expect(checkNote(`Call them on ${phone}.`)).toContain(phone);
      expect(checkNote(`Call ${phone} 9am-5pm`)).toContain(phone);
      expect(checkNote(`Call ${phone} 24/7, or go in`)).toContain(phone);
      expect(() => checkNote(`account number ${phone}`)).toThrow();
      expect(() => checkNote(`${phone} 1234 5678`)).toThrow();
    }
    for (const fine of [
      "Call 1-800-555-0100\n1. Ask the fee.",
      "Chase cards: 1-800-555-0100 or 212.555.0100.",
      "Ask to close the account.\n1-800-555-0100",
      "1-800-555-0100\n1-800-555-0101",
      "Call Chase about the account 1-800-555-0100",
      "Have your account number ready and call 212-555-0100",
      "Call by Jan 31 800-555-0100",
      "(800)-555-0100",
      "800-555-0100 8-5",
      "800-555-0100 24 hours a day",
    ]) {
      expect(checkNote(fine)).toBe(fine);
    }
    for (const secret of [
      "123-45-6789",
      "4111 1111 1111 1111",
      "+4111 1111 1111 1111",
      "+411 1111 1111 1111 1",
      "123456",
      "+123456",
      "18005550100",
      "2027-01-02-123456",
      "account 0012 345 678 9012",
      "1234 567 890 1234 567 890 1234",
      "411 111 1111 1111",
      "card 4111 111-111-1111 11",
      "card 4212 212-212-2122 11",
      "routing 021 000 0210",
      "code 1234 555-123-4567",
      "acct 223-456-7890",
      "account number: 223-456-7890",
      "your verification PIN 482-913-5521",
      "passcode 482-913-5521",
      "card number 212-555-0100",
      "policy no. 482-913-5521",
      "the account number for the rollover is 212-555-0100",
      "Social Security number +482-91-3552",
      "12-212-555-0100",
    ]) {
      expect(() => checkNote(`It is ${secret}`)).toThrow(/phone number is fine/);
    }
  });
});

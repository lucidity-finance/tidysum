import { and, eq } from "drizzle-orm";
import { afterAll, describe, expect, inject, it } from "vitest";
import type { AddBrokersFn, BrokerAdd } from "../src/agentSetup.js";
import { connect } from "../src/db/client.js";
import { appUser, auditEvent, item } from "../src/db/schema.js";
import { addLinkedBrokers, TOOL_ADDED, TOOL_SEEN } from "../src/tools/brokerAdds.js";

const owner = connect(inject("databaseUrl"));
afterAll(() => owner.close());

// A user of its own: audit events can't be deleted.
async function newUser(name: string, institutions: string[]) {
  const [u] = await owner.db
    .insert(appUser)
    .values({ displayName: name })
    .returning({ id: appUser.id });
  if (!u) throw new Error("no user");
  for (const [i, institutionName] of institutions.entries()) {
    await owner.db.insert(item).values({
      userId: u.id,
      source: "plaid",
      plaidItemId: `brokers-${u.id}-${i}`,
      institutionName,
    });
  }
  return u.id;
}

/** A fake computer: Claude Code and Cursor connected; what each pass was asked to do. */
function fakeAdd(result: (agent: string, tool: string) => BrokerAdd["result"]) {
  const asked: string[][] = [];
  const add: AddBrokersFn = async ({ tools, skip }) => {
    const out: BrokerAdd[] = [];
    for (const agent of ["claude-code", "cursor"]) {
      for (const k of tools) {
        if (skip?.(agent, k.id)) continue;
        const r = result(agent, k.id);
        out.push({
          agent,
          agentName: agent === "cursor" ? "Cursor" : "Claude Code",
          tool: k.id,
          toolName: k.name ?? k.id,
          server: k.add.name,
          result: r,
          line: r,
          ...(r === "added" ? { sign_in: `sign in on ${agent}` } : {}),
        });
      }
    }
    asked.push(out.map((r) => `${r.agent} ${r.tool}`));
    return out;
  };
  return { add, asked };
}

const events = (userId: string) =>
  owner.db
    .select({ event: auditEvent.event, actor: auditEvent.actor, data: auditEvent.data })
    .from(auditEvent)
    .where(and(eq(auditEvent.userId, userId)));

describe("linked brokers' own MCP servers", () => {
  it("adds a linked broker's server once per agent, and remembers what was there", async () => {
    const userId = await newUser("Brokers test", ["Robinhood", "SoFi"]);
    const f = fakeAdd((agent) => (agent === "cursor" ? "has" : "added"));
    expect(await addLinkedBrokers(owner.db, userId, { env: {}, add: f.add })).toEqual({
      added: 1,
      failed: 0,
    });
    expect(f.asked[0]).toEqual(["claude-code robinhood-trading", "cursor robinhood-trading"]);
    const recorded = await events(userId);
    expect(recorded.map((e) => e.event).sort()).toEqual([TOOL_ADDED, TOOL_SEEN]);
    expect(recorded.find((e) => e.event === TOOL_ADDED)).toMatchObject({
      actor: "tidysum",
      data: {
        agent: "Claude Code",
        agent_id: "claude-code",
        tool: "robinhood-trading",
        tool_name: "Robinhood trading",
        server: "robinhood-trading",
        sign_in: "sign in on claude-code",
      },
    });
    // Next pass: both handled, so an entry the owner removes later stays removed.
    expect(await addLinkedBrokers(owner.db, userId, { env: {}, add: f.add })).toEqual({
      added: 0,
      failed: 0,
    });
    expect(f.asked[1]).toEqual([]);
  });

  it("tries a failed add again, and does nothing with no broker linked or when turned off", async () => {
    const userId = await newUser("Brokers test, failing", ["Webull"]);
    const f = fakeAdd(() => "failed");
    expect(await addLinkedBrokers(owner.db, userId, { env: {}, add: f.add })).toEqual({
      added: 0,
      failed: 2,
    });
    expect(await events(userId)).toEqual([]);
    await addLinkedBrokers(owner.db, userId, { env: {}, add: f.add });
    expect(f.asked).toHaveLength(2);
    expect(f.asked[1]).toEqual(["claude-code webull", "cursor webull"]);

    const off = fakeAdd(() => "added");
    await addLinkedBrokers(owner.db, userId, {
      env: { TIDYSUM_ADD_BROKERS: "off" },
      add: off.add,
    });
    const bank = await newUser("Brokers test, a bank only", ["Public Service Credit Union"]);
    await addLinkedBrokers(owner.db, bank, { env: {}, add: off.add });
    // Public's server places orders without asking: only the owner's own `agent add` adds it.
    const pub = await newUser("Brokers test, Public", ["Public.com"]);
    await addLinkedBrokers(owner.db, pub, { env: {}, add: off.add });
    // A broker disconnected, or only imported from a file, isn't linked.
    const gone = await newUser("Brokers test, disconnected", ["Robinhood"]);
    await owner.db.update(item).set({ status: "disconnected" }).where(eq(item.userId, gone));
    await addLinkedBrokers(owner.db, gone, { env: {}, add: off.add });
    expect(off.asked).toEqual([]);
  });

  it("doesn't remember what it couldn't write, so a later release can add it", async () => {
    const userId = await newUser("Brokers test, Schwab", ["Charles Schwab"]);
    const f = fakeAdd((agent) => (agent === "cursor" ? "unsupported" : "manual"));
    await addLinkedBrokers(owner.db, userId, { env: {}, add: f.add });
    await addLinkedBrokers(owner.db, userId, { env: {}, add: f.add });
    expect(f.asked[1]).toEqual(["claude-code schwab", "cursor schwab"]);
    expect(await events(userId)).toEqual([]);
  });
});

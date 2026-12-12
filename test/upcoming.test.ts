import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import { account, appUser, balanceSnapshot, item, plannedMoney } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";

// The upcoming-money ledger through the database and the agent's tools (decision 0040).

const TODAY = "2026-12-12";
const owner = connect(inject("databaseUrl"));
const policy = parsePolicy({
  version: 1,
  cash: { buffer: { bills_until_payday: true, plus: "1000.00" }, tolerance: "100" },
});
const pools: { end(): Promise<void> }[] = [];
const clients: Client[] = [];
let userId: string;
let call: (tool: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
let proposer: ReturnType<typeof connectProposer>;

beforeAll(async () => {
  const [u] = await owner.db
    .insert(appUser)
    .values({ displayName: "Upcoming money" })
    .returning({ id: appUser.id });
  if (!u) throw new Error("no user");
  userId = u.id;
  await activatePolicy(owner.db, u.id, policy);
  const [it] = await owner.db
    .insert(item)
    .values({ userId, source: "plaid", plaidItemId: `upcoming-${userId}`, institutionName: "SoFi" })
    .returning();
  if (!it) throw new Error("no item");
  const [bank] = await owner.db
    .insert(account)
    .values({ userId, itemId: it.id, name: "Savings", type: "depository", subtype: "savings" })
    .returning();
  if (!bank) throw new Error("no account");
  await owner.db.insert(balanceSnapshot).values({
    userId,
    accountId: bank.id,
    current: "5000.00",
    available: "5000.00",
    asOf: new Date(`${TODAY}T08:00:00Z`),
  });
  const agentDb = connectAgent(inject("databaseUrl"), userId);
  proposer = connectProposer(inject("databaseUrl"), userId);
  pools.push(agentDb, proposer);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(
    agentDb,
    { proposer, loadPolicy: async () => policy, today: () => TODAY },
    { loadCatalog: async () => ({ version: 1, products: [] }) as never, today: () => TODAY },
  ).connect(serverSide);
  const client = new Client({ name: "claude-code", version: "0" });
  await client.connect(clientSide);
  clients.push(client);
  call = async (tool, args = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const [first] = res.content as { type: string; text: string }[];
    if (res.isError) throw new Error(first?.text);
    return JSON.parse(first?.text ?? "null");
  };
});

afterAll(async () => {
  for (const c of clients) await c.close();
  for (const p of pools) await p.end();
  await owner.close();
});

describe("the upcoming-money ledger for agents", () => {
  it("writes down a one-off the buffer then holds, and takes back only the agent's own", async () => {
    const before = await call("get_upcoming_money");
    expect(before).toMatchObject({ bank_cash_today: "5000.00", buffer: { amount: "1000.00" } });

    const added = await call("add_upcoming_money", {
      date: "2026-12-20",
      amount: "1200.00",
      direction: "out",
      label: "Flights home",
    });
    expect(added).toMatchObject({ saved: true });
    expect(
      await call("add_upcoming_money", {
        date: "2026-12-01",
        amount: "10",
        direction: "out",
        label: "Too late",
      }),
    ).toMatchObject({ saved: false });

    const after = await call("get_upcoming_money");
    expect(after.buffer).toMatchObject({ amount: "2200.00" });
    expect(after.entries).toEqual([
      expect.objectContaining({
        date: "2026-12-20",
        direction: "out",
        amount: "1200.00",
        label: "Flights home",
        kind: "planned",
        added_by: "agent",
        id: added.id,
      }),
    ]);
    expect(after.low_point).toEqual({
      date: "2026-12-20",
      balance: "3800.00",
      through: "2027-02-12",
    });
    // A one-off past the two months is listed apart, so it isn't written down twice.
    const far = await call("add_upcoming_money", {
      date: "2027-04-15",
      amount: "2500",
      direction: "out",
      label: "Tax bill",
    });
    expect((await call("get_upcoming_money")).later).toEqual([
      expect.objectContaining({ id: far.id, label: "Tax bill", amount: "2500.00" }),
    ]);
    expect(await call("remove_upcoming_money", { id: far.id })).toMatchObject({ removed: true });
    // Only the owner's own accounts.
    expect(
      await call("add_upcoming_money", {
        date: "2026-12-21",
        amount: "5",
        direction: "out",
        label: "Somewhere else",
        account_id: "00000000-0000-4000-8000-00000000abcd",
      }),
    ).toMatchObject({ saved: false });

    // What the owner wrote down is theirs: the agent can't take it back or write as them.
    const [mine] = await owner.db
      .insert(plannedMoney)
      .values({
        userId,
        date: "2026-12-22",
        amount: "50.00",
        direction: "out",
        label: "Owner's own",
        addedBy: "owner",
      })
      .returning();
    expect(await call("remove_upcoming_money", { id: mine?.id })).toMatchObject({
      removed: false,
    });
    await expect(
      proposer.query(
        `insert into planned_money (user_id, date, amount, direction, label, added_by)
         values (tidysum_session_user(), '2026-12-23', 1, 'out', 'x', 'owner')`,
      ),
    ).rejects.toThrow();

    expect(await call("remove_upcoming_money", { id: added.id })).toMatchObject({
      removed: true,
    });
    const [gone] = await owner.db
      .select()
      .from(plannedMoney)
      .where(eq(plannedMoney.id, added.id as string));
    expect(gone?.removedAt).not.toBeNull();
    expect((await call("get_upcoming_money")).buffer).toMatchObject({ amount: "1050.00" });
  });
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Big from "big.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { listActions } from "../src/actions/actions.js";
import { agentPrompt } from "../src/actions/schedule.js";
import { connect } from "../src/db/client.js";
import { account, appUser, balanceSnapshot, item } from "../src/db/schema.js";
import {
  buildIdeas,
  type Considered,
  IDEA_PREFIX,
  ideaNotes,
  readIdeas,
  restepIdeaActions,
} from "../src/ideas/ideas.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { compareWithSpare } from "../src/misallocation/detect.js";
import { arbitrate } from "../src/plan/arbitrate.js";
import { fitBeside, ideaClaims } from "../src/plan/plan.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy, loadActivePolicy } from "../src/policy/store.js";
import { parseCatalog } from "../src/products/catalog.js";
import { type CashAccountFacts, compareProducts } from "../src/products/compare.js";
import { setDepositChoice } from "../src/products/depositChoices.js";
import { watchList } from "../src/products/watching.js";

// Ideas for the owner's agent (decision 0042): a better account beside the owner's own pick, worth
// a clear margin, reaches the agent to weigh at its check-in; it suggests it or passes with why.

const TODAY = "2026-12-14";

function product(
  id: string,
  name: string,
  apy: string,
  conditional?: { apy: string; paycheck: boolean },
) {
  return {
    id,
    provider: `${name} Inc.`,
    institutions: [id],
    name,
    kind: "savings",
    insurance: "FDIC",
    apy: [{ from: "0", apy }],
    ...(conditional
      ? {
          conditional_apy: {
            apy: [{ from: "0", apy: conditional.apy }],
            requires: "A paycheck of $1,000 or more",
            ...(conditional.paycheck ? { direct_deposit_enough: true } : {}),
          },
        }
      : {}),
    monthly_fee: "0",
    overdraft_fees: false,
    source_url: `https://${id}.example/rates`,
    rates_as_of: "2026-12-01",
    verified_on: "2026-12-10",
  };
}

const catalog = parseCatalog({
  version: 1,
  products: [
    product("pick-bank", "Pick Savings", "0.80", { apy: "3.30", paycheck: true }),
    // 6.00% with a paycheck there: 2.70 points more on 4,000 is 108 a year; 4.00% plain is 28.
    product("zoom-bank", "Zoom Money", "4.00", { apy: "6.00", paycheck: true }),
    // 6.00% only with a subscription: counted at its plain 4.50%, 48 a year, under the bar.
    product("sub-bank", "Sub Savings", "4.50", { apy: "6.00", paycheck: false }),
    // 5.00% plain: 68 a year, no conditions.
    product("plain-bank", "Plain Savings", "5.00"),
  ],
});

const savings: CashAccountFacts = {
  id: "00000000-0000-4000-8000-000000000701",
  name: "Pick Savings",
  institution_name: "pick-bank",
  subtype: "savings",
  currency: "USD",
  latest_balance: "4000.00",
  today_balance: "4000.00",
  average_balance: "4000.00",
  balance_days: 90,
  first_transaction: "2024-01-01",
  interest: "0",
  maintenance_fees: "0",
  overdraft_fees: "0",
  chosen_product_id: null,
};
const checking: CashAccountFacts = {
  ...savings,
  id: "00000000-0000-4000-8000-000000000702",
  name: "TOTAL CHECKING",
  institution_name: "Chase",
  subtype: "checking",
  chosen_product_id: "pick-bank",
  latest_balance: "0.00",
  today_balance: "0.00",
  average_balance: "0.00",
};

function inputs(over: Partial<Parameters<typeof buildIdeas>[0]> = {}) {
  const comparison = compareProducts(catalog, [savings, checking], TODAY);
  return {
    today: TODAY,
    catalog,
    watching: watchList(catalog, comparison, new Map(), [], new Map(), TODAY),
    accounts: comparison.accounts,
    covered: new Set<string>(),
    held: [],
    passes: new Map<string, Considered>(),
    actions: new Map(),
    ...over,
  };
}

const ZOOM = `${IDEA_PREFIX}account:zoom-bank`;
const PLAIN = `${IDEA_PREFIX}account:plain-bank`;

describe("ideas for the agent", () => {
  it("lists accounts beside the owner's pick that add a clear margin, with why Tidysum held off", () => {
    const { ideas } = buildIdeas(inputs());
    // Zoom counts its 6.00% (the paycheck alone meets it); Sub only its plain 4.50%, under 50.
    expect(ideas.map((i) => [i.key, i.annual_value, i.annual_value_as_is])).toEqual([
      [ZOOM, "108.00", "28.00"],
      [PLAIN, "68.00", "68.00"],
    ]);
    const zoom = ideas[0];
    expect(zoom).toMatchObject({
      status: "to_decide",
      apy: "6.00",
      needs: "A paycheck of $1,000 or more",
      paycheck_meets_it: true,
      changes_your_pick: { account_id: savings.id, name: "Pick Savings" },
      from: [{ account_id: savings.id, name: "Pick Savings", amount: "4000" }],
    });
    expect(zoom?.why_not_an_action.join(" ")).toMatch(/You picked Pick Savings/);
    expect(zoom?.why_not_an_action.join(" ")).toMatch(/never move a paycheck/);
    expect(zoom?.steps.map((s) => s.text)).toEqual([
      "Check that Zoom Money is open to you and still pays 6.00%",
      "Open a Zoom Money account",
      "Link the new account on the Accounts page",
      "Send your paycheck's direct deposit to it, which its 6.00% needs",
      // Pick Savings' own 3.30% needs the paycheck that's leaving: all of it moves, bills first.
      "Move the bills and autopays paid from Pick Savings to it",
      "Once the paycheck lands there, move everything in Pick Savings into it (about $4,000 today)",
      "Write down in your instructions that Zoom Money replaces Pick Savings as where your cash lives",
    ]);
    // A plain rate needs no paycheck step.
    expect(ideas[1]?.steps.some((s) => /paycheck/.test(s.text))).toBe(false);
  });

  it("takes off what the pick's kept floor loses once its paycheck rate goes", () => {
    const comparison = compareProducts(catalog, [{ ...savings }, checking], TODAY);
    const pick = comparison.accounts.find((a) => a.account_id === savings.id);
    if (!pick) throw new Error("no pick");
    // The pick keeps 1,000 for its job: that stays, at 0.80% instead of 3.30% (25 a year).
    const accounts = comparison.accounts.map((a) =>
      a === pick ? { ...a, keep: "1000.00", movable: "3000.00" } : a,
    );
    const zoom = buildIdeas({ ...inputs(), accounts }).ideas.find((i) => i.key === ZOOM);
    expect(zoom?.annual_value).toBe("83.00");
    expect(zoom?.catches.join(" ")).toMatch(/drops to its 0\.80% on the \$1,000 it keeps/);
    expect(zoom?.steps.map((s) => s.text)).toContain(
      "Once the paycheck lands there, move what's above the $1,000 Pick Savings keeps into it (about $3,000 today); Pick Savings stays open",
    );
  });

  it("prices a waiting suggestion on the cash left after the plan's own moves, however small", () => {
    // The spare cash takes 3,000 of the pick's 4,000 out first: 1,000 is left to move.
    const comparison = compareProducts(catalog, [savings, checking], TODAY);
    const out = new Map([[savings.id, new Big("3000")]]);
    const watching = watchList(catalog, comparison, out, [], new Map(), TODAY);
    const leaving = { [savings.id]: "3000.00" };
    const base = { ...inputs(), watching, leaving };
    // Worth 27 a year now: not an idea of its own any more...
    expect(buildIdeas(base).ideas.find((i) => i.key === ZOOM)).toBeUndefined();
    // ...but a suggestion already waiting follows it, priced and stepped on what's left.
    const actions = new Map([
      [ZOOM, { id: "a1", state: "proposed", at: "2026-12-14T12:00:00.000Z", value: "108.00" }],
    ]);
    const zoom = buildIdeas({ ...base, actions }).ideas.find((i) => i.key === ZOOM);
    expect(zoom).toMatchObject({ status: "suggested", annual_value: "27.00" });
    expect(zoom?.steps.map((s) => s.text)).toContain(
      "Once the paycheck lands there and the moves already planned are done, move what's left in Pick Savings into it (about $1,000 today)",
    );
  });

  it("weighs an idea that moves the paycheck against a bonus that needs it", () => {
    const zoom = buildIdeas(inputs()).ideas.find((i) => i.key === ZOOM);
    if (!zoom) throw new Error("no idea");
    const inst = Object.assign((id: string) => (id === "zoom-bank" ? ["zoom-bank"] : null), {
      debit: () => false,
    });
    const claims = ideaClaims({ finding_key: ZOOM, steps: zoom.steps }, inst, TODAY);
    expect(claims).toEqual([
      { kind: "opens", account: "bank", product: "zoom-bank", institutions: ["zoom-bank"] },
      { kind: "paycheck", amount: null, from: TODAY, until: "9999-12-31", to: "zoom-bank" },
    ]);
    const household = { institutions: ["pick-bank"], card_ids: [], cash: [], paycheck: "4500.00" };
    const bonus = {
      key: "welcome_bonus:pick-dd",
      label: "The Pick bonus under way",
      value: "0",
      committed: true,
      claims: [
        {
          kind: "paycheck" as const,
          amount: null,
          from: "2026-12-01",
          until: "2026-12-20",
          to: "Pick",
        },
      ],
    };
    const idea = (from?: string) => ({
      key: ZOOM,
      label: zoom.title,
      value: zoom.annual_value,
      claims: ideaClaims(
        { finding_key: ZOOM, steps: zoom.steps, not_before: from ?? null },
        inst,
        TODAY,
      ),
    });
    expect(arbitrate(household, [bonus, idea()]).held.map((h) => h.key)).toEqual([ZOOM]);
    // Starting the day after the bonus's paychecks, it fits.
    expect(arbitrate(household, [bonus, idea("2026-12-21")]).held).toEqual([]);
  });

  it("opens nothing at a bank the owner already uses, and claims only the deposit its rate needs", () => {
    const zoom = buildIdeas(inputs()).ideas.find((i) => i.key === ZOOM);
    if (!zoom) throw new Error("no idea");
    const inst = Object.assign((id: string) => (id === "zoom-bank" ? ["zoom-bank"] : null), {
      debit: () => false,
      depositMin: (id: string) => (id === "zoom-bank" ? "1000.00" : null),
    });
    const household = { institutions: ["zoom-bank"], card_ids: [], cash: [], paycheck: "4500.00" };
    expect(ideaClaims({ finding_key: ZOOM, steps: zoom.steps }, inst, TODAY, household)).toEqual([
      { kind: "paycheck", amount: "1000.00", from: TODAY, until: "9999-12-31", to: "zoom-bank" },
    ]);
    // Beside a bonus that takes part of each paycheck, both fit.
    const split = {
      key: "welcome_bonus:other-dd",
      label: "The Other Bank bonus",
      value: "200",
      claims: [
        {
          kind: "paycheck" as const,
          amount: "1500.00",
          from: TODAY,
          until: "2027-02-01",
          to: "Other",
        },
      ],
    };
    const idea = {
      key: ZOOM,
      label: zoom.title,
      value: zoom.annual_value,
      claims: ideaClaims({ finding_key: ZOOM, steps: zoom.steps }, inst, TODAY, household),
    };
    expect(arbitrate(household, [split, idea]).held).toEqual([]);
  });

  it("refuses what would push aside a waiting item, and finds the first day it fits", () => {
    const household = { institutions: [], card_ids: [], cash: [], paycheck: "4500.00" };
    const window = {
      key: "welcome_bonus:other-dd",
      label: "The Other Bank bonus",
      value: "50",
      claims: [
        { kind: "paycheck" as const, amount: null, from: TODAY, until: "2027-01-15", to: "Other" },
      ],
    };
    const make = (day: string | null) => ({
      key: ZOOM,
      label: "Move your bank cash to Zoom Bank",
      value: "300",
      claims: [
        {
          kind: "paycheck" as const,
          amount: null,
          from: day ?? TODAY,
          until: "9999-12-31",
          to: "zoom-bank",
        },
      ],
    });
    // Worth more, it would win the paycheck and push the bonus aside: not a fit.
    const now = fitBeside(household, [window], make, null, TODAY);
    expect(now.fits).toMatch(/push aside "The Other Bank bonus"/);
    expect(now.from).toBe("2027-01-16");
    expect(fitBeside(household, [window], make, "2027-01-16", TODAY)).toEqual({
      fits: null,
      from: null,
    });
  });

  it("says an open-ended paycheck claim holds from its day on", () => {
    const household = { institutions: [], card_ids: [], cash: [], paycheck: "4500.00" };
    const whole = {
      key: ZOOM,
      label: "Move your bank cash to Zoom Bank",
      value: "300",
      committed: true,
      claims: [
        {
          kind: "paycheck" as const,
          amount: null,
          from: TODAY,
          until: "9999-12-31",
          to: "zoom-bank",
        },
      ],
    };
    const split = {
      key: "welcome_bonus:other-dd",
      label: "The Other Bank bonus",
      value: "200",
      claims: [
        {
          kind: "paycheck" as const,
          amount: "500.00",
          from: TODAY,
          until: "2027-02-01",
          to: "Other",
        },
      ],
    };
    const r = arbitrate(household, [whole, split]);
    const why = [...r.held, ...r.clashes].find((h) => h.key === split.key)?.reason ?? "";
    expect(why).toMatch(/from \d{4}-\d{2}-\d{2} on/);
    expect(why).not.toMatch(/9999/);
  });

  it("moves nothing from an account holding only a few dollars", () => {
    const base = inputs();
    const watching = {
      ...base.watching,
      from: [
        ...base.watching.from,
        { account_id: "pocket", name: "Pocket Account", amount: "12.40" },
      ],
    };
    const zoom = buildIdeas({ ...base, watching }).ideas.find((i) => i.key === ZOOM);
    expect(zoom?.from.map((f) => f.name)).toEqual(["Pick Savings"]);
    expect(zoom?.steps.some((s) => /Pocket Account/.test(s.text))).toBe(false);
  });

  it("leaves out a product Tidysum's own bank move already goes to", () => {
    const { ideas } = buildIdeas(inputs({ covered: new Set(["plain-bank"]) }));
    expect(ideas.map((i) => i.key)).toEqual([ZOOM]);
  });

  it("a pass holds until its day, or until the idea is worth clearly more", () => {
    const pass = (value: string, revisit: string): Considered => ({
      at: "2026-12-14T12:00:00.000Z",
      by: "mcp:claude-code",
      reason: "The bonus pays out first.",
      value,
      revisit_after: revisit,
    });
    const passed = buildIdeas(inputs({ passes: new Map([[ZOOM, pass("108.00", "2026-12-21")]]) }));
    expect(passed.ideas.find((i) => i.key === ZOOM)).toMatchObject({
      status: "passed",
      considered: { reason: "The bonus pays out first." },
    });
    // The idea comes first once it needs deciding again: Plain is to_decide, Zoom passed.
    expect(passed.ideas.map((i) => i.key)).toEqual([PLAIN, ZOOM]);
    const due = buildIdeas(
      inputs({ today: "2026-12-21", passes: new Map([[ZOOM, pass("108.00", "2026-12-21")]]) }),
    );
    expect(due.ideas.find((i) => i.key === ZOOM)?.status).toBe("to_decide");
    const grown = buildIdeas(inputs({ passes: new Map([[ZOOM, pass("50.00", "2027-03-01")]]) }));
    expect(grown.ideas.find((i) => i.key === ZOOM)?.status).toBe("to_decide");
  });

  it("a suggestion waiting is suggested; the owner's no thanks stands unless it grows", () => {
    const act = (state: string, value = "108.00") =>
      new Map([[ZOOM, { id: "a1", state, at: "2026-12-14T12:00:00.000Z", value }]]);
    expect(
      buildIdeas(inputs({ actions: act("proposed") })).ideas.find((i) => i.key === ZOOM)?.status,
    ).toBe("suggested");
    expect(
      buildIdeas(inputs({ actions: act("dismissed") })).ideas.find((i) => i.key === ZOOM)?.status,
    ).toBe("owner_said_no");
    expect(
      buildIdeas(inputs({ actions: act("dismissed", "40.00") })).ideas.find((i) => i.key === ZOOM)
        ?.status,
    ).toBe("to_decide");
    // A year later it is the agent's to weigh again.
    expect(
      buildIdeas(inputs({ today: "2027-12-15", actions: act("dismissed") })).ideas.find(
        (i) => i.key === ZOOM,
      )?.status,
    ).toBe("to_decide");
  });

  it("passes the planner's held findings through as held, never as ideas", () => {
    const r = buildIdeas(
      inputs({
        held: [
          {
            key: "card_wallet:chase-freedom",
            label: "Apply for the Chase Freedom",
            reason: "One new card at a time.",
            behind: "card_wallet:gold",
          },
        ],
      }),
    );
    expect(r.held).toEqual([
      {
        key: "card_wallet:chase-freedom",
        label: "Apply for the Chase Freedom",
        why: "One new card at a time.",
        behind: "card_wallet:gold",
      },
    ]);
  });

  it("asks the agent to weigh ideas at every check-in", () => {
    expect(agentPrompt([])).toMatch(/list_ideas/);
    expect(agentPrompt([])).toMatch(/suggest_idea/);
    expect(agentPrompt([])).toMatch(/pass_on_idea/);
  });
});

describe("ideas over MCP", () => {
  const owner = connect(inject("databaseUrl"));
  // A user of its own: audit events can't be deleted, and other files count the owner's.
  let userId = "";
  let agentDb: ReturnType<typeof connectAgent>;
  let proposer: ReturnType<typeof connectProposer>;
  let pick = "";
  const clients: Client[] = [];
  const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "0" } } });

  async function call(tool: string, args: Record<string, unknown> = {}) {
    if (!clients[0]) {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createTidysumMcpServer(
        agentDb,
        { proposer, loadPolicy: () => loadActivePolicy(agentDb), today: () => TODAY },
        { loadCatalog: async () => catalog, today: () => TODAY },
      ).connect(serverSide);
      const client = new Client({ name: "claude-code", version: "0" });
      await client.connect(clientSide);
      clients.push(client);
    }
    const res = await clients[0]?.callTool({ name: tool, arguments: args });
    const [first] = (res?.content ?? []) as { type: string; text: string }[];
    if (res?.isError) throw new Error(first?.text);
    return JSON.parse(first?.text ?? "null");
  }

  beforeAll(async () => {
    const [u] = await owner.db
      .insert(appUser)
      .values({ displayName: "Ideas test" })
      .returning({ id: appUser.id });
    if (!u) throw new Error("no user");
    userId = u.id;
    agentDb = connectAgent(inject("databaseUrl"), userId);
    proposer = connectProposer(inject("databaseUrl"), userId);
    await activatePolicy(owner.db, userId, policy);
    const at = new Date(`${TODAY}T08:00:00Z`);
    const [bank] = await owner.db
      .insert(item)
      .values({
        userId,
        source: "plaid",
        plaidItemId: "ideas-pick",
        institutionName: "pick-bank",
        lastSyncedAt: at,
      })
      .returning();
    const [chase] = await owner.db
      .insert(item)
      .values({
        userId,
        source: "plaid",
        plaidItemId: "ideas-chase",
        institutionName: "Chase",
        lastSyncedAt: at,
      })
      .returning();
    if (!bank || !chase) throw new Error("no item");
    const [acct] = await owner.db
      .insert(account)
      .values({
        userId,
        itemId: bank.id,
        name: "Pick Savings",
        type: "depository",
        subtype: "savings",
      })
      .returning();
    const [chk] = await owner.db
      .insert(account)
      .values({
        userId,
        itemId: chase.id,
        name: "TOTAL CHECKING",
        type: "depository",
        subtype: "checking",
      })
      .returning();
    if (!acct || !chk) throw new Error("no account");
    pick = acct.id;
    await owner.db.insert(balanceSnapshot).values([
      { userId, accountId: pick, current: "4000.00", asOf: at },
      { userId, accountId: chk.id, current: "0.00", asOf: at },
    ]);
    // The owner picked Pick Savings for their spare cash, so Tidysum offers nothing in its place.
    await setDepositChoice(owner.db, catalog, userId, chk.id, "pick-bank");
  });

  afterAll(async () => {
    for (const c of clients) await c.close();
    await agentDb.end();
    await proposer.end();
    await owner.close();
  });

  it("lists the better account beside the pick, and the agent suggests it to wait for a day", async () => {
    const before = await compareWithSpare(agentDb, catalog, TODAY);
    expect(before.accounts.find((a) => a.account_id === pick)).toMatchObject({
      holds_choice: true,
      alternatives: [],
    });
    const listed = await call("list_ideas");
    expect(listed.ideas.map((i: { key: string }) => i.key)).toEqual([ZOOM, PLAIN]);
    expect(listed.ideas[0]).toMatchObject({ status: "to_decide", annual_value: "108.00" });

    await expect(
      call("suggest_idea", { key: "idea:account:nope", reason: "x y z" }),
    ).resolves.toMatchObject({ ok: false, reason: /No idea with that key/ });
    const made = await call("suggest_idea", {
      key: ZOOM,
      reason: "It pays more on the same cash, and nothing else needs your paycheck.",
      not_before: "2026-12-21",
    });
    expect(made).toMatchObject({ ok: true });
    await expect(
      call("suggest_idea", { key: ZOOM, reason: "Again, please." }),
    ).resolves.toMatchObject({ ok: false, reason: /already there/ });

    const { scheduled, queue } = await listActions(agentDb, TODAY);
    const action = [...scheduled, ...queue].find((a) => a.id === made.action_id);
    expect(action).toMatchObject({
      title: "Move your bank cash to Zoom Money",
      expected_annual_value: "108.00",
      finding_key: ZOOM,
      not_before: "2026-12-21",
      carried_by: "agent",
    });
    expect(action?.rationale).toMatch(/Your agent suggests it: It pays more/);
    expect(action?.rationale).toMatch(/replaces your pick, Pick Savings/);

    const again = await readIdeas(agentDb, { deposits: catalog }, TODAY);
    expect(again.ideas.find((i) => i.key === ZOOM)?.status).toBe("suggested");
  });

  it("a suggestion still waiting follows its idea when the agent sets what an account keeps", async () => {
    const before = (await readIdeas(agentDb, { deposits: catalog }, TODAY)).ideas.find(
      (i) => i.key === ZOOM,
    );
    expect(before?.status).toBe("suggested");
    // Nothing changed: nothing to bring up to date, however jsonb orders the step's keys.
    expect(await restepIdeaActions(owner.db, userId, { ideas: before ? [before] : [] })).toBe(0);
    // The owner wants a backup left in Pick Savings: their agent sets its keep.
    await expect(
      call("set_account_job", {
        account_id: pick,
        job: "Where spare cash lives; keeps a backup the owner wants there",
        keep: "500.00",
      }),
    ).resolves.toMatchObject({ saved: true, keep: "500.00" });
    const ideas = await readIdeas(agentDb, { deposits: catalog }, TODAY);
    expect(await restepIdeaActions(owner.db, userId, ideas)).toBe(1);
    expect(await restepIdeaActions(owner.db, userId, ideas)).toBe(0);
    const id = before?.action?.id;
    const { scheduled, queue } = await listActions(agentDb, TODAY);
    const action = [...scheduled, ...queue].find((a) => a.id === id);
    const now = ideas.ideas.find((i) => i.key === ZOOM);
    expect(action?.steps).toEqual(now?.steps);
    expect(action?.steps).not.toEqual(before?.steps);
    // The value and Tidysum's numbers follow too; the agent's reason stays word for word.
    expect(action?.expected_annual_value).toBe(now?.annual_value);
    expect(action?.rationale).toMatch(
      new RegExp(`^About \\$${Number(now?.annual_value).toFixed(0)} more a year`),
    );
    expect(action?.rationale).toMatch(/Your agent suggests it: It pays more/);
  });

  it("the agent passes on one for now, with why, and the Cash page says so", async () => {
    await expect(call("pass_on_idea", { key: ZOOM, reason: "Not now." })).resolves.toMatchObject({
      ok: false,
      reason: /already there/,
    });
    await expect(
      call("pass_on_idea", { key: PLAIN, reason: "Code 1234567 came." }),
    ).rejects.toThrow(/six or more digits/);
    await expect(
      call("pass_on_idea", { key: PLAIN, reason: "Fine", revisit_after: "2026-12-01" }),
    ).resolves.toMatchObject({ ok: false, reason: /after today/ });
    await expect(
      call("pass_on_idea", {
        key: PLAIN,
        reason: "Not worth a fourth bank for this.",
        revisit_after: "2027-03-01",
      }),
    ).resolves.toEqual({ ok: true, revisit_after: "2027-03-01" });
    const r = await readIdeas(agentDb, { deposits: catalog }, TODAY);
    expect(r.ideas.find((i) => i.key === PLAIN)).toMatchObject({
      status: "passed",
      considered: { reason: "Not worth a fourth bank for this.", revisit_after: "2027-03-01" },
    });
    const compared = await compareWithSpare(agentDb, catalog, TODAY);
    const notes = await ideaNotes(agentDb, catalog, compared.watching, TODAY);
    expect(notes["plain-bank"]).toMatchObject({ status: "passed" });
    expect(notes["zoom-bank"]).toMatchObject({ status: "suggested" });
    expect(notes["sub-bank"]).toBeUndefined();
    // It's in the audit log as the agent's.
    const rows = await owner.db.execute(
      sql`select actor, data->>'label' as label from audit_event
          where user_id = ${userId} and event = 'idea.passed'`,
    );
    expect(rows.rows).toEqual([{ actor: "mcp:claude-code", label: "Plain Savings" }]);
  });
});

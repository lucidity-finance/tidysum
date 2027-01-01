import Big from "big.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { draftActions, listActions } from "../src/actions/actions.js";
import { TokenCipher } from "../src/crypto/tokenCipher.js";
import { connect } from "../src/db/client.js";
import { DemoPlaid } from "../src/demo/gateway.js";
import { BENEFICIARY, RENEWAL } from "../src/demo/history.js";
import { demoHousehold } from "../src/demo/household.js";
import { withKnownBanks } from "../src/demo/realWorld.js";
import { resetDemoDatabase, seedDemo } from "../src/demo/seed.js";
import { trimForVisitors } from "../src/demo/site.js";
import { type AgentDb, connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { loadCatalogs } from "../src/misallocation/detect.js";
import { listMisallocations, refreshMisallocations } from "../src/misallocation/ledger.js";
import { PlaidWebhookVerifier } from "../src/plaid/webhookVerifier.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy, loadActivePolicy, setPreferences } from "../src/policy/store.js";
import { allocationForPage, readAllocation } from "../src/portfolio/allocation.js";
import { loadSecurityCatalogFile } from "../src/portfolio/securityCatalog.js";
import { loadCardCatalogFile } from "../src/products/cardCatalog.js";
import { loadCatalogFile } from "../src/products/catalog.js";
import { runChecks } from "../src/screens/checks.js";
import { readScreenInputs } from "../src/screens/screens.js";
import { createApp } from "../src/server/app.js";
import { SyncScheduler } from "../src/sync/scheduler.js";
import { createUser } from "../src/users.js";

const TODAY = "2026-11-19";

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("missing");
  return v;
}
const url = inject("databaseUrl");
const h = connect(url);
const products = withKnownBanks({
  loadCatalog: () => loadCatalogFile("catalog/deposit-products.json"),
  loadCardCatalog: () => loadCardCatalogFile("catalog/credit-cards.json"),
  loadSecurityCatalog: () => loadSecurityCatalogFile("catalog/securities.json"),
  today: () => TODAY,
});

describe("demo household", () => {
  it("is the same household every time for the same day", () => {
    expect(demoHousehold(TODAY)).toEqual(demoHousehold(TODAY));
  });

  it("has two years of exact, decimal-string money and a checking account never overdrawn", () => {
    const hh = demoHousehold(TODAY);
    const all = hh.institutions.flatMap((i) => i.transactions);
    expect(all.length).toBeGreaterThan(500);
    for (const t of all) {
      expect(t.amount).toMatch(/^-?\d+\.\d{2}$/);
      expect(t.date <= TODAY).toBe(true);
    }
    const dates = all.map((t) => t.date).sort();
    expect(dates[0] && dates[0] <= "2024-11-21").toBe(true);

    const chase = must(hh.institutions.find((i) => i.name === "Chase"));
    const checking = must(chase.accounts.find((a) => a.subtype === "checking"));
    // Walk back from today's balance: every day-end balance stays above zero.
    const flows = chase.transactions
      .filter((t) => t.accountId === checking.accountId)
      .sort((a, b) => b.date.localeCompare(a.date));
    let balance = new Big(must(checking.balances.current));
    for (const t of flows) {
      balance = balance.plus(t.amount);
      expect(balance.gt(0)).toBe(true);
    }
  });
});

describe("tidysum demo", () => {
  let agentDb: AgentDb;
  let userId: string;

  beforeAll(async () => {
    // The shared test database already has users; the demo household gets one of its own.
    userId = await createUser(h.db, "Demo test");
    const seeded = await seedDemo(
      h.db,
      demoHousehold(TODAY),
      products,
      (id) => connectAgent(url, id),
      { userId, connectProposer: (id) => connectProposer(url, id) },
    );
    agentDb = seeded.agentDb;
  });

  afterAll(async () => {
    await agentDb?.end();
    await h.close();
  });

  it("finds what the household was made to show, through the real pipeline", async () => {
    const report = await listMisallocations(agentDb, { state: "open", limit: 100 });
    const detectors = new Set(report.misallocations.map((m) => m.detector));
    for (const d of [
      "deposit_rate",
      "card_wallet",
      "card_usage",
      "foreign_fees",
      "fund_fee",
      "roth_ira",
      "retirement_rate",
      "brokerage_cash",
    ]) {
      expect(detectors, d).toContain(d);
    }
    expect(new Big(must(report.totals).open_annual_cost).gt(1000)).toBe(true);
  });

  it("has weeks of history: work under way, scheduled and done, in order", async () => {
    const lists = await listActions(agentDb, TODAY);
    expect(lists.queue.length).toBeGreaterThan(3);
    expect(lists.in_progress.map((a) => a.finding_key)).toEqual(["new_money"]);
    // Under way, with nothing waiting on the owner: the demo has no "For you" list.
    expect(lists.in_progress[0]?.progress?.status).toBe("working");
    expect(lists.scheduled.map((a) => a.progress?.status)).toEqual(["paused", "paused", undefined]);
    expect(lists.finished.flatMap((a) => a.finding_key ?? []).sort()).toEqual([
      "duplicate_recurring:spotify",
      "price_increase:geico",
    ]);
    for (const a of [...lists.in_progress, ...lists.scheduled, ...lists.finished]) {
      expect(String(a.decided_at) < TODAY).toBe(true);
    }
    // The log was written oldest first, so it reads in order.
    const { rows } = await agentDb.query<{ at: string }>("select at from audit_event order by id");
    const times = rows.map((r) => new Date(r.at).getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  // The gate for every change (decision 0026): the demo household goes through the real sync,
  // detectors and drafts, and every page must still agree with every other.
  it("keeps every screen check: no page disagrees with another", async () => {
    const inputs = await readScreenInputs(agentDb, products, TODAY, new Date(`${TODAY}T18:00:00Z`));
    expect(inputs.spending.recurring.length).toBeGreaterThan(0);
    expect(inputs.cash?.accounts.length).toBeGreaterThan(0);
    expect(inputs.irs_limits).toBe(true);
    expect(runChecks(inputs).problems).toEqual([]);
  });

  it("serves the page as a demo that can't link or remove real accounts", async () => {
    const plaid = new DemoPlaid(demoHousehold(TODAY));
    const cipher = new TokenCipher(Buffer.alloc(32, 1).toString("base64"));
    const app = createApp({
      db: h.db,
      plaid,
      cipher,
      scheduler: new SyncScheduler(h.db, plaid, cipher, () => {}),
      verifier: new PlaidWebhookVerifier(plaid),
      daysRequested: 730,
      userId,
      agentDb,
      products,
      demo: true,
    });
    const local = { headers: { host: "127.0.0.1:8090" } };
    const items = await app.request("/api/items", local);
    expect(await items.json()).toMatchObject({ demo: true });
    const post = (path: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          host: "127.0.0.1:8090",
          origin: "http://127.0.0.1:8090",
          "content-type": "application/json",
        },
        body: "{}",
      });
    expect((await post("/api/link-token")).status).toBe(403);
    expect((await post("/api/items")).status).toBe(403);
    const listed = (await (await app.request("/api/items", local)).json()) as {
      items: { id: string }[];
    };
    const first = must(listed.items[0]);
    expect((await post(`/api/items/${first.id}/remove`)).status).toBe(403);
  });

  it("leaves the online demo four things to approve, two scheduled and three done", async () => {
    const all = await listActions(agentDb, TODAY);
    const shown = trimForVisitors("actions", all);
    const kinds = (list: { finding_key: string }[]) =>
      list.map((a) => a.finding_key.split(":")[0]).sort();
    expect(kinds(shown.queue)).toEqual([
      "brokerage_cash",
      "deposit_rate",
      "fund_fee",
      "spare_cash",
    ]);
    expect(shown.scheduled.map((a: { title: string }) => a.title)).toEqual([
      "Get the PayPal Debit Mastercard and use it where it earns the most.",
      RENEWAL,
    ]);
    expect(shown.finished.map((a: { title: string }) => a.title)).toContain(BENEFICIARY);
    expect(shown.finished).toHaveLength(3);
    // To a bank visitors have heard of.
    const bank = shown.queue.find((a: { finding_key: string }) =>
      a.finding_key.startsWith("deposit_rate:"),
    );
    expect(bank.title).toContain("Ally Savings");
  });

  // Decision 0043: the same household once its owner picks their own investments.
  it("drops the target and finds free cash for an owner who picks their own investments", async () => {
    await setPreferences(h.db, userId, { own_picks: true });
    await refreshMisallocations(h.db, agentDb, userId, await loadCatalogs(products), TODAY);
    const allocation = await readAllocation(agentDb, await products.loadSecurityCatalog(), TODAY);
    const at = new Date(`${TODAY}T18:30:00Z`);
    await draftActions(h.db, userId, at, allocation);

    if (allocation.state !== "ready") throw new Error(allocation.state);
    expect(allocation).toMatchObject({ own_picks: true, rebalance: false, moves: [] });
    const free = must(allocation.free_to_invest);
    expect(free.places.length).toBeGreaterThan(0);
    expect(free.places.reduce((s, p) => s.plus(p.amount), new Big(0)).toFixed(2)).toBe(free.total);

    // The approved split is withdrawn, not counted as reached, and nothing open steers a purchase.
    const { rows } = await agentDb.query<{ state: string }>(
      "select state from proposal where finding_key = 'new_money'",
    );
    expect(rows.map((r) => r.state)).toEqual(["dismissed"]);
    const lists = await listActions(agentDb, TODAY);
    const waiting = JSON.stringify(
      [...lists.queue, ...lists.in_progress, ...lists.scheduled].map((a) => [
        a.title,
        a.rationale,
        a.steps,
      ]),
    );
    expect(waiting).not.toMatch(/new-money|target mix|SGOV/);
    const open = await listMisallocations(agentDb, { state: "open", limit: 100 });
    expect(open.misallocations.map((m) => m.detector)).not.toContain("allocation_drift");

    const inputs = await readScreenInputs(agentDb, products, TODAY, at);
    expect(runChecks(inputs).problems).toEqual([]);

    // With no allocation in the policy at all, agents still get the cash, and the page doesn't.
    const { allocation: _none, ...rules } = (await loadActivePolicy(agentDb)).policy;
    await activatePolicy(h.db, userId, parsePolicy(rules));
    const bare = await readAllocation(agentDb, await products.loadSecurityCatalog(), TODAY);
    expect(bare).toMatchObject({ state: "no_target", own_picks: true, free_to_invest: free });
    expect(allocationForPage(bare)).not.toHaveProperty("free_to_invest");
  });

  it("only resets a database named tidysum_demo, on a server holding nothing else", async () => {
    await expect(resetDemoDatabase(url)).rejects.toThrow(/tidysum_demo/);
    const demoUrl = new URL(url);
    demoUrl.pathname = "/tidysum_demo";
    // The test server keeps Tidysum's tables in its postgres database, like a real install could.
    await expect(resetDemoDatabase(demoUrl.toString())).rejects.toThrow(/refusing/);
  });
});

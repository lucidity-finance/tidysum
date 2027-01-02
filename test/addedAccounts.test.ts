import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  ACCOUNT_KINDS,
  type AccountInput,
  addAccount,
  importInto,
  kindsIn,
  previewImport,
  readAddedAccounts,
  updateAccount,
  type Where,
} from "../src/addedAccounts.js";
import { TokenCipher } from "../src/crypto/tokenCipher.js";
import { connect, onPool } from "../src/db/client.js";
import {
  account,
  appUser,
  auditEvent,
  balanceSnapshot,
  item,
  manualHolding,
  transaction,
} from "../src/db/schema.js";
import { removeAddedAccount } from "../src/exits.js";
import { importCsv } from "../src/ingest/csv.js";
import { type AgentDb, connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import {
  getHoldings,
  getLiabilities,
  listAccounts,
  netWorthHistory,
  readOverlaps,
} from "../src/mcp/queries.js";
import { detectMisallocations } from "../src/misallocation/detect.js";
import { upcomingEntries } from "../src/policy/bills.js";
import { consumerDebts } from "../src/policy/cash.js";
import { readSnapshot } from "../src/policy/snapshot.js";
import { classifyHoldings } from "../src/portfolio/allocation.js";
import { listManualHoldings, setManualHolding } from "../src/portfolio/manualHoldings.js";
import { loadSecurityCatalogFile, type SecurityCatalog } from "../src/portfolio/securityCatalog.js";
import { loadCatalogFile } from "../src/products/catalog.js";
import { compareProducts, readCashAccounts } from "../src/products/compare.js";
import { linkItem } from "../src/sync/items.js";
import { syncItem } from "../src/sync/syncItem.js";
import { txn as aTxn, FakePlaid, page } from "./fakePlaid.js";
import { ownerUserId } from "./users.js";

const h = connect(inject("databaseUrl"));
const { db } = h;
const DAY = 86_400_000;
const now = new Date();
const today = now.toISOString().slice(0, 10);
const ago = (n: number) => new Date(now.getTime() - n * DAY).toISOString().slice(0, 10);

let where: Where;
let agent: AgentDb;
let catalog: SecurityCatalog;
beforeAll(async () => {
  catalog = await loadSecurityCatalogFile("catalog/securities.json");
  const userId = await ownerUserId(db);
  where = { userId, country: "US", currency: "USD", today, now, catalog };
  agent = connectAgent(inject("databaseUrl"), userId);
});
afterAll(async () => {
  await agent.end();
  await h.close();
});
beforeEach(async () => {
  await db.execute(sql`TRUNCATE item, security, manual_holding CASCADE`);
  await db.update(appUser).set({ investingEnabled: true }).where(eq(appUser.id, where.userId));
});

const savings: AccountInput = {
  kind: "savings",
  institution: "Hometown Credit Union",
  balance: "$1,250.50",
  as_of: ago(180),
};
const balances = (id: string) =>
  db
    .select()
    .from(balanceSnapshot)
    .where(eq(balanceSnapshot.accountId, id))
    .orderBy(balanceSnapshot.asOf);

describe("adding an account", () => {
  it("saves a balance alone, dated the day it's from", async () => {
    const { account_id, item_id } = await addAccount(db, savings, where);
    const [b] = await balances(account_id);
    expect(b?.current).toBe("1250.5000");
    expect(b?.asOf.toISOString().slice(0, 10)).toBe(ago(180));
    // Its institution is as recent as what was entered, never "just synced".
    const [it] = await db.select().from(item).where(eq(item.id, item_id));
    expect(it?.source).toBe("csv");
    expect(it?.lastSyncedAt?.toISOString().slice(0, 10)).toBe(ago(180));
    const { accounts } = await listAccounts(agent);
    expect(accounts).toMatchObject([
      { name: "Savings", type: "depository", subtype: "savings", source: "csv" },
    ]);
  });

  it("refuses what it can't use, and says what to change", async () => {
    const no = (change: Partial<AccountInput>, why: RegExp) =>
      expect(addAccount(db, { ...savings, ...change }, where)).rejects.toThrow(why);
    await no({ kind: "yacht" }, /Choose what it is/);
    await no({ institution: " " }, /Say where it is/);
    await no({ balance: "lots" }, /should be an amount/);
    await no({ as_of: "2026-02-31" }, /isn't a date/);
    await no({ as_of: ago(-10) }, /can't be in the future/);
    await addAccount(db, savings, where);
    await no({ institution: "hometown credit union" }, /already added/);
    expect(await db.select().from(account)).toHaveLength(1);
  });

  it("counts a house as something owned, and not as cash or investments", async () => {
    await addAccount(db, { kind: "real_estate", balance: "300000", as_of: today }, where);
    await addAccount(
      db,
      { kind: "life_insurance", name: "Policy", balance: "12000", as_of: today },
      where,
    );
    await addAccount(
      db,
      { kind: "mortgage", institution: "Home Lender", balance: "200000", as_of: today },
      where,
    );
    const worth = await netWorthHistory(agent, { from: today, to: today, interval: "day" });
    expect(worth.points).toMatchObject([
      { assets: "312000.0000", liabilities: "200000.0000", net_worth: "112000.0000" },
    ]);
    const s = await readSnapshot(agent, today);
    expect(s.holdings).toEqual([]);
    expect(s.accounts.filter((a) => a.type === "depository")).toEqual([]);
  });
});

describe("any account there is", () => {
  it("fits one of the kinds, with no more than what it is, where and its balance", async () => {
    for (const k of ACCOUNT_KINDS) {
      const input = {
        kind: k.id,
        institution: k.where && !k.nowhere ? "Somewhere" : null,
        name: k.ask_name ? `My ${k.id}` : null,
        balance: "1200",
        as_of: today,
      };
      await expect(addAccount(db, input, where), k.id).resolves.toBeTruthy();
    }
    // What's owed is taken off, and everything else counts.
    const owed = ACCOUNT_KINDS.filter((k) => k.liability).length;
    const worth = (ACCOUNT_KINDS.length - 2 * owed) * 1200;
    const { points } = await netWorthHistory(agent, { from: today, to: today, interval: "day" });
    expect(points).toMatchObject([{ currency: "USD", net_worth: `${worth}.0000` }]);
  });

  it("is never a debt when someone owes it to you, nor cash when it's crypto", async () => {
    const add = (kind: string) =>
      addAccount(db, { kind, balance: "500", as_of: today }, where).then((r) => r.account_id);
    await add("owed_to_you");
    await add("crypto");
    const snapshot = await readSnapshot(agent, today);
    expect(snapshot.liabilities).toEqual([]);
    expect(snapshot.holdings).toEqual([]);
    expect(snapshot.accounts.map((a) => a.type).sort()).toEqual(["investment", "other"]);
  });

  it("needs a name when its kind says nothing, and who's owed for a debt", async () => {
    const no = (kind: string, why: RegExp) =>
      expect(addAccount(db, { kind, balance: "5", as_of: today }, where)).rejects.toThrow(why);
    await no("other_asset", /Give it a name/);
    await no("loan", /Say who you owe/);
  });

  it("is counted in one currency, so another's sign is refused", async () => {
    const add = (balance: string, currency: string) =>
      addAccount(
        db,
        { ...savings, name: `${balance} ${currency}`, balance },
        { ...where, currency },
      );
    await expect(add("€500", "USD")).rejects.toThrow(/should be in USD/);
    await expect(add("$500", "GBP")).rejects.toThrow(/should be in GBP/);
    await add("$500", "CAD");
    await add("£500", "GBP");
  });

  it("is offered by country, with a catch-all in every group everywhere", () => {
    const ids = (country: string) =>
      kindsIn(country)
        .filter((k) => k.here)
        .map((k) => k.id);
    expect(ids("US")).toEqual(expect.arrayContaining(["401k", "hsa"]));
    expect(ids("US")).not.toContain("isa");
    expect(ids("GB")).toEqual(expect.arrayContaining(["isa", "sipp", "pension"]));
    expect(ids("GB")).not.toContain("401k");
    for (const c of ["US", "CA", "GB", "DE"]) {
      expect(ids(c)).toEqual(
        expect.arrayContaining(["wallet", "other_investment", "loan", "other_asset"]),
      );
    }
  });
});

describe("an account the owner tells their agent about", () => {
  let proposer: AgentDb;
  let byAgent: Where;
  beforeAll(() => {
    proposer = connectProposer(inject("databaseUrl"), where.userId);
    byAgent = { ...where, agent: "mcp:some-agent" };
  });
  afterAll(() => proposer.end());

  it("is written down with its terms or holdings, under the agent's name", async () => {
    const pdb = onPool(proposer);
    const loan = await addAccount(
      pdb,
      {
        kind: "auto_loan",
        institution: "Car Finance",
        balance: "9000",
        as_of: today,
        terms: { apr: "7.5", minimum_payment: "250" },
      },
      byAgent,
    );
    const plan = await addAccount(
      pdb,
      {
        kind: "401k",
        institution: "Plan Provider",
        balance: "1000",
        as_of: ago(3),
        holdings: [{ name: "VTI", value: "1000" }],
      },
      byAgent,
    );
    // Only the rate changed, so the payment stays.
    await updateAccount(pdb, loan.account_id, { terms: { apr: "6.5" } }, byAgent);
    await updateAccount(pdb, plan.account_id, { balance: "1500", as_of: today }, byAgent);
    const read = await readAddedAccounts(db, where.userId);
    expect(read.get(loan.account_id)?.terms).toMatchObject({
      apr: "6.5",
      minimum_payment: "250.00",
    });
    expect(read.get(plan.account_id)).toMatchObject({
      balance: "1500.00",
      holdings: [{ name: "VTI", value: "1500.00" }],
    });
    const log = await db.select().from(auditEvent).where(eq(auditEvent.event, "account.added"));
    expect(log.slice(-2).map((e) => e.actor)).toEqual(["mcp:some-agent", "mcp:some-agent"]);
  });

  it("takes a savings rate even where the owner wrote what it's for", async () => {
    const { account_id } = await addAccount(db, savings, where);
    await db
      .update(account)
      .set({ job: "Rainy days", jobBy: "owner" })
      .where(eq(account.id, account_id));
    await updateAccount(onPool(proposer), account_id, { terms: { apr: "3.1" } }, byAgent);
    const entered = (await readAddedAccounts(db, where.userId)).get(account_id);
    expect(entered?.terms?.apr).toBe("3.1");
  });

  it("never loses a newer balance to an older one", async () => {
    const { account_id } = await addAccount(db, { ...savings, as_of: ago(2) }, where);
    const older = { balance: "1", as_of: ago(9) };
    await expect(updateAccount(onPool(proposer), account_id, older, byAgent)).rejects.toThrow(
      /which is newer/,
    );
    expect(await balances(account_id)).toHaveLength(1);
  });

  it("can correct the balance of the day it's already from, after that day too", async () => {
    const at = (time: string) => new Date(`${ago(1)}T${time}Z`);
    const { account_id } = await addAccount(
      db,
      { ...savings, as_of: ago(1) },
      { ...where, today: ago(1), now: at("18:00:00") },
    );
    const fix = { balance: "77", as_of: ago(1) };
    await updateAccount(onPool(proposer), account_id, fix, byAgent);
    expect((await balances(account_id)).map((b) => b.current)).toEqual(["77.0000"]);
  });

  it("is in the log with what changed, before and after", async () => {
    const pdb = onPool(proposer);
    const { account_id } = await addAccount(pdb, savings, byAgent);
    await updateAccount(pdb, account_id, { balance: "9", terms: { apr: "2" } }, byAgent);
    const log = await db.select().from(auditEvent).orderBy(auditEvent.id);
    expect(log.at(-1)).toMatchObject({
      actor: "mcp:some-agent",
      event: "account.updated",
      data: {
        before: { balance: "1250.50", terms: null },
        after: { balance: "9.00", terms: { apr: "2" } },
      },
    });
  });

  it("refuses what doesn't apply to a kind, and never drops it quietly", async () => {
    const pdb = onPool(proposer);
    const held = [{ name: "Coin", asset_class: "commodities", value: "800" }];
    const crypto = { kind: "crypto", balance: "800", as_of: today };
    await expect(addAccount(pdb, { ...crypto, holdings: held }, byAgent)).rejects.toThrow(
      /can't be saved for Crypto/,
    );
    await expect(
      addAccount(pdb, { ...savings, terms: { minimum_payment: "5" } }, byAgent),
    ).rejects.toThrow(/is for what you owe/);
    const { account_id } = await addAccount(pdb, crypto, byAgent);
    await expect(updateAccount(pdb, account_id, { holdings: held }, byAgent)).rejects.toThrow(
      /can't be saved for Crypto/,
    );
  });

  it("with a name spaced oddly on the command line is still updated", async () => {
    const { account_id } = await addAccount(db, savings, where);
    await db.update(account).set({ name: "My  Savings" }).where(eq(account.id, account_id));
    await updateAccount(onPool(proposer), account_id, { balance: "5", as_of: today }, byAgent);
    expect((await readAddedAccounts(db, where.userId)).get(account_id)?.balance).toBe("5.00");
  });

  it("can't be a way to reach a linked one: the database refuses", async () => {
    const [linked] = await db
      .insert(item)
      .values({ userId: where.userId, source: "plaid", institutionName: "Linked Bank" })
      .returning();
    const itemId = linked?.id as string;
    const [acc] = await db
      .insert(account)
      .values({ userId: where.userId, itemId, name: "Linked", type: "depository" })
      .returning();
    const id = acc?.id as string;
    await db
      .insert(balanceSnapshot)
      .values({ userId: where.userId, accountId: id, current: "10", asOf: now });
    const user = where.userId;
    const refused = (text: string, values: unknown[]) =>
      expect(proposer.query(text, values), text).rejects.toThrow(
        /row-level security|permission denied/,
      );
    await expect(
      updateAccount(onPool(proposer), id, { balance: "1", as_of: today }, byAgent),
    ).rejects.toThrow(/keeps this one up to date/);
    await refused("insert into item (user_id, source) values ($1, 'plaid')", [user]);
    await refused("update item set transactions_cursor = 'x' where id = $1", [itemId]);
    await refused(
      "insert into account (user_id, item_id, name, type) values ($1, $2, 'x', 'loan')",
      [user, itemId],
    );
    await refused(
      "insert into balance_snapshot (user_id, account_id, current, as_of) values ($1, $2, 1, now())",
      [user, id],
    );
    await refused(
      "insert into liability (user_id, account_id, kind, as_of) values ($1, $2, 'loan', now())",
      [user, id],
    );
    await refused(
      "insert into manual_holding (user_id, account_id, name, asset_class, value, as_of) values ($1, $2, 'x', 'cash', 1, now())",
      [user, id],
    );
    await refused("delete from balance_snapshot where account_id = $1", [id]);
    await refused("delete from account where id = $1", [id]);
    for (const q of [
      "update balance_snapshot set current = 1 where account_id = $1",
      "update item set last_synced_at = now() where id = (select item_id from account where id = $1)",
    ]) {
      expect((await proposer.query(q, [id])).rowCount, q).toBe(0);
    }
    await proposer.query("select tidysum_set_entered_rate($1, 9)", [id]);
    const [after] = await db.select().from(account).where(eq(account.id, id));
    expect(after?.apy).toBeNull();
  });
});

describe("what a bank account pays", () => {
  const cash = async () =>
    compareProducts(
      await loadCatalogFile("catalog/deposit-products.json"),
      await readCashAccounts(agent, today),
      today,
    ).accounts[0];

  it("is never taken as nothing when the owner didn't say", async () => {
    const { account_id } = await addAccount(db, savings, where);
    const unknown = await cash();
    expect(unknown).toMatchObject({ current: { rate_unknown: true }, alternatives: [] });
    expect(unknown?.skipped).toMatch(/interest rate/);

    await updateAccount(db, account_id, { terms: { apr: "0.5" } }, where);
    const said = await cash();
    expect(said?.current).toMatchObject({
      effective_apy: "0.50",
      annual_interest: "6.25",
      basis: "the rate you entered",
    });
    expect(said?.current.rate_unknown).toBeUndefined();
    expect(said?.alternatives.length).toBeGreaterThan(0);
    expect((await readAddedAccounts(db, where.userId)).get(account_id)?.terms?.apr).toBe("0.5");
  });
});

describe("a loan's terms", () => {
  it("reach the debt checks, and the due date comes round every month", async () => {
    const { account_id } = await addAccount(
      db,
      {
        kind: "auto_loan",
        institution: "Car Finance",
        balance: "9000",
        as_of: today,
        terms: { apr: "7.5%", minimum_payment: "$250", due_on: ago(70) },
      },
      where,
    );
    const s = await readSnapshot(agent, today);
    expect(consumerDebts(s)).toMatchObject([
      { account_id, kind: "loan", apr_percentage: "7.5000", minimum_payment: "250.0000" },
    ]);
    const due = s.liabilities[0]?.next_payment_due_date ?? "";
    expect(due >= today).toBe(true);
    expect(due < ago(-32)).toBe(true);
    const { liabilities } = await getLiabilities(agent, today);
    expect(liabilities).toHaveLength(1);

    await updateAccount(
      db,
      account_id,
      { terms: { apr: "6", minimum_payment: null, due_on: null } },
      where,
    );
    const entered = (await readAddedAccounts(db, where.userId)).get(account_id);
    expect(entered?.terms).toEqual({ apr: "6", minimum_payment: null, due_on: null });
  });
});

describe("a card the owner added", () => {
  it("has its balance kept for the bill, and never hides the payment its bank shows", async () => {
    const { account_id } = await addAccount(
      db,
      {
        kind: "credit_card",
        institution: "Store Bank",
        balance: "1500",
        as_of: today,
        terms: { due_on: ago(-5) },
      },
      where,
    );
    const due = async (payStatementInFull = true) =>
      upcomingEntries({
        today,
        bills: [
          {
            key: "c",
            payee: "STORE BANK CARD",
            kind: "card_payment",
            issuer: "Store Bank",
            date: ago(-6),
            amount: "1400.00",
            account_id: null,
            by_hand: false,
          },
        ] as unknown as Parameters<typeof upcomingEntries>[0]["bills"],
        liabilities: (await readSnapshot(agent, today)).liabilities,
        pay: null,
        planned: [],
        cashAccountIds: new Set(),
        payStatementInFull,
      }).map((e) => [e.kind, e.amount]);
    expect(await due()).toEqual([["card_statement", "1500.00"]]);
    // No minimum payment was given, so the bank's own word on the bill stays.
    expect(await due(false)).toEqual([["autopay", "1400.00"]]);
    await updateAccount(db, account_id, { balance: "0" }, where);
    expect(await due()).toEqual([["autopay", "1400.00"]]);
  });

  it("keeps its terms when it came from the command line with no subtype", async () => {
    const made = await importCsv(
      db,
      `Date,Description,Amount\n${ago(3)},SHOP,5.00`,
      {
        userId: where.userId,
        institution: "Store Bank",
        account: "Card",
        type: "credit",
        currency: "USD",
        columns: { date: "Date", amount: "Amount", description: "Description" },
        flipSign: false,
      },
      now,
    );
    await updateAccount(
      db,
      made.accountId,
      { balance: "-5", as_of: today, terms: { apr: "24.99" } },
      where,
    );
    expect((await readSnapshot(agent, today)).liabilities).toMatchObject([
      { kind: "credit", apr_percentage: "24.9900", current_balance: "-5.0000" },
    ]);
  });
});

describe("how old the numbers are", () => {
  it("is judged account by account, and a new balance says nothing about old transactions", async () => {
    const text = `Date,Description,Amount\n${ago(200)},SHOP,-5.00`;
    const checking = await addAccount(
      db,
      { ...savings, kind: "checking", as_of: today, file: { text } },
      where,
    );
    const old = await addAccount(db, savings, where);
    const d = await detectMisallocations(
      agent,
      { deposits: await loadCatalogFile("catalog/deposit-products.json") },
      today,
    );
    expect(d.stale_account_ids).toEqual([old.account_id]);
    expect(d.stale_spending_ids).toEqual([checking.account_id]);
    expect(d.warnings.join()).toMatch(new RegExp(`transactions end on ${ago(200)}`));
  });
});

describe("what an investment account holds", () => {
  const plan: AccountInput = {
    kind: "401k",
    institution: "Plan Provider",
    balance: "10000",
    as_of: today,
    holdings: [
      { name: "voo", value: "4000" },
      { name: "Target Retirement 2055", value: "3000" },
      { name: "Stable Value Fund", asset_class: "cash", value: "3000" },
    ],
  };
  const allocation = {
    drift_band: "0.05",
    buckets: {
      us_stocks: { target: "0.6", tickers: [], security_types: [] },
      intl_stocks: { target: "0.3", tickers: [], security_types: [] },
      bonds_and_cash: { target: "0.1", tickers: [], security_types: [] },
    },
  } as unknown as Parameters<typeof classifyHoldings>[0];

  it("counts toward the mix: by ticker, by a target-date fund's year, by what the owner said", async () => {
    const { account_id } = await addAccount(db, plan, where);
    const s = await readSnapshot(agent, today);
    expect(s.holdings.every((x) => x.account_id === account_id)).toBe(true);
    // They belong to the account, so they aren't counted again on their own.
    expect(s.manual_holdings).toEqual([]);
    const via = classifyHoldings(allocation, s.holdings, catalog).map((c) => [
      c.holding.security_name,
      c.via,
      c.unclassified.toString(),
    ]);
    expect(via.sort()).toEqual([
      ["Stable Value Fund", "manual", "0"],
      ["Target Retirement 2055", "target_date", "0"],
      ["Vanguard S&P 500 ETF", "catalog", "0"],
    ]);
    const { holdings, totals } = await getHoldings(agent);
    expect(holdings).toHaveLength(3);
    expect(totals).toMatchObject([{ total_value: "10000.0000" }]);
  });

  it("must add up to the balance, and needs a class for what it doesn't know", async () => {
    await expect(addAccount(db, { ...plan, balance: "11000" }, where)).rejects.toThrow(
      /adds up to 10,000.00, but the balance is 11,000.00/,
    );
    await expect(
      addAccount(db, { ...plan, holdings: [{ name: "Blue Fund", value: "10000" }] }, where),
    ).rejects.toThrow(/Say what Blue Fund is/);
  });

  it("moves with a new balance, keeping the same mix", async () => {
    const { account_id } = await addAccount(db, plan, where);
    await updateAccount(db, account_id, { balance: "20000.01" }, where);
    const entered = (await readAddedAccounts(db, where.userId)).get(account_id);
    expect(entered?.holdings.map((x) => x.value)).toEqual(["8000.01", "6000.00", "6000.00"]);
    await updateAccount(db, account_id, { holdings: [] }, where);
    expect(await db.select().from(manualHolding)).toEqual([]);
  });

  it("is never mistaken for another account of about the same value", async () => {
    const fund = { name: "Blue Fund", asset_class: "us_stocks" };
    await addAccount(
      db,
      {
        ...plan,
        balance: "100000",
        holdings: [
          { ...fund, value: "50000" },
          { name: "VTI", value: "50000" },
        ],
      },
      where,
    );
    await addAccount(
      db,
      { kind: "brokerage", institution: "Broker", balance: "49500", as_of: today },
      where,
    );
    expect(await readOverlaps(agent)).toEqual([]);
    const worth = await netWorthHistory(agent, { from: today, to: today, interval: "day" });
    expect(worth.points).toMatchObject([{ net_worth: "149500.0000" }]);
  });

  it("is asked for again once the account was emptied", async () => {
    const { account_id } = await addAccount(db, plan, where);
    await updateAccount(db, account_id, { balance: "0" }, where);
    await updateAccount(db, account_id, { balance: "200" }, where);
    expect((await readAddedAccounts(db, where.userId)).get(account_id)?.holdings).toEqual([]);
  });

  it("leaves holdings entered on their own alone", async () => {
    await setManualHolding(db, catalog, where.userId, {
      name: "Stable Value Fund",
      assetClass: "bonds",
      value: "5",
      asOf: today,
    });
    await addAccount(db, plan, where);
    expect(await listManualHoldings(db, where.userId)).toHaveLength(1);
    expect((await readSnapshot(agent, today)).manual_holdings).toMatchObject([{ value: "5.0000" }]);
  });
});

describe("updating and removing", () => {
  it("replaces a balance dated too late when the owner says its real day", async () => {
    const { account_id } = await addAccount(db, { ...savings, as_of: today }, where);
    await updateAccount(db, account_id, { as_of: ago(180) }, where);
    expect((await balances(account_id)).map((b) => b.asOf.toISOString().slice(0, 10))).toEqual([
      ago(180),
    ]);
  });

  it("removes one account, and its institution with the last", async () => {
    const a = await addAccount(db, savings, where);
    const b = await addAccount(db, { ...savings, name: "Vacation" }, where);
    expect(b.item_id).toBe(a.item_id);
    expect(await removeAddedAccount(db, where.userId, a.account_id, "admin")).toBe(true);
    expect(await db.select().from(item)).toHaveLength(1);
    expect(await removeAddedAccount(db, where.userId, b.account_id, "admin")).toBe(true);
    expect(await db.select().from(item)).toHaveLength(0);
    const events = await db.select({ e: auditEvent.event }).from(auditEvent);
    expect(events.filter((x) => x.e === "account.removed").length).toBeGreaterThanOrEqual(2);
  });
});

describe("files of transactions", () => {
  const file = (...rows: [string, string, string][]) => ({
    text: ["Date,Description,Amount", ...rows.map((r) => r.join(","))].join("\n"),
  });

  async function linkedCard() {
    const plaid = new FakePlaid();
    const cipher = new TokenCipher(randomBytes(32).toString("base64"));
    plaid.accounts = [
      {
        accountId: "card-1",
        name: "Travel Card",
        officialName: null,
        type: "credit",
        subtype: "credit card",
        mask: "1111",
        currency: "USD",
        balances: { current: "50", available: null, limit: null },
      },
    ];
    const txn = (id: string, on: string, amount: string, authorizedDate: string | null = null) =>
      aTxn(id, amount, { accountId: "card-1", date: on, authorizedDate });
    plaid.onSync(
      null,
      page({
        added: [txn("t1", ago(80), "20.00", ago(82)), txn("t2", ago(40), "4.50")],
        nextCursor: "c1",
      }),
    );
    const itemId = await linkItem(db, plaid, cipher, where.userId, "public-1");
    const sync = () => syncItem(db, plaid, cipher, itemId, () => now);
    expect((await sync()).status).toBe("succeeded");
    const [acc] = await db.select().from(account);
    return { id: (acc as { id: string }).id, plaid, sync, txn };
  }
  const live = async () =>
    (await db.select().from(transaction).orderBy(transaction.date)).filter((t) => !t.removedAt);

  it("fills in older history on a linked card without counting anything twice", async () => {
    const { id } = await linkedCard();
    const f = file(
      [ago(200), "OLD SHOP", "-30.00"],
      [ago(200), "OLD SHOP", "-30.00"],
      // What the link has: one dated the day it happened, one a day off.
      [ago(82), "SHOP", "-20.00"],
      [ago(41), "COFFEE", "-4.50"],
      // A day the link covers but doesn't show.
      [ago(30), "MYSTERY", "-9.99"],
    );
    const seen = await previewImport(db, { account_id: id }, f, where);
    expect(seen).toMatchObject({ add: 2, already: 2, unmatched: 1, linked_from: ago(80) });
    expect(seen).toMatchObject({ from: ago(200), to: ago(30), out: "94.49", in: "0.00" });
    expect(await live()).toHaveLength(2);

    expect(await importInto(db, id, f, where)).toEqual({ added: 2, already: 2, unmatched: 1 });
    expect(await importInto(db, id, f, where)).toMatchObject({ added: 0, already: 4 });
    expect((await live()).map((t) => t.amount)).toEqual([
      "30.0000",
      "30.0000",
      "20.0000",
      "4.5000",
    ]);
    // The bank keeps the balance: a file never writes one to a linked account.
    expect(await balances(id)).toHaveLength(1);

    expect(await importInto(db, id, { ...f, unmatched: true }, where)).toMatchObject({ added: 1 });
  });

  it("steps aside when the link later sends the same transaction", async () => {
    const { id, plaid, sync, txn } = await linkedCard();
    const f = file([ago(200), "OLD SHOP", "-30.00"], [ago(200), "OLD SHOP", "-30.00"]);
    await importInto(db, id, f, where);
    plaid.onSync("c1", page({ added: [txn("t0", ago(199), "30.00")], nextCursor: "c2" }));
    await sync();
    // One of the two came through the link, so one of the file's two rows is gone.
    expect((await live()).filter((t) => t.amount === "30.0000")).toHaveLength(2);
    await importInto(db, id, f, where);
    expect((await live()).filter((t) => t.amount === "30.0000")).toHaveLength(2);
  });

  it("stays when a link sends the last weeks again, as some do on every sync", async () => {
    const { id, plaid, sync, txn } = await linkedCard();
    const f = file([ago(41), "COFFEE", "-4.50"], [ago(39), "COFFEE", "-4.50"]);
    await importInto(db, id, { ...f, unmatched: true }, where);
    const coffees = async () => (await live()).filter((t) => t.amount === "4.5000").length;
    expect(await coffees()).toBe(2);
    plaid.onSync("c1", page({ added: [txn("t2", ago(40), "4.50")], nextCursor: "c2" }));
    await sync();
    expect(await coffees()).toBe(2);
  });

  it("step aside for a posted one whose pending copy was never seen here, or had no tip yet", async () => {
    const { id, plaid, sync, txn } = await linkedCard();
    plaid.onSync(
      "c1",
      page({ added: [{ ...txn("p2", ago(7), "50.00"), pending: true }], nextCursor: "c2" }),
    );
    await sync();
    const f = file([ago(6), "SHOP", "-77.70"], [ago(7), "DINER", "-60.00"]);
    await importInto(db, id, { ...f, unmatched: true }, where);
    plaid.onSync(
      "c2",
      page({
        added: [
          { ...txn("s1", ago(6), "77.70"), pendingTransactionId: "never-seen" },
          { ...txn("s2", ago(7), "60.00"), pendingTransactionId: "p2" },
        ],
        removed: [{ transactionId: "p2" }],
        nextCursor: "c3",
      } as Parameters<typeof page>[0]),
    );
    await sync();
    const amounts = (await live()).map((t) => t.amount);
    expect(amounts.filter((a) => a === "77.7000")).toHaveLength(1);
    expect(amounts.filter((a) => a === "60.0000")).toHaveLength(1);
  });

  it("match what an earlier import saved, spaces and all", async () => {
    const text = `Date,Description,Amount\n${ago(9)},ACME   PPD ID: 1,-5.00`;
    const opts = {
      userId: where.userId,
      institution: "Store Bank",
      account: "Checking",
      type: "depository",
      currency: "USD",
      columns: { date: "Date", amount: "Amount", description: "Description" },
      flipSign: true,
    };
    const { accountId } = await importCsv(db, text, opts, now);
    expect(await importInto(db, accountId, { text }, where)).toMatchObject({ added: 0 });
  });

  it("come with a new account, sorted into categories", async () => {
    const text = [
      "Transaction Date,Post Date,Description,Category,Type,Amount",
      `${ago(9)},${ago(8)},CORNER GROCER,Groceries,Sale,-45.10`,
      `${ago(9)},${ago(8)},BOOKS,Shopping,Sale,-5.10`,
      `${ago(5)},${ago(4)},Payment Thank You,,Payment,300.00`,
    ].join("\n");
    const made = await addAccount(
      db,
      {
        kind: "credit_card",
        institution: "Store Bank",
        balance: "50",
        as_of: today,
        file: { text },
      },
      where,
    );
    expect(made.transactions).toBe(3);
    const rows = await live();
    expect(rows.map((t) => t.categoryDetailed).sort()).toEqual([
      "FOOD_AND_DRINK_GROCERIES",
      "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE",
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
    ]);
    // The same rows again, as next month's overlapping file has them.
    expect(await importInto(db, made.account_id, { text }, where)).toMatchObject({
      added: 0,
      already: 3,
    });
  });

  it("carry a newer balance into an added account, on its own day", async () => {
    const { account_id } = await addAccount(db, savings, where);
    const text = [
      "Date,Description,Amount,Balance",
      `${ago(20)},PAYROLL,900.00,2000.00`,
      `${ago(21)},SHOP,-10.00,1100.00`,
    ].join("\n");
    await importInto(db, account_id, { text }, where);
    const entered = (await readAddedAccounts(db, where.userId)).get(account_id);
    expect(entered).toMatchObject({ balance: "2000.00", as_of: ago(20) });
  });

  it("from the command line date a balance by the file, not today", async () => {
    const opts = {
      userId: where.userId,
      institution: "Store Bank",
      account: "Checking",
      type: "depository",
      currency: "USD",
      columns: { date: "Date", amount: "Amount", description: "Description" },
      flipSign: true,
      balance: "500",
    };
    const { text } = file([ago(180), "SHOP", "-10.00"]);
    expect(await importCsv(db, text, opts, now)).toMatchObject({ balanceOn: ago(180) });
    expect(await importCsv(db, text, { ...opts, balanceOn: ago(3) }, now)).toMatchObject({
      balanceOn: ago(3),
    });
    await expect(importCsv(db, text, { ...opts, balanceOn: ago(-3) }, now)).rejects.toThrow(
      /future/,
    );
  });
});

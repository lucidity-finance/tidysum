import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import { account, appUser, auditEvent, item, transaction } from "../src/db/schema.js";
import { importCsv } from "../src/ingest/csv.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";
import { readSpending } from "../src/products/cards.js";
import { countTxns, payeeKey, payeeLabel, type RawTxn } from "../src/spending/counts.js";
import { type HistoryAccount, spendingHistory } from "../src/spending/gaps.js";
import { filePayee } from "../src/spending/payeeCategories.js";
import {
  analyzeSpending,
  readMonthlySpending,
  readSpendingReport,
} from "../src/spending/spending.js";

const TODAY = "2026-12-03";
const ago = (days: number) =>
  new Date(Date.parse(TODAY) - days * 86_400_000).toISOString().slice(0, 10);

const on = (type: "credit" | "depository") => ({
  account_id: type === "credit" ? "card" : "bank",
  account_type: type,
  account_name: type === "credit" ? "Savor" : "Checking",
  institution_name: type === "credit" ? "Capital One" : "Chase",
});
const tx = (
  type: "credit" | "depository",
  date: string,
  amount: string,
  payee: string,
  detailed: string | null = null,
  primary: string | null = null,
  description = payee,
): RawTxn => ({
  ...on(type),
  date,
  amount,
  payee,
  description,
  category_primary: primary,
  category_detailed: detailed,
});
const kinds = (txns: RawTxn[], rules = {}) =>
  countTxns(
    txns,
    Object.entries(rules).map(([payee_key, category]) => ({
      payee_key,
      category: String(category),
      set_by: "owner" as const,
    })),
  ).map((t) => t.counts_as);

describe("what counts as spending", () => {
  it("counts a purchase without a category, but not the pay, transfers and card payments beside it", () => {
    expect(
      kinds([
        tx("credit", ago(9), "42.10", "CORNER BAKERY 0231"),
        tx("credit", ago(8), "-42.10", "CORNER BAKERY 0231"),
        tx("credit", ago(7), "-500.00", "ONLINE PAYMENT THANK YOU"),
        tx("depository", ago(7), "500.00", "CAPITAL ONE MOBILE PMT"),
        tx("depository", ago(6), "-3100.00", "ACME CORP 8827"),
        tx("depository", ago(5), "250.00", "ONLINE TRANSFER TO SAV"),
        tx("depository", ago(4), "60.00", "ATM WITHDRAWAL 5TH AVE"),
        tx("depository", ago(3), "80.00", "ZELLE PAYMENT TO JANE DOE"),
        tx("depository", ago(2), "35.00", "CITY WATER"),
        tx("depository", ago(1), "-5.00", "CITY WATER"),
      ]),
    ).toEqual([
      "spending",
      "spending",
      "card_payment",
      "card_payment",
      "income",
      "transfer",
      "transfer",
      "transfer",
      "spending",
      "spending",
    ]);
  });

  it("cancels a payment the bank sent back with the credit that returned it, however it's filed", () => {
    const rent = (date: string) =>
      tx(
        "depository",
        date,
        "1850.00",
        "Oak Homes",
        "RENT_AND_UTILITIES_RENT",
        "RENT_AND_UTILITIES",
      );
    const fee = (date: string, amount: string, text: string) =>
      tx("depository", date, amount, text, "BANK_FEES_OTHER_BANK_FEES", "BANK_FEES");
    // Filed as a fee without a word about it; paid again a week later, which counts.
    expect(kinds([rent(ago(20)), fee(ago(17), "-1850.00", "CREDIT ADJ"), rent(ago(12))])).toEqual([
      "returned",
      "returned",
      "spending",
    ]);
    // The latest one before it, and the one it names over that.
    const power = tx("depository", ago(18), "1850.00", "City Power");
    expect(
      kinds([rent(ago(20)), power, fee(ago(17), "-1850.00", "RETURNED PMT OAK HOMES")]),
    ).toEqual(["returned", "spending", "returned"]);
    // A return that says so can come weeks later; an amount alone can't.
    expect(kinds([rent(ago(50)), fee(ago(15), "-1850.00", "ACH RETURN")])[0]).toBe("returned");
    expect(kinds([rent(ago(50)), fee(ago(15), "-1850.00", "CREDIT ADJ")])[0]).toBe("spending");
  });

  it("never takes a fee given back, or another amount or account, for a returned payment", () => {
    const shop = tx(
      "depository",
      ago(5),
      "35.00",
      "Kroger",
      "FOOD_AND_DRINK_GROCERIES",
      "FOOD_AND_DRINK",
    );
    const fee = (date: string, amount: string, text: string) =>
      tx("depository", date, amount, text, "BANK_FEES_OVERDRAFT_FEES", "BANK_FEES");
    expect(
      kinds([fee(ago(6), "35.00", "OVERDRAFT"), shop, fee(ago(3), "-35.00", "CREDIT ADJ")]),
    ).toEqual(["fee", "spending", "fee"]);
    expect(kinds([shop, fee(ago(3), "-35.00", "FEE REFUND")])[0]).toBe("spending");
    expect(kinds([shop, fee(ago(3), "-35.00", "NSF FEE REVERSAL")])[0]).toBe("spending");
    expect(kinds([shop, fee(ago(3), "-34.00", "RETURNED PAYMENT")])[0]).toBe("spending");
    const nsf = fee(ago(3), "-35.00", "INSUFFICIENT FUNDS CREDIT");
    expect(kinds([fee(ago(6), "35.00", "INSUFFICIENT FUNDS"), shop, nsf])[1]).toBe("spending");
    const coffee = tx("depository", ago(5), "3.00", "Cafe");
    expect(kinds([coffee, fee(ago(3), "-3.00", "ATM REBATE")])[0]).toBe("spending");
    const tax = tx(
      "depository",
      ago(3),
      "-35.00",
      "TAX RETURN STATE",
      "INCOME_TAX_REFUND",
      "INCOME",
    );
    expect(kinds([shop, tax])[0]).toBe("spending");
    expect(
      kinds([{ ...shop, account_id: "other" }, fee(ago(3), "-35.00", "RETURNED PAYMENT")])[0],
    ).toBe("spending");
  });

  it("reads a line without a category for what it is, not for a word in it", () => {
    const bank = (text: string, amount = "80.00") => tx("depository", ago(5), amount, text);
    expect(
      kinds([
        bank("DEBIT CARD PURCHASE COMCAST CABLE PAYMENT"),
        bank("RECURRING DEBIT CARD GEICO AUTOPAY"),
        bank("CHASE MORTGAGE PAYMENT"),
        bank("CAPITAL ONE AUTO FINANCE PAYMENT"),
        bank("CHASE QUICKPAY ELECTRONIC PAYMENT 1234567 TO JANE DOE"),
        bank("VANGUARD BUY INVESTMENT"),
        bank("NAVY FEDERAL CC PMT"),
      ]),
    ).toEqual(["spending", "spending", "loan", "loan", "transfer", "transfer", "card_payment"]);
    // "Debit" alone is how banks write any payment that leaves, a card's too.
    for (const line of [
      "DIRECT DEBIT CHASE CREDIT CRD AUTOPAY",
      "ACH WEB DEBIT CHASE CREDIT CRD AUTOPAY",
      "PREAUTHORIZED DEBIT CITI CARD ONLINE PAYMENT",
      "ELECTRONIC DEBIT CAPITAL ONE CRCARDPMT",
      "DIRECT DEBIT AMEX EPAYMENT ACH PMT",
      "ACH DEBIT DISCOVER E-PAYMENT",
    ])
      expect([line, ...kinds([bank(line)])]).toEqual([line, "card_payment"]);
    expect(kinds([bank("ACH DEBIT ROCKET MORTGAGE PAYMENT")])).toEqual(["loan"]);
    // Pay from a shop also shopped at, and a check paid in after one written.
    expect(
      kinds([
        bank("WALMART", "40.00"),
        bank("WALMART INC. 123456", "-1500.00"),
        bank("CHECK 101", "2000.00"),
        bank("CHECK 202", "-1800.00"),
      ]),
    ).toEqual(["spending", "income", "spending", "income"]);
    // Cash back paid into checking, which the bank files as "other", undoes no purchase.
    const other = (text: string, amount: string) =>
      tx("depository", ago(4), amount, text, "OTHER_OTHER", "OTHER");
    expect(
      kinds([
        other("Cash Redemption", "-45.00"),
        other("City Hall", "60.00"),
        other("City Hall", "-20.00"),
      ]),
    ).toEqual(["income", "spending", "spending"]);
    // A bounced payment's credit filed there still cancels it.
    expect(kinds([bank("OAK HOMES", "1800.00"), other("RETURNED ITEM", "-1800.00")])).toEqual([
      "returned",
      "returned",
    ]);
    // The card's side of a payment the bank made, whatever the card calls it.
    expect(
      kinds([
        bank("CAPITAL ONE MOBILE PMT", "700.00"),
        tx("credit", ago(4), "-700.00", "ELECTRONIC DEPOSIT"),
        tx("credit", ago(4), "-25.00", "CORNER BAKERY"),
      ]),
    ).toEqual(["card_payment", "card_payment", "spending"]);
  });

  it("knows a payee behind the bank's words, and a person behind the app's name", () => {
    expect(payeeKey("RECURRING PAYMENT AUTHORIZED ON 12/01 NETFLIX.COM")).toBe("netflix");
    expect(payeeKey("POS DEBIT VISA CHECK CARD 1234 SAFEWAY")).toBe("safeway");
    expect(payeeKey("Card Kingdom")).toBe("card-kingdom");
    expect(payeeLabel("ZELLE TO DOE JANE ON 12/01 REF # WFCT0ABCDE")).toBe("Doe Jane (Zelle)");
    const [t] = countTxns([
      tx(
        "depository",
        ago(3),
        "900.00",
        "Zelle",
        "TRANSFER_OUT_ACCOUNT_TRANSFER",
        "TRANSFER_OUT",
        "Zelle payment to Jane Doe",
      ),
    ]);
    expect(t?.payee_key).toBe("jane-doe-zelle");
  });

  it("takes money back off a filed payee only up to what they were paid", () => {
    const venmo = (days: number, amount: string) =>
      tx("depository", ago(days), amount, "Venmo", "TRANSFER_OUT_ACCOUNT_TRANSFER", "TRANSFER_OUT");
    expect(
      kinds([venmo(9, "-700.00"), venmo(8, "100.00"), venmo(7, "-40.00"), venmo(6, "-700.00")], {
        venmo: "eating_out",
      }),
    ).toEqual(["transfer", "spending", "spending", "transfer"]);
    expect(payeeKey("CHECK 101")).not.toBe(payeeKey("CHECK 102"));
  });

  it("doesn't pair a shop's refund with someone else's payment of the same amount", () => {
    const zelle = tx("depository", ago(5), "50.00", "Zelle payment to Jane Doe");
    const back = tx("depository", ago(3), "-50.00", "PURCHASE RETURN TARGET");
    expect(kinds([zelle, back])[0]).toBe("transfer");
  });

  it("never counts what paid off a card as spending, even when its payee is filed", () => {
    const txns = [
      tx("depository", ago(9), "50.00", "Chase", "TRANSFER_OUT_ACCOUNT_TRANSFER", "TRANSFER_OUT"),
      tx(
        "depository",
        ago(5),
        "1000.00",
        "Chase",
        "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
        "LOAN_PAYMENTS",
      ),
    ];
    expect(kinds(txns, { chase: "services" })).toEqual(["spending", "card_payment"]);
    expect(kinds(txns, { chase: "not_spending" })).toEqual(["ruled_out", "card_payment"]);
  });

  it("follows what the owner filed, keeping the bank's finer category when it agrees", () => {
    const music = tx(
      "depository",
      ago(3),
      "1850.00",
      "Melody Lane Homes",
      "ENTERTAINMENT_MUSIC_AND_AUDIO",
      "ENTERTAINMENT",
    );
    const [rent] = countTxns(
      [music],
      [{ payee_key: "melody-lane-homes", category: "rent", set_by: "owner" }],
    );
    expect(rent).toMatchObject({
      counts_as: "spending",
      category_detailed: "RENT_AND_UTILITIES_RENT",
    });
    const power = tx(
      "depository",
      ago(3),
      "90.00",
      "City Power",
      "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY",
      "RENT_AND_UTILITIES",
    );
    const [same] = countTxns(
      [power],
      [{ payee_key: "city-power", category: "bills", set_by: "owner" }],
    );
    expect(same?.category_detailed).toBe("RENT_AND_UTILITIES_GAS_AND_ELECTRICITY");
    expect(kinds([music], { "melody-lane-homes": "not_spending" })).toEqual(["ruled_out"]);
  });

  it("counts a transfer once its payee is filed, less what they sent back", () => {
    const zelle = (date: string, amount: string, who: string) =>
      tx(
        "depository",
        date,
        amount,
        who,
        amount.startsWith("-") ? "TRANSFER_IN_ACCOUNT_TRANSFER" : "TRANSFER_OUT_ACCOUNT_TRANSFER",
        amount.startsWith("-") ? "TRANSFER_IN" : "TRANSFER_OUT",
      );
    const txns = [
      zelle(ago(9), "900.00", "Zelle payment to Jane Doe JPM99a8b7c6d5"),
      zelle(ago(8), "-100.00", "Zelle payment from JANE DOE 22815539021"),
      zelle(ago(7), "40.00", "Zelle payment to John Roe JPM11a2b3c4d5"),
    ];
    expect(payeeLabel(txns[0]?.payee ?? "")).toBe("Jane Doe (Zelle)");
    expect(new Set(txns.slice(0, 2).map((t) => payeeKey(t.payee)))).toEqual(
      new Set(["jane-doe-zelle"]),
    );
    expect(kinds(txns, { "jane-doe-zelle": "rent" })).toEqual(["spending", "spending", "transfer"]);
  });
});

describe("history that isn't complete", () => {
  const accounts: HistoryAccount[] = [
    { id: "bank", name: "Checking", institution_name: "Chase", type: "depository", mask: "1111" },
    { id: "card", name: "Savor", institution_name: "Capital One", type: "credit", mask: "2222" },
  ];
  const buy = (days: number, amount = "10.00") =>
    tx("credit", ago(days), amount, "Kroger", "FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK");
  const pay = (days: number, amount: string, who = "CAPITAL ONE CRCARDPMT") =>
    tx("depository", ago(days), amount, who, "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS");
  const got = (days: number, amount: string) =>
    tx(
      "credit",
      ago(days),
      `-${amount}`,
      "PAYMENT THANK YOU",
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      "LOAN_PAYMENTS",
    );
  const sorted = (txns: RawTxn[]) =>
    countTxns([...txns].sort((a, b) => a.date.localeCompare(b.date)));
  const YEAR = ago(364);
  const read = (txns: RawTxn[]) => spendingHistory(sorted(txns), accounts, YEAR, TODAY).history;

  it("says a card's purchases are missing when it was paid before its history begins", () => {
    const h = read([
      tx("depository", ago(400), "5.00", "Kroger", "FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK"),
      pay(200, "700.00"),
      pay(140, "800.00"),
      buy(90),
      pay(50, "300.00"),
      got(49, "300.00"),
    ]);
    expect(h.accounts.find((a) => a.id === "card")).toMatchObject({
      from: ago(90),
      full_year: false,
    });
    expect(h.accounts.find((a) => a.id === "bank")).toMatchObject({ full_year: true });
    expect(h.unseen).toMatchObject([
      {
        issuer: "Capital One",
        why: "before",
        cards: [{ id: "card" }],
        from: ago(90),
        amount: "1500.00",
        payments: 2,
      },
    ]);
  });

  it("doesn't call a new card's history short, and names a card that isn't linked", () => {
    expect(read([pay(50, "300.00"), buy(90)]).unseen).toEqual([]);
    const h = read([
      buy(360),
      pay(300, "90.00", "GEMINI CARDPYMT"),
      pay(20, "110.00", "GEMINI CARDPYMT"),
    ]);
    expect(h.unseen).toMatchObject([
      { issuer: "Gemini", why: "unlinked", cards: [], amount: "200.00", payments: 2 },
    ]);
  });

  it("doesn't guess between an issuer's two cards, and says when one shares nothing", () => {
    const second = { ...(accounts[1] as HistoryAccount), id: "card2", name: "Venture", mask: "33" };
    const both = (txns: RawTxn[]) =>
      spendingHistory(sorted(txns), [...accounts, second], YEAR, TODAY).history.unseen;
    expect(both([buy(90), pay(200, "700.00"), pay(40, "60.00")])).toMatchObject([
      { why: "before", cards: [{ id: "card" }, { id: "card2" }], amount: "700.00" },
    ]);
    expect(both([pay(200, "700.00")])).toMatchObject([{ why: "silent", from: null }]);
  });

  it("tells an unlinked card's payment from a refund, and follows it to another bank", () => {
    const shop = [buy(360), pay(50, "100.00", "GEMINI CARDPYMT"), buy(51, "-100.00")];
    expect(read(shop).unseen).toMatchObject([{ issuer: "Gemini", amount: "100.00" }]);
    // An issuer it has no name for, and one that says none while a linked card shows no payments.
    const usaa = pay(50, "90.00", "USAA CREDIT CARD PAYMENT");
    expect(read([buy(360), pay(70, "5.00"), got(69, "5.00"), usaa]).unseen).toMatchObject([
      { issuer: "Usaa", why: "unlinked", amount: "90.00" },
    ]);
    expect(read([buy(360), usaa]).unseen).toEqual([]);
    // Paid from a second bank, which files it as a transfer.
    const from2 = (days: number, amount: string) => ({
      ...tx("depository", ago(days), amount, "Gemini", "TRANSFER_OUT_CRYPTO", "TRANSFER_OUT"),
      account_id: "bank2",
    });
    const unseen = (txns: RawTxn[]) => {
      const counted = sorted(txns);
      const moved = new Set(counted.filter((t) => t.payee === "Gemini"));
      return spendingHistory(counted, accounts, YEAR, TODAY, moved).history.unseen[0]?.amount;
    };
    const before = [buy(360), pay(80, "300.00", "GEMINI CARDPYMT")];
    expect(unseen([...before, from2(20, "250.00")])).toBe("550.00");
    expect(unseen([...before, from2(120, "50.00"), from2(20, "250.00")])).toBe("300.00");
    expect(unseen([...before, from2(20, "9000.00")])).toBe("300.00");
  });

  it("waits for a payment that hasn't reached its card yet", () => {
    const second = { ...(accounts[1] as HistoryAccount), id: "card2", name: "Venture", mask: "33" };
    const both = (txns: RawTxn[]) =>
      spendingHistory(sorted(txns), [...accounts, second], YEAR, TODAY).history.unseen;
    const seen = [buy(360), pay(40, "60.00"), got(39, "60.00")];
    expect(both([...seen, pay(2, "1500.00")])).toEqual([]);
    expect(both([...seen, pay(20, "1500.00")])).toMatchObject([
      { why: "silent", cards: [{ id: "card2" }], amount: "1500.00" },
    ]);
    const plain = (days: number) => pay(days, "90.00", "USAA CREDIT CARD PAYMENT");
    expect(both([...seen, plain(2)])).toEqual([]);
    // An issuer that isn't linked has nowhere to arrive.
    expect(read([...seen, pay(2, "75.00", "GEMINI CARDPYMT")]).unseen).toHaveLength(1);
  });

  it("knows a linked card by the line that paid it before, or its bank's name", () => {
    const usaa = [{ ...(accounts[1] as HistoryAccount), institution_name: "USAA" }];
    const txns = [
      pay(200, "700.00", "USAA CREDIT CARD PAYMENT"),
      buy(90),
      pay(50, "30.00", "USAA CREDIT CARD PAYMENT"),
      got(49, "30.00"),
    ];
    expect(spendingHistory(sorted(txns), usaa, YEAR, TODAY).history.unseen).toMatchObject([
      { why: "before", cards: [{ id: "card" }], amount: "700.00" },
    ]);
  });

  it("tells an unlinked card by its digits from a linked one paid in the same words", () => {
    const boa = (days: number, amount: string, digits: string) =>
      pay(days, amount, `Online Banking payment to CRD ${digits} Confirmation# 8h3kd92ks`);
    const unseen = read([
      buy(360),
      boa(70, "50.00", "2222"),
      got(69, "50.00"),
      boa(60, "700.00", "5678"),
    ]).unseen;
    expect(unseen).toMatchObject([{ issuer: null, why: "unlinked", amount: "700.00" }]);
  });

  it("averages from the first purchase, not from an older account without any", () => {
    const interest = tx(
      "depository",
      ago(600),
      "-1.00",
      "Interest",
      "INCOME_INTEREST_EARNED",
      "INCOME",
    );
    const counted = sorted([interest, buy(89, "3000.00"), buy(30, "3000.00"), buy(5, "3000.00")]);
    const spend = counted.filter((t) => t.counts_as === "spending");
    const r = analyzeSpending(spend, [], TODAY, "USD", { counted, accounts });
    expect(r.covered_days).toBe(90);
  });

  it("counts payments to cards it can't see into, once, as their own category", () => {
    const counted = sorted([
      tx("depository", ago(364), "1.00", "Kroger", "FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK"),
      pay(200, "700.00"),
      pay(150, "90.00", "GEMINI CARDPYMT"),
      buy(90, "500.00"),
      pay(60, "500.00"),
      got(59, "500.00"),
    ]);
    const spend = counted.filter((t) => t.counts_as === "spending");
    const r = analyzeSpending(spend, [], TODAY, "USD", { counted, accounts });
    expect(r.total).toBe("1291.00");
    expect(r.by_category.map((c) => [c.key, c.amount])).toEqual([
      ["unseen", "790.00"],
      ["groceries", "501.00"],
    ]);
    // The one whose purchases are here stays out, and is the only one listed as left out.
    const cards = r.left_out.groups.find((g) => g.key === "card_payments");
    expect(cards).toMatchObject({ amount: "500.00", payments: 1 });
  });
});

describe("filing payees through the database", () => {
  const owner = connect(inject("databaseUrl"));
  const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
  const closers: (() => Promise<unknown>)[] = [];
  let me: { id: string; agentDb: ReturnType<typeof connectAgent> };
  let bankId: string;
  let call: (tool: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

  beforeAll(async () => {
    const [u] = await owner.db.insert(appUser).values({ displayName: "Payees" }).returning();
    if (!u) throw new Error("no user");
    await activatePolicy(owner.db, u.id, policy);
    const agentDb = connectAgent(inject("databaseUrl"), u.id);
    const proposer = connectProposer(inject("databaseUrl"), u.id);
    me = { id: u.id, agentDb };
    const [it0] = await owner.db
      .insert(item)
      .values({ userId: u.id, source: "plaid", plaidItemId: `p-${u.id}`, institutionName: "Chase" })
      .returning();
    const [bank] = await owner.db
      .insert(account)
      .values({
        userId: u.id,
        itemId: it0?.id ?? "",
        name: "Checking",
        type: "depository",
        subtype: "checking",
      })
      .returning();
    bankId = bank?.id ?? "";
    const row = (
      date: string,
      amount: string,
      name: string,
      primary: string,
      detailed: string,
    ) => ({
      userId: u.id,
      accountId: bankId,
      date,
      amount,
      name,
      categoryPrimary: primary,
      categoryDetailed: detailed,
      pending: false,
    });
    await owner.db.insert(transaction).values([
      row(
        "2026-11-02",
        "1850.00",
        "Melody Lane Homes",
        "ENTERTAINMENT",
        "ENTERTAINMENT_MUSIC_AND_AUDIO",
      ),
      row(
        "2026-11-10",
        "400.00",
        "Zelle payment to Jane Doe",
        "TRANSFER_OUT",
        "TRANSFER_OUT_ACCOUNT_TRANSFER",
      ),
      row(
        "2026-11-12",
        "75.00",
        "City Power",
        "RENT_AND_UTILITIES",
        "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY",
      ),
      // Sent back in the month after: November doesn't keep it.
      row(
        "2026-11-30",
        "75.00",
        "City Power",
        "RENT_AND_UTILITIES",
        "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY",
      ),
      row("2026-12-02", "-75.00", "RETURNED ITEM", "BANK_FEES", "BANK_FEES_OTHER_BANK_FEES"),
    ]);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createTidysumMcpServer(
      agentDb,
      { proposer, loadPolicy: async () => policy, today: () => TODAY },
      { loadCatalog: async () => ({ version: 1, products: [] }) as never, today: () => TODAY },
    ).connect(serverSide);
    const client = new Client({ name: "claude-code", version: "0" });
    await client.connect(clientSide);
    closers.push(
      () => client.close(),
      () => agentDb.end(),
      () => proposer.end(),
      () => owner.close(),
    );
    call = async (tool, args = {}) => {
      const res = await client.callTool({ name: tool, arguments: args });
      const [first] = res.content as { text: string }[];
      if (res.isError) throw new Error(first?.text);
      return JSON.parse(first?.text ?? "null");
    };
  });
  afterAll(async () => {
    for (const close of closers) await close();
  });

  const report = () => readSpendingReport(me.agentDb, TODAY, "USD");
  const november = async () =>
    (await readMonthlySpending(me.agentDb, TODAY, "USD")).find((m) => m.month === "2026-11")
      ?.spending;
  const amounts = async () =>
    Object.fromEntries((await report()).by_category.map((c) => [c.key, c.amount]));

  it("leaves transfers and a returned payment out, and lists them with their totals", async () => {
    const r = await report();
    expect(await amounts()).toEqual({ entertainment: "1850.00", bills: "75.00" });
    expect(r.left_out.total).toBe("475.00");
    expect(r.left_out.groups.map((g) => [g.key, g.amount])).toEqual([
      ["transfers", "400.00"],
      ["returned", "75.00"],
    ]);
    expect(r.left_out.groups[0]?.top_payees[0]).toMatchObject({
      key: "jane-doe-zelle",
      payee: "Jane Doe (Zelle)",
    });
    expect(await november()).toBe("1925.0000");
  });

  it("keeps the owner's category on every page, and for payments synced later", async () => {
    const file = (payee: string, category: string) =>
      filePayee(owner.db, me.agentDb, me.id, { payee, category }, TODAY);
    expect(await file("melody-lane-homes", "rent")).toMatchObject({ saved: true });
    expect(await file("nobody", "rent")).toMatchObject({ saved: false });
    expect(await file("melody-lane-homes", "lottery")).toMatchObject({ saved: false });
    await owner.db.insert(transaction).values({
      userId: me.id,
      accountId: bankId,
      date: "2026-12-01",
      amount: "1850.00",
      name: "MELODY LANE HOMES 99812",
      categoryPrimary: "ENTERTAINMENT",
      categoryDetailed: "ENTERTAINMENT_MUSIC_AND_AUDIO",
      pending: false,
    });
    expect(await amounts()).toEqual({ rent: "3700.00", bills: "75.00" });
    const cards = await readSpending(me.agentDb, TODAY);
    expect(
      cards.filter((c) => c.merchant?.includes("melody")).map((c) => c.category_detailed),
    ).toEqual(["RENT_AND_UTILITIES_RENT", "RENT_AND_UTILITIES_RENT"]);
  });

  it("lets the agent file a transfer as spending, never over the owner, and take it back", async () => {
    expect(
      await call("set_payee_category", { payee: "melody-lane-homes", category: "other" }),
    ).toEqual({
      saved: false,
      reason: expect.stringContaining("The owner filed Melody Lane Homes"),
    });
    expect(
      await call("set_payee_category", { payee: "melody-lane-homes", category: "automatic" }),
    ).toMatchObject({ saved: false });
    expect(
      await call("set_payee_category", { payee: "jane-doe-zelle", category: "services" }),
    ).toMatchObject({ saved: true, payee: "Jane Doe (Zelle)" });
    expect((await amounts()).services).toBe("400.00");
    expect(await november()).toBe("2325.0000");
    // Money sent to a person isn't something a card could have paid.
    expect(
      (await readSpending(me.agentDb, TODAY)).some((c) => /jane/i.test(c.merchant ?? "")),
    ).toBe(false);
    const services = (await report()).by_category.find((c) => c.key === "services");
    expect(services?.top_payees[0]?.filed_by).toBe("agent");
    await call("set_payee_category", { payee: "jane-doe-zelle", category: "automatic" });
    expect((await amounts()).services).toBeUndefined();
    const log = await owner.db
      .select({ actor: auditEvent.actor })
      .from(auditEvent)
      .where(and(eq(auditEvent.userId, me.id), eq(auditEvent.event, "payee.filed")));
    expect(log.map((l) => l.actor).sort()).toEqual(["admin", "mcp:claude-code", "mcp:claude-code"]);
  });

  it("shows purchases from an imported file", async () => {
    const [u] = await owner.db.insert(appUser).values({ displayName: "Import" }).returning();
    if (!u) throw new Error("no user");
    await importCsv(
      owner.db,
      "Date,Amount,Description\n2026-11-20,42.10,CORNER BAKERY\n2026-11-25,-42.10,PAYMENT THANK YOU\n",
      {
        userId: u.id,
        institution: "Apple",
        account: "Apple Card",
        type: "credit",
        currency: "USD",
        columns: { date: "Date", amount: "Amount", description: "Description" },
        flipSign: false,
      },
    );
    const db = connectAgent(inject("databaseUrl"), u.id);
    const r = await readSpendingReport(db, TODAY, "USD");
    await db.end();
    expect(r.by_category.map((c) => [c.key, c.label, c.amount])).toEqual([
      ["uncategorized", "No category yet", "42.10"],
    ]);
  });

  it("keeps what the owner says isn't spending among the payments still coming", async () => {
    const [u] = await owner.db.insert(appUser).values({ displayName: "Ruled out" }).returning();
    if (!u) throw new Error("no user");
    const lines = ["08", "09", "10", "11"].flatMap((m) => [
      `2026-${m}-14,1500.00,ACME HOMES`,
      `2026-${m}-20,300.00,CHASE CREDIT CRD AUTOPAY`,
    ]);
    await importCsv(owner.db, `Date,Amount,Description\n${lines.join("\n")}\n`, {
      userId: u.id,
      institution: "Ally",
      account: "Checking",
      type: "depository",
      currency: "USD",
      columns: { date: "Date", amount: "Amount", description: "Description" },
      flipSign: false,
    });
    const db = connectAgent(inject("databaseUrl"), u.id);
    const file = (payee: string) =>
      filePayee(owner.db, db, u.id, { payee, category: "not_spending" }, TODAY);
    expect((await report2()).recurring.map((r) => r.payee)).toContain("Acme Homes");
    expect(await file("acme-homes")).toMatchObject({ saved: true });
    const r = await report2();
    expect(r.recurring).toEqual([]);
    expect(r.payments).toContainEqual(
      expect.objectContaining({ payee: "Acme Homes", kind: "bill", amount: "1500.00" }),
    );
    // The card isn't linked, so what it was paid stands for its purchases.
    expect(r.total).toBe("1200.00");
    await db.end();
    function report2() {
      return readSpendingReport(db, TODAY, "USD");
    }
  });
});

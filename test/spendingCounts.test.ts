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
import {
  countTxns,
  payeeKey,
  payeeLabel,
  type RawTxn,
  withPayees,
} from "../src/spending/counts.js";
import { type HistoryAccount, spendingHistory } from "../src/spending/gaps.js";
import { filePayee, filePayment, readPayeePayments } from "../src/spending/payeeCategories.js";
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

describe("one payment filed by itself", () => {
  const filed = (txns: RawTxn[], which: number, category: string, rules = {}, paid_to?: string) => {
    const withIds = txns.map((t, i) => ({ ...t, id: `t${i}` }));
    const counted = countTxns(
      withIds,
      Object.entries(rules).map(([payee_key, c]) => ({
        payee_key,
        category: String(c),
        set_by: "owner" as const,
      })),
      [{ transaction_id: `t${which}`, category, paid_to: paid_to ?? null, set_by: "owner" }],
    );
    const spending = (list: typeof counted) => list.filter((t) => t.counts_as === "spending");
    const r = analyzeSpending(spending(counted), [], TODAY, "USD", {
      repeats: spending(withPayees(counted)),
    });
    const sum = r.by_category.reduce((s, c) => s + Number(c.amount), 0);
    expect(sum).toBeCloseTo(Number(r.total), 2);
    return {
      total: r.total,
      amounts: Object.fromEntries(r.by_category.map((c) => [c.key, c.amount])),
      recurring: r.recurring.map((x) => [x.payee, x.amount]),
    };
  };
  const venmo = (date: string, amount: string) =>
    tx("depository", date, amount, "Venmo", "TRANSFER_OUT_ACCOUNT_TRANSFER", "TRANSFER_OUT");

  it("doesn't end or change the bill it belongs to", () => {
    const bills = Array.from({ length: 9 }, (_, m) =>
      tx(
        "credit",
        new Date(Date.UTC(2026, 2 + m, 9)).toISOString().slice(0, 10),
        "15.00",
        "Netflix",
        "ENTERTAINMENT_TV_AND_MOVIES",
        "ENTERTAINMENT",
      ),
    );
    const still = [["Netflix", "15.00"]];
    expect(filed(bills, 8, "home")).toMatchObject({
      amounts: { entertainment: "120.00", home: "15.00" },
      recurring: still,
    });
    expect(filed(bills, 8, "not_spending")).toMatchObject({ total: "120.00", recurring: still });
    expect(filed(bills, 6, "home", {}, "Robin Park").recurring).toEqual(still);
  });

  it("leaves the total alone when it only moves between categories", () => {
    const paid = [
      venmo("2026-10-02", "300.00"),
      venmo("2026-10-08", "50.00"),
      tx("depository", "2026-10-09", "-200.00", "Venmo", "TRANSFER_IN_FROM_APPS", "TRANSFER_IN"),
    ];
    expect(filed(paid, 1, "shopping", { venmo: "eating_out" })).toMatchObject({
      total: "150.00",
      amounts: { shopping: "50.00", eating_out: "100.00" },
    });
    // What's left under the app can't cover the money back; the one filed alone can.
    expect(filed(paid, 0, "shopping", { venmo: "eating_out" }, "Robin Park")).toMatchObject({
      total: "150.00",
      amounts: { shopping: "100.00", eating_out: "50.00" },
    });
  });

  it("never takes other money in from an app for a refund of it", () => {
    for (const named of [true, false]) {
      const app = (date: string, amount: string) =>
        named
          ? {
              ...venmo(date, amount),
              category_primary: amount.startsWith("-") ? "TRANSFER_IN" : "TRANSFER_OUT",
            }
          : tx("depository", date, amount, "Venmo");
      const paid = [
        app("2026-10-02", "700.00"),
        app("2026-10-05", "200.00"),
        app("2026-10-20", "-700.00"),
        app("2026-10-25", "-800.00"),
      ];
      expect(filed(paid, 0, "rent").amounts).toEqual({ rent: "700.00" });
      // Filed as a payee too, the 700 back is theirs; the 800 is more than they were paid.
      expect(filed(paid, 0, "rent", { venmo: "eating_out" })).toMatchObject({
        total: "200.00",
        amounts: { eating_out: "200.00" },
      });
    }
  });

  it("takes the shop's refund of it along", () => {
    const shop = (date: string, amount: string) =>
      tx(
        "credit",
        date,
        amount,
        "Target",
        "GENERAL_MERCHANDISE_SUPERSTORES",
        "GENERAL_MERCHANDISE",
      );
    const bought = [
      shop("2026-10-02", "300.00"),
      shop("2026-10-03", "500.00"),
      shop("2026-10-09", "-300.00"),
    ];
    expect(filed(bought, 0, "not_spending").total).toBe("500.00");
    expect(filed(bought, 0, "home").amounts).toEqual({ shopping: "500.00" });
    expect(filed(bought, 1, "home").amounts).toEqual({ home: "500.00" });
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

  it("files one payment of an app by itself, names who it went to, and leaves the rest", async () => {
    const app = (date: string, amount: string) => ({
      userId: me.id,
      accountId: bankId,
      date,
      amount,
      name: "Venmo",
      categoryPrimary: "TRANSFER_OUT",
      categoryDetailed: "TRANSFER_OUT_TRANSFER_OUT_FROM_APPS",
      pending: false,
    });
    const rows = await owner.db
      .insert(transaction)
      .values([
        app("2026-10-05", "600.00"),
        app("2026-10-09", "300.00"),
        app("2026-10-12", "20.00"),
        app("2026-10-20", "-15.00"),
      ])
      .returning();
    const [rent, sofa, small, back] = rows.map((r) => r.id) as [string, string, string, string];
    const file = (payment: string, category: string, paid_to?: string) =>
      call("set_payment_category", { payment, category, ...(paid_to ? { paid_to } : {}) });
    expect(await file(rent, "rent", "Robin Park")).toMatchObject({
      saved: true,
      payee: "Robin Park (Venmo)",
      next: "The Oct 5, 2026 payment to Robin Park (Venmo) counts under Rent.",
    });
    expect(await file(sofa, "shopping")).toMatchObject({ saved: true, payee: "Venmo" });
    // Money in isn't a payment to file, and an id that isn't theirs isn't found.
    expect(await file(back, "other")).toMatchObject({ saved: false });
    expect(await file("3f2b6c1e-0000-4000-8000-000000000000", "other")).toMatchObject({
      saved: false,
    });
    expect(await amounts()).toMatchObject({ rent: "4300.00", shopping: "300.00" });
    const r = await report();
    const of = (key: string) => r.by_category.find((c) => c.key === key)?.top_payees;
    expect(of("rent")).toContainEqual(
      expect.objectContaining({ key: "robin-park-venmo", filed_by: "agent", payments: 1 }),
    );
    expect(r.left_out.groups.find((g) => g.key === "transfers")?.top_payees).toContainEqual(
      expect.objectContaining({ key: "venmo", amount: "20.00", filed_by: null }),
    );
    expect(await readPayeePayments(me.agentDb, TODAY, "venmo", "transfers")).toEqual([
      { id: small, date: "2026-10-12", amount: "20.0000", filed_by: null },
    ]);

    // Filing the app's payments together leaves the ones filed by themselves.
    await filePayee(owner.db, me.agentDb, me.id, { payee: "venmo", category: "other" }, TODAY);
    expect(await amounts()).toMatchObject({ rent: "4300.00", shopping: "300.00", other: "5.00" });
    // The owner's word wins over the agent's, for the payment as for the payee.
    const own = (payment: string, category: string) =>
      filePayment(owner.db, me.agentDb, me.id, { payment, category }, TODAY);
    expect(await file(small, "eating_out")).toMatchObject({ saved: false });
    expect(await own(rent, "home")).toMatchObject({ saved: true, payee: "Robin Park (Venmo)" });
    expect(await file(rent, "rent")).toMatchObject({ saved: false });
    expect(await amounts()).toMatchObject({ rent: "3700.00", home: "600.00" });
    expect(await own(sofa, "not_spending")).toMatchObject({ saved: true });
    expect((await amounts()).shopping).toBeUndefined();
    expect((await report()).left_out.groups.find((g) => g.key === "ruled_out")).toMatchObject({
      amount: "300.00",
      top_payees: [{ key: "venmo", filed_by: "owner" }],
    });

    for (const id of [rent, sofa]) await own(id, "automatic");
    await filePayee(owner.db, me.agentDb, me.id, { payee: "venmo", category: "automatic" }, TODAY);
    expect(await amounts()).toEqual({ rent: "3700.00", bills: "75.00" });
  });

  it("keeps one person's filed payments from another", async () => {
    const [u] = await owner.db.insert(appUser).values({ displayName: "Other" }).returning();
    if (!u) throw new Error("no user");
    const [t] = await owner.db
      .select({ id: transaction.id })
      .from(transaction)
      .where(eq(transaction.userId, me.id))
      .limit(1);
    const db = connectAgent(inject("databaseUrl"), u.id);
    const filing = { payment: t?.id ?? "", category: "rent" };
    expect(await filePayment(owner.db, db, u.id, filing, TODAY)).toMatchObject({ saved: false });
    await db.end();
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

import { describe, expect, it } from "vitest";
import { fileCategory } from "../src/ingest/bankCategories.js";
import { readStatement } from "../src/ingest/statement.js";

const card = { accountType: "credit", country: "US" };
const bank = { accountType: "depository", country: "US" };
const lines = (...l: string[]) => l.join("\n");
const short = (s: ReturnType<typeof readStatement>) =>
  s.rows.map((r) => [r.date, r.amount, r.description]);

// Made-up transactions in the shapes real banks export.
describe("readStatement", () => {
  it("reads a card whose purchases are negative, with both of its dates", () => {
    const s = readStatement(
      lines(
        "Transaction Date,Post Date,Description,Category,Type,Amount,Memo",
        "03/02/2026,03/04/2026,CORNER GROCER,Groceries,Sale,-45.10,",
        "03/01/2026,03/02/2026,BOOKSHOP,Shopping,Sale,-12.00,",
        "02/27/2026,02/28/2026,Payment Thank You,,Payment,300.00,",
      ),
      card,
    );
    expect(short(s)).toEqual([
      ["2026-03-04", "45.10", "CORNER GROCER"],
      ["2026-03-02", "12.00", "BOOKSHOP"],
      ["2026-02-28", "-300.00", "Payment Thank You"],
    ]);
    expect(s.rows[0]).toMatchObject({ authorized: "2026-03-02", category: "Groceries" });
    expect(s).toMatchObject({ unsure: false, balance: null, pending: 0 });
  });

  it("reads a card whose purchases are positive", () => {
    const s = readStatement(
      lines(
        "Date,Description,Amount",
        "03/02/2026,CORNER GROCER,45.10",
        "02/27/2026,AUTOPAY PAYMENT - THANK YOU,-300.00",
      ),
      card,
    );
    expect(s.rows.map((r) => r.amount)).toEqual(["45.10", "-300.00"]);
  });

  it("reads separate debit and credit columns, whatever sign they carry", () => {
    const s = readStatement(
      lines(
        "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit",
        "2026-03-01,2026-03-03,1234,CAFE,Dining,8.50,",
        "2026-02-20,2026-02-21,1234,CREDIT CARD PMT,Payment/Credit,,-100.00",
      ),
      card,
    );
    expect(short(s)).toEqual([
      ["2026-03-03", "8.5", "CAFE"],
      ["2026-02-21", "-100", "CREDIT CARD PMT"],
    ]);
  });

  it("looks past a summary above the header and takes the running balance", () => {
    const s = readStatement(
      lines(
        "Description,,Summary Amt.",
        'Beginning balance as of 03/01/2026,,"1,000.00"',
        "",
        "Date,Description,Amount,Running Bal.",
        '03/01/2026,Beginning balance as of 03/01/2026,,"1,000.00"',
        '03/05/2026,"RENT, MARCH","-400.00","600.00"',
        '03/05/2026,PAYROLL,"1,500.00","2,100.00"',
      ),
      bank,
    );
    expect(short(s)).toEqual([
      ["2026-03-05", "400.00", "RENT, MARCH"],
      ["2026-03-05", "-1500.00", "PAYROLL"],
    ]);
    expect(s.balance).toEqual({ amount: "2100.00", on: "2026-03-05" });
  });

  it("takes the balance from the top row when the newest comes first", () => {
    const s = readStatement(
      lines(
        "Date,Description,Amount,Balance",
        "03/05/2026,PAYROLL,1500.00,2100.00",
        "03/05/2026,RENT,-400.00,600.00",
        "03/01/2026,SHOP,-10.00,1000.00",
      ),
      bank,
    );
    expect(s.balance).toEqual({ amount: "2100.00", on: "2026-03-05" });
  });

  it("uses a debit or credit word beside amounts with no sign", () => {
    const s = readStatement(
      lines(
        "Date,Description,Amount,Transaction Type",
        "3/5/2026,RENT,400.00,debit",
        "3/5/2026,PAYROLL,1500.00,credit",
      ),
      bank,
    );
    expect(s.rows.map((r) => r.amount)).toEqual(["400.00", "-1500.00"]);
    expect(s.unsure).toBe(false);
  });

  it("reads a file with no header", () => {
    const s = readStatement(
      lines(
        '"03/05/2026","-52.10","*","","CORNER GROCER PURCHASE"',
        '"03/04/2026","900.00","*","","PAYROLL"',
      ),
      bank,
    );
    expect(short(s)).toEqual([
      ["2026-03-05", "52.10", "CORNER GROCER PURCHASE"],
      ["2026-03-04", "-900.00", "PAYROLL"],
    ]);
  });

  it("reads European files: semicolons, decimal commas, the day first", () => {
    const s = readStatement(
      lines("Booking date;Payee;Amount;Balance", "04/03/2026;Bäcker;-1.234,50;99,10"),
      { accountType: "depository", country: "DE" },
    );
    expect(short(s)).toEqual([["2026-03-04", "1234.50", "Bäcker"]]);
    expect(s.balance).toEqual({ amount: "99.10", on: "2026-03-04" });
  });

  it("isn't fooled by a shop's autopay, and says when its reading is a close call", () => {
    const shop = readStatement(
      lines(
        "Date,Description,Amount",
        "03/02/2026,PHONE CO WIRELESS AUTOPAY,80.00",
        "03/02/2026,CORNER GROCER,45.10",
        "03/03/2026,BOOKSHOP,12.00",
        "03/04/2026,BOOKSHOP RETURN,-12.00",
      ),
      card,
    );
    expect(shop.rows.map((r) => r.amount)).toEqual(["80.00", "45.10", "12.00", "-12.00"]);
    const typed = readStatement(
      lines(
        "Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD)",
        "03/01/2026,03/02/2026,PHONE CO*BILL PAYMENT,Phone Co,Other,Purchase,90.00",
        "03/01/2026,03/02/2026,ACH DEPOSIT INTERNET TRANSFER FROM ACCOUNT ENDING IN 1234,Ach Deposit,Payment,Payment,-200.00",
      ),
      card,
    );
    expect(typed.rows.map((r) => r.amount)).toEqual(["90.00", "-200.00"]);
    expect(typed.unsure).toBe(false);
    const few = readStatement(
      lines(
        "Date,Description,Amount",
        "03/02/2026,PAYMENT RECEIVED,-80.00",
        "03/03/2026,SHOP RETURN,-12.00",
        "03/04/2026,SHOP,15.00",
      ),
      card,
    );
    expect(few).toMatchObject({ unsure: true, rows: [{ amount: "-80.00" }, {}, {}] });
  });

  it("reads a little-used card, and asks when payments go the way most rows do", () => {
    const read = (payment: string) =>
      readStatement(
        lines(
          "Posted Date,Payee,Amount",
          "03/02/2026,CAFE,-8.50",
          `03/03/2026,${payment},100.00`,
          `03/20/2026,${payment},100.00`,
        ),
        card,
      );
    expect(read("BA ELECTRONIC PAYMENT").rows[0]?.amount).toBe("8.50");
    expect(read("BRANCH PAYMENT").unsure).toBe(true);
  });

  it("names a row by its name, not by the word debit beside it", () => {
    const s = readStatement(
      lines("Date,Transaction,Name,Memo,Amount", "2026-03-04,DEBIT,CORNER GROCER,Web,-5.00"),
      bank,
    );
    expect(s.rows[0]?.description).toBe("CORNER GROCER");
  });

  it("follows the running balance when a file is all one day", () => {
    const rows = ["03/05/2026,B,-5.00,95.00", "03/05/2026,A,-10.00,100.00"];
    const read = (r: string[]) =>
      readStatement(lines("Date,Description,Amount,Balance", ...r), bank).balance?.amount;
    expect(read(rows)).toBe("95.00");
    expect(read([...rows].reverse())).toBe("95.00");
  });

  it("lets a day over 12 settle which number is the month", () => {
    const s = readStatement(
      lines("Date,Description,Amount", "03/04/2026,A,-1.00", "25/03/2026,B,-2.00"),
      bank,
    );
    expect(s.rows.map((r) => r.date)).toEqual(["2026-04-03", "2026-03-25"]);
  });

  it("asks when a few rows alone would decide which way a card's money went", () => {
    const rows = ["SHOP,45.00", "RETURN,-20.00", "RETURN,-10.00"].map((r) => `2026-05-01,${r}`);
    const text = ["Date,Description,Amount", ...rows].join("\n");
    const card = { accountType: "credit", country: "US" };
    expect(readStatement(text, card).unsure).toBe(true);
    const said = readStatement(text, { ...card, out: "positive" });
    expect(said).toMatchObject({
      unsure: false,
      out: "positive",
      rows: [{ amount: "45.00" }, {}, {}],
    });
  });

  it("takes a minus among the money out as money back, and none when they all have one", () => {
    const read = (...out: string[]) =>
      readStatement(
        ["Date,Description,Money Out,Money In", ...out.map((o) => `2026-05-01,X,${o},`)].join("\n"),
        { accountType: "depository", country: "GB" },
      ).rows.map((r) => r.amount);
    expect(read("20.00", "9.00", "7.00", "-5.00")).toEqual(["20", "9", "7", "-5"]);
    expect(read("-20.00", "-5.00")).toEqual(["20", "5"]);
    expect(read("-20.00", "-9.00", "-7.00", "5.00")).toEqual(["20", "9", "7", "-5"]);
    // Too even to tell: one purchase with two refunds looks the same as two purchases and one.
    expect(() => read("45.00", "-20.00", "-10.00")).toThrow(/money_out and money_in/);
    expect(() => read("-1500.00", "5.00")).toThrow(/too evenly/);
    // A total at the end has no day, so it says nothing about the column.
    const total = "Date,Details,Debit,Credit\n2026-05-01,RENT,-15.00,\n,Total debits,15.00,30.00";
    expect(readStatement(total, { accountType: "depository", country: "US" }).rows).toMatchObject([
      { amount: "15" },
    ]);
    const own = "date,description,money_out,money_in\n2026-05-01,REFUND,-20.00,";
    expect(() => readStatement(own, { accountType: "credit", country: "US" })).toThrow(/no minus/);
  });

  it("leaves pending rows for the next file, and swaps on request", () => {
    const text = lines(
      "Date,Status,Description,Amount",
      "2026-03-05,Pending,A,-1.00",
      "2026-03-04,Posted,B,-2.00",
    );
    expect(readStatement(text, bank)).toMatchObject({ pending: 1, rows: [{ amount: "2.00" }] });
    expect(readStatement(text, { ...bank, swap: true }).rows[0]?.amount).toBe("-2.00");
  });

  it("says so when it can't tell which way the money went", () => {
    const s = readStatement(lines("Date,Description,Amount", "2026-03-04,B,2.00"), bank);
    expect(s.unsure).toBe(true);
  });

  it("explains what's wrong with a file it can't read", () => {
    expect(() => readStatement("%PDF-1.7 ...", bank)).toThrow(/isn't a CSV/);
    expect(() => readStatement("hello\nworld", bank)).toThrow(/No date and amount/);
    expect(() =>
      readStatement(lines("Date,Description,Amount", "2026-03-04,B,2.00", "soon,C,1.00"), bank),
    ).toThrow(/Line 3 .*Nothing was saved/);
    expect(() => readStatement("Date,Description,Amount\n", bank)).toThrow(/no posted/);
  });
});

describe("fileCategory", () => {
  const of = (description: string, category: string, out = true, accountType = "credit") =>
    fileCategory({ description, category, out, accountType })?.detailed ?? null;

  it.each([
    ["Dining", "FOOD_AND_DRINK_RESTAURANT"],
    ["Merchandise & Supplies-Groceries", "FOOD_AND_DRINK_GROCERIES"],
    ["Supermarkets", "FOOD_AND_DRINK_GROCERIES"],
    ["Gas/Automotive", "TRANSPORTATION_GAS"],
    ["Gas & Electric Utilities", "RENT_AND_UTILITIES_OTHER_UTILITIES"],
    ["Bills & Utilities", "RENT_AND_UTILITIES_OTHER_UTILITIES"],
    ["Travel-Airline", "TRAVEL_FLIGHTS"],
    ["Health & Wellness", "MEDICAL_OTHER_MEDICAL"],
    ["Something new", null],
    ["", null],
  ])("%s", (said, expected) => {
    expect(of("ACME 123", said)).toBe(expected);
  });

  it.each([
    "Payment to Chase card ending in 1234 03/01",
    "APPLECARD GSBANK PAYMENT 1234",
    "AMERICAN EXPRESS ACH PMT M1234",
    "CAPITAL ONE MOBILE PMT CA1234",
    "DISCOVER E-PAYMENT 1234",
    "Online Banking payment to CRD 1234",
    "CAPITAL ONE CRCARDPMT 1234",
    "CARDMEMBER SERV WEB PYMT",
    "WELLS FARGO CARD CCPYMT",
    "BARCLAYCARD US CREDITCARD 1234",
  ])("knows a card's bill paid from checking: %s", (description) => {
    expect(of(description, "", true, "depository")).toBe("LOAN_PAYMENTS_CREDIT_CARD_PAYMENT");
  });

  it.each([
    "RECURRING PAYMENT AUTHORIZED ON 03/01 VIDEO SITE CARD 1234",
    "CAPITAL ONE AUTO PAYMENT",
    "CHASE MORTGAGE PAYMENT",
    "ELECTRIC CO PAYMENT",
  ])("and what only looks like one: %s", (description) => {
    expect(of(description, "", true, "depository")).not.toBe("LOAN_PAYMENTS_CREDIT_CARD_PAYMENT");
  });

  it("tells a card's payments from refunds", () => {
    expect(of("CAPITAL PMT 01MAR", "Payment/Credit", false)).toBe(
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
    );
    expect(of("ACME RETURN", "Shopping", false)).toBe(
      "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE",
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  billsUntilPayday,
  depositPaydays,
  earliestLanding,
  type PlannedMoney,
  typicalPaycheck,
  type UpcomingBill,
  upcomingBills,
  workplacePaydays,
} from "../src/policy/bills.js";
import { cashPosition } from "../src/policy/cash.js";
import { evaluatePolicy } from "../src/policy/engine.js";
import { parsePolicy } from "../src/policy/policy.js";
import type { Snapshot } from "../src/policy/snapshot.js";
import { describeBuffer, glance } from "../src/policy/styles.js";
import { upcomingMoney } from "../src/policy/upcoming.js";
import type { Recurring } from "../src/spending/spending.js";

const CHECKING = "00000000-0000-4000-8000-000000000001";
const SAVINGS = "00000000-0000-4000-8000-000000000002";
const CARD = "00000000-0000-4000-8000-000000000003";

function recurring(over: Partial<Recurring>): Recurring {
  return {
    key: "x",
    payee: "X",
    kind: "bill",
    category: "bills",
    category_label: "Bills",
    category_detailed: null,
    cadence: "monthly",
    amount: "100.00",
    yearly: "1200.00",
    last_date: "2026-11-10",
    next_date: "2026-12-10",
    active: true,
    accounts: [
      {
        id: CHECKING,
        name: "Checking",
        institution_name: "Bank",
        type: "depository",
        amount: "100.00",
        yearly: "1200.00",
      },
    ],
    history: [],
    increase: null,
    review: null,
    next_from: { account_id: CHECKING, by_hand: false, basis: "last_charge" },
    list: "autopays",
    per_charge: "100.00",
    varies: false,
    ...over,
  };
}

describe("upcoming bills", () => {
  it("lists each time a bill comes due, with an overdue one due today", () => {
    const bills = upcomingBills(
      {
        recurring: [
          recurring({ key: "rent", payee: "Rent", amount: "1500.00", yearly: "18000.00" }),
          recurring({ key: "gone", active: false }),
        ],
        payments: [
          recurring({
            key: "loan",
            payee: "Loan",
            kind: "loan",
            next_date: "2026-12-01",
            amount: "300.00",
            yearly: "3600.00",
          }),
        ],
      },
      "2026-12-04",
      30,
    );
    expect(bills.map((b) => [b.key, b.date, b.amount])).toEqual([
      ["loan", "2026-12-04", "300.00"],
      ["rent", "2026-12-10", "1500.00"],
      ["loan", "2026-12-31", "300.00"],
    ]);
  });

  it("prices a bill that moves at its average when that's above the latest charge", () => {
    const [nes] = upcomingBills(
      { recurring: [recurring({ amount: "80.00", yearly: "1440.00" })], payments: [] },
      "2026-12-04",
      20,
    );
    expect(nes?.amount).toBe("120.00");
  });

  it("follows a move to an account that shares no transactions, and a bill paid by hand", () => {
    const bills = upcomingBills(
      {
        recurring: [
          recurring({
            key: "nes",
            next_from: { account_id: SAVINGS, by_hand: false, basis: "switch" },
          }),
          recurring({
            key: "rent",
            next_from: { account_id: null, by_hand: true, basis: "recorded" },
          }),
        ],
        payments: [],
      },
      "2026-12-04",
      20,
    );
    expect(bills.map((b) => [b.key, b.account_id, b.by_hand])).toEqual([
      ["nes", SAVINGS, false],
      ["rent", null, true],
    ]);
  });
});

describe("paydays", () => {
  it("reads a workplace schedule, twice a month by default", () => {
    expect(workplacePaydays({ paychecks_per_year: 24 }, "2026-12-04", 3)).toEqual([
      "2026-12-15",
      "2026-12-31",
      "2027-01-15",
    ]);
  });

  it("works out paydays from paychecks seen landing, or says it can't", () => {
    const deposits = ["2026-10-16", "2026-10-30", "2026-11-13", "2026-11-27"].map((date) => ({
      date,
      payee: "ACME PAYROLL",
    }));
    expect(depositPaydays(deposits, "2026-12-04", 2)).toEqual(["2026-12-11", "2026-12-25"]);
    expect(depositPaydays(deposits.slice(0, 2), "2026-12-04")).toBeNull();
    // Stopped two months ago: a new job, or paid elsewhere now.
    expect(depositPaydays(deposits, "2027-02-01")).toBeNull();
  });
});

const bill = (over: Partial<UpcomingBill>): UpcomingBill => ({
  key: "x",
  payee: "X",
  kind: "bill",
  date: "2026-12-10",
  amount: "100.00",
  account_id: CHECKING,
  by_hand: false,
  ...over,
});

const card = {
  account_id: CARD,
  name: "Savor",
  kind: "credit",
  last_statement_balance: "900.00",
  minimum_payment: "40.00",
  next_payment_due_date: "2026-12-12",
  current_balance: "1200.00",
  institution_name: "Capital One",
};

describe("bills until payday", () => {
  const base = {
    today: "2026-12-04",
    liabilities: [card],
    pay: { paydays: ["2026-12-15", "2026-12-31"], basis: "workplace" as const },
    cashAccountIds: new Set([CHECKING, SAVINGS]),
    payStatementInFull: true,
  };

  it("adds the cash accounts' bills and the card statements due by the next payday", () => {
    const due = billsUntilPayday({
      ...base,
      bills: [
        bill({ key: "nes", payee: "NES", date: "2026-12-08" }),
        bill({ key: "rent", payee: "Rent", by_hand: true, account_id: null, amount: "1500.00" }),
        bill({ key: "phone", payee: "Phone", account_id: CARD }),
        bill({ key: "late", payee: "Later", date: "2026-12-20" }),
        bill({ key: "after", payee: "Just after payday", date: "2026-12-17", amount: "50" }),
        bill({ key: "c1", payee: "CAPITAL ONE", kind: "card_payment", issuer: "Capital One" }),
        bill({ key: "g", payee: "Gemini", kind: "card_payment", issuer: "Gemini", amount: "250" }),
      ],
    });
    expect(due).toMatchObject({ payday: "2026-12-15", until: "2026-12-15", basis: "workplace" });
    // The phone is on a card (its statement pays it), Later and Just after payday come after the
    // paycheck lands, and Capital One's payment is its statement, counted once.
    expect(due.bills.map((b) => b.payee)).toEqual(["NES", "Gemini", "Rent", "Savor statement"]);
    expect(due.total.toFixed(2)).toBe("2750.00");
  });

  it("leaves out a statement paid since it was issued, whatever went on the card after", () => {
    const due = billsUntilPayday({
      ...base,
      liabilities: [{ ...card, paid_since_statement: "900.00" }],
      bills: [],
    });
    expect(due.bills).toEqual([]);
    const part = billsUntilPayday({
      ...base,
      liabilities: [{ ...card, paid_since_statement: "600.00" }],
      bills: [],
    });
    expect(part.bills).toMatchObject([{ payee: "Savor statement", amount: "300.00" }]);
  });

  it("is done with a statement once the payment left only what was refunded since", () => {
    const left = (over: object, payStatementInFull = true) =>
      billsUntilPayday({
        ...base,
        payStatementInFull,
        liabilities: [{ ...card, refunded_since_statement: "100.00", ...over }],
        bills: [],
      }).bills.map((b) => b.amount);
    // The autopay took the statement less a refund that posted the day after it was issued.
    expect(left({ paid_since_statement: "800.00" })).toEqual([]);
    expect(left({ unseen_payment: "800.00" })).toEqual([]);
    // Before it does, all of the statement is held: some banks' autopays take it whole.
    expect(left({})).toEqual(["900.00"]);
    expect(left({ paid_since_statement: "300.00" })).toEqual(["600.00"]);
    // A refund never counts toward the minimum, and a bank may give no statement at all.
    expect(left({}, false)).toEqual(["40.00"]);
    expect(left({ last_statement_balance: null }, false)).toEqual(["40.00"]);
  });

  it("holds the bills just after payday too when the owner asks (late_days)", () => {
    const due = billsUntilPayday({
      ...base,
      lateDays: 2,
      bills: [bill({ key: "after", payee: "Just after payday", date: "2026-12-17", amount: "50" })],
    });
    expect(due).toMatchObject({ until: "2026-12-17" });
    expect(due.bills.map((b) => b.payee)).toContain("Just after payday");
  });

  it("covers the period after a payday when the paycheck may already be in", () => {
    const due = billsUntilPayday({ ...base, today: "2026-12-13", bills: [] });
    expect(due).toMatchObject({ payday: "2026-12-31", until: "2026-12-31" });
    // Two business days early: a Tuesday paycheck can land from the Friday before, so on the
    // Saturday the statement due after payday has to come out of the cash already in.
    const saturday = billsUntilPayday({
      ...base,
      today: "2026-12-12",
      liabilities: [{ ...card, next_payment_due_date: "2026-12-17" }],
      bills: [],
    });
    expect(saturday).toMatchObject({ payday: "2026-12-31", until: "2026-12-31" });
    expect(saturday.bills.map((b) => [b.payee, b.date])).toEqual([
      ["Savor statement", "2026-12-17"],
    ]);
    expect(billsUntilPayday({ ...base, today: "2026-12-10", bills: [] }).payday).toBe("2026-12-15");
    expect(earliestLanding("2026-12-15")).toBe("2026-12-11");
    expect(earliestLanding("2026-12-31")).toBe("2026-12-29");
    // Bank holidays don't count: the Tuesday after Martin Luther King Jr. Day, the Friday after
    // Thanksgiving, and a payday on New Year's Day (paid the bank day before).
    expect(earliestLanding("2027-01-19")).toBe("2027-01-14");
    expect(earliestLanding("2026-11-27")).toBe("2026-11-24");
    expect(earliestLanding("2027-01-01")).toBe("2026-12-29");
  });

  it("covers a month without a known payday, and a statement already due rolls to the next", () => {
    const due = billsUntilPayday({
      ...base,
      today: "2026-12-20",
      pay: null,
      bills: [],
    });
    expect(due).toMatchObject({ payday: null, until: "2027-01-20", basis: "month" });
    expect(due.bills).toEqual([
      { payee: "Savor statement", kind: "card_statement", date: "2027-01-11", amount: "1200.00" },
    ]);
  });
});

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  const acct = (id: string, name: string, type: string, subtype: string, current: string) => ({
    id,
    name,
    type,
    subtype,
    currency: "USD",
    current,
    available: null,
    balance_as_of: "2026-12-04 12:00:00+00",
  });
  return {
    today: "2026-12-04",
    investing_enabled: true,
    accounts: [
      {
        ...acct(CHECKING, "Checking", "depository", "checking", "3000.00"),
        average_balance: "900",
      },
      { ...acct(SAVINGS, "Savings", "depository", "savings", "9000.00"), average_balance: "2000" },
      acct(CARD, "Savor", "credit", "credit card", "1200.00"),
    ],
    liabilities: [{ ...card, apr_percentage: "29.99", interest_charged_365d: "0" }],
    holdings: [],
    spending: [{ month: "2026-11", outflow: "4000.00" }],
    bills: [bill({ key: "rent", payee: "Rent", amount: "1500.00" })],
    pay: { paydays: ["2026-12-15"], basis: "workplace" },
    ...over,
  };
}

const policy = parsePolicy({
  version: 1,
  cash: { buffer: { bills_until_payday: true, plus: "1000.00" } },
}).policy;

describe("a bills-until-payday buffer", () => {
  it("is the bills before payday plus the margin, measured against today alone", () => {
    const cash = cashPosition(policy, snapshot());
    // Rent 1,500 + Savor's statement 900 + 1,000.
    expect(cash.buffer?.toFixed(2)).toBe("3400.00");
    expect(cash.todayOnly).toBe(true);
    // 12,000 today; the 2,900 average doesn't hold the paycheck's leftover back.
    expect(cash.aboveBuffer.toFixed(2)).toBe("8600.00");
    const [check] = evaluatePolicy(policy, snapshot()).filter((f) => f.check === "cash_buffer");
    expect(check).toMatchObject({ status: "action", amount: "8600.00" });
    expect(check?.summary).toBe("Cash is $8,600 above the $3,400 buffer (today $12,000).");
  });

  it("is short when today's cash won't cover the bills and the margin", () => {
    const s = snapshot();
    for (const a of s.accounts) if (a.type === "depository") a.current = "1000.00";
    const cash = cashPosition(policy, s);
    expect(cash.shortOfBuffer.toFixed(2)).toBe("1400.00");
  });

  it("reads as the owner's own buffer wherever the rules are listed", () => {
    expect(describeBuffer(policy.cash.buffer)).toBe("upcoming bills + $1,000 cushion");
    expect(glance(policy).cash).toBe("Upcoming bills + $1,000 cushion");
  });

  it("needs a margin written as money", () => {
    expect(() =>
      parsePolicy({ version: 1, cash: { buffer: { bills_until_payday: true, plus: 1000 } } }),
    ).toThrow();
  });
});

describe("the upcoming-money ledger (decision 0040)", () => {
  const planned: PlannedMoney[] = [
    {
      id: "p1",
      date: "2026-12-10",
      amount: "800.00",
      direction: "out",
      account_id: null,
      label: "Trip to Zagreb",
      added_by: "agent",
    },
    {
      id: "p2",
      date: "2026-12-12",
      amount: "300.00",
      direction: "in",
      account_id: null,
      label: "Money back from a friend",
      added_by: "owner",
    },
    {
      id: "p3",
      date: "2026-12-20",
      amount: "500.00",
      direction: "out",
      account_id: null,
      label: "Gift after payday",
      added_by: "owner",
    },
  ];
  const pay = {
    paydays: ["2026-12-15", "2026-12-31"],
    basis: "workplace" as const,
    paycheck: { amount: "4000.00", account_id: SAVINGS },
  };

  it("lists paychecks, bills, statements and one-offs in one dated list", () => {
    const s = snapshot({ planned, pay });
    const ledger = upcomingMoney(policy, s);
    expect(ledger.entries.map((e) => [e.date, e.direction, e.label, e.amount, e.kind])).toEqual([
      ["2026-12-10", "out", "Rent", "1500.00", "autopay"],
      ["2026-12-10", "out", "Trip to Zagreb", "800.00", "planned"],
      ["2026-12-12", "in", "Money back from a friend", "300.00", "planned"],
      ["2026-12-12", "out", "Savor statement", "900.00", "card_statement"],
      ["2026-12-15", "in", "Paycheck", "4000.00", "paycheck"],
      ["2026-12-20", "out", "Gift after payday", "500.00", "planned"],
      ["2026-12-31", "in", "Paycheck", "4000.00", "paycheck"],
    ]);
    // 12,000 today, lowest after the statement: 12,000 - 1,500 - 800 + 300 - 900.
    expect(ledger.bank_cash_today).toBe("12000.00");
    // Counted through the last payday listed, the day before the one after it could come.
    expect(ledger.low_point).toEqual({
      date: "2026-12-12",
      balance: "9100.00",
      through: "2026-12-31",
    });
    // The buffer holds the trip (going out before payday), not the gift after it, and doesn't
    // count money coming in until it lands: rent 1,500 + Savor 900 + trip 800 + 1,000.
    expect(ledger.buffer).toMatchObject({ amount: "4200.00", payday: "2026-12-15" });
    expect(cashPosition(policy, s).buffer?.toFixed(2)).toBe("4200.00");
  });

  it("doesn't count a paycheck that may already be in, and leaves out other accounts' one-offs", () => {
    const s = snapshot({
      today: "2026-12-12",
      planned: [{ ...(planned[0] as PlannedMoney), date: "2026-12-13", account_id: CARD }],
      pay,
    });
    const ledger = upcomingMoney(policy, s);
    const paychecks = ledger.entries.filter((e) => e.kind === "paycheck");
    expect(paychecks.map((e) => [e.date, e.may_have_landed ?? false])).toEqual([
      ["2026-12-15", true],
      ["2026-12-31", false],
    ]);
    const trip = ledger.entries.find((e) => e.kind === "planned");
    expect(trip).toMatchObject({ bank_cash: false });
    // The buffer runs to Dec 31 and the trip on the card isn't bank money.
    expect(ledger.buffer.payday).toBe("2026-12-31");
    expect(ledger.buffer.bills_total).not.toContain("800");
  });

  it("stops counting bank cash where a paycheck's amount isn't known", () => {
    const ledger = upcomingMoney(
      policy,
      snapshot({ planned, pay: { paydays: ["2026-12-15", "2026-12-31"], basis: "workplace" } }),
    );
    // Its bank shares no transactions: the walk ends the day before it, not two months of bills
    // later with nothing coming in.
    expect(ledger.low_point).toEqual({
      date: "2026-12-12",
      balance: "9100.00",
      through: "2026-12-14",
    });
  });

  it("reads a paycheck's usual amount and account from the ones seen landing", () => {
    const d = (date: string, amount: string, account_id = SAVINGS) => ({
      date,
      payee: "AMEX PAYROLL",
      amount,
      account_id,
    });
    expect(
      typicalPaycheck(
        [
          d("2026-10-15", "4300.00", CHECKING),
          d("2026-10-31", "4500.00", CHECKING),
          d("2026-11-15", "4360.76"),
          d("2026-11-30", "9000.00"),
          { date: "2026-11-20", payee: "Venmo", amount: "50.00" },
        ],
        "2026-12-04",
      ),
    ).toEqual({ amount: "4500.00", account_id: SAVINGS });
    expect(typicalPaycheck([d("2026-11-15", "4360.76")], "2026-12-04")).toBeNull();
    // A paycheck split across two accounts is one paycheck.
    expect(
      typicalPaycheck(
        [
          d("2026-10-31", "4000.00"),
          d("2026-11-15", "3500.00"),
          d("2026-11-15", "500.00", CHECKING),
          d("2026-11-30", "4100.00"),
        ],
        "2026-12-04",
      ),
    ).toEqual({ amount: "4000.00", account_id: SAVINGS });
  });
});

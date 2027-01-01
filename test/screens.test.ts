import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { Action, ActionQueue } from "../src/actions/actions.js";
import { agentLog } from "../src/actions/agentLog.js";
import { agentPrompt } from "../src/actions/schedule.js";
import { connect } from "../src/db/client.js";
import { appUser, auditEvent, item } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";
import { CHECKS, runChecks, type ScreenInputs } from "../src/screens/checks.js";
import { closeProblem, listProblems } from "../src/screens/problems.js";
import { failingChecks, recordScreenChecks } from "../src/screens/screens.js";
import { createApp } from "../src/server/app.js";
import { placeAutopay, type Recurring, type SpendingReport } from "../src/spending/spending.js";

const TODAY = "2026-12-04";
const NOW = new Date(`${TODAY}T15:00:00Z`);

function recurring(over: Partial<Recurring> = {}): Recurring {
  return {
    key: "netflix",
    payee: "Netflix",
    kind: "subscription",
    category: "entertainment",
    category_label: "Entertainment",
    category_detailed: "ENTERTAINMENT_TV_AND_MOVIES",
    cadence: "monthly",
    amount: "17.99",
    yearly: "215.88",
    last_date: "2026-11-20",
    next_date: "2026-12-20",
    active: true,
    accounts: [
      {
        id: "chase",
        name: "Chase Checking",
        institution_name: "Chase",
        type: "depository",
        amount: "17.99",
        yearly: "215.88",
      },
    ],
    history: [],
    increase: null,
    review: null,
    next_from: { account_id: "chase", by_hand: false, basis: "last_charge" },
    list: "autopays",
    per_charge: "17.99",
    varies: false,
    ...over,
  };
}

function action(over: Partial<Action> = {}): Action {
  return {
    id: "a1",
    title: "Move your bills to SoFi",
    rationale: "",
    state: "approved",
    category: "cash",
    expected_annual_value: "100.00",
    finding_key: null,
    source: "tidysum",
    validation: { violations: [], warnings: [] },
    steps: [{ text: "Change the payment account on each biller's site", by: "agent" }],
    snoozed_until: null,
    not_before: null,
    due_by: null,
    follow_up_of: null,
    wait_for: null,
    market: null,
    starts_on: null,
    next_step: null,
    headline: null,
    timing: null,
    position: null,
    created_at: NOW.toISOString(),
    decided_at: NOW.toISOString(),
    actions: [],
    progress: null,
    revised_at: null,
    carried_by: "agent",
    finding: null,
    ...over,
  } as Action;
}

/** A household whose pages all agree; each test breaks one thing. */
function inputs(over: Partial<ScreenInputs> = {}): ScreenInputs {
  const queue: ActionQueue = {
    queue: [],
    snoozed: 0,
    extras: [],
    in_progress: [],
    scheduled: [],
    finished: [],
  };
  return {
    today: TODAY,
    now: NOW,
    actions: queue,
    unapproved_finished: [],
    orphaned: [],
    spending: {
      recurring: [
        recurring(),
        recurring({
          key: "xcel",
          payee: "Xcel Energy",
          kind: "bill",
          amount: "120.00",
          yearly: "1081.44",
          per_charge: "90.12",
        }),
      ],
      payments: [
        recurring({
          key: "gemini",
          payee: "Gemini card payment",
          kind: "card_payment",
          amount: "187.00",
          yearly: "17500.00",
          per_charge: "1458.33",
          list: "cards",
        }),
        recurring({
          key: "rent",
          payee: "Rent",
          kind: "bill",
          amount: "2650.00",
          yearly: "31800.00",
          per_charge: "2650.00",
          next_from: { account_id: "sofi", by_hand: true, basis: "recorded" },
          list: "by_hand",
        }),
      ],
      switches: [],
      pay_from: [
        {
          id: "chase",
          name: "Chase Checking",
          institution_name: "Chase",
          type: "depository",
          subtype: "checking",
          mask: null,
        },
        {
          id: "sofi",
          name: "SoFi Savings",
          institution_name: "SoFi",
          type: "depository",
          subtype: "savings",
          mask: null,
        },
      ],
    } as unknown as SpendingReport,
    cash: {
      accounts: [{ today: "5000.00" }, { today: "7000.25" }],
    } as unknown as ScreenInputs["cash"],
    allocation: {
      state: "ready",
      buckets: [
        { current: "54.0", target: "54" },
        { current: "36.0", target: "36" },
        { current: "10.0", target: "10" },
      ],
      bank_cash: { today: "12000.25" },
    } as unknown as ScreenInputs["allocation"],
    banks: [
      {
        id: "i1",
        name: "Chase",
        source: "plaid",
        status: "active",
        last_synced_at: "2026-12-04 09:00:00+00",
      },
      { id: "i2", name: "Old export", source: "csv", status: "active", last_synced_at: null },
    ],
    last_run: { at: "2026-12-04T14:00:00.000Z", ok: true, timed_out: false },
    ...over,
  };
}

const failing = (i: ScreenInputs) => runChecks(i).problems.map((p) => p.check);

describe("screen checks", () => {
  it("pass when every page agrees", () => {
    expect(runChecks(inputs())).toEqual({ checked: CHECKS.length, problems: [] });
  });

  it("catch a charge that disagrees with its yearly cost", () => {
    const i = inputs();
    i.spending.recurring[1] = recurring({ kind: "bill", per_charge: "187.00", yearly: "17500.00" });
    const [p] = runChecks(i).problems;
    expect(p).toMatchObject({
      check: "spending.charge_matches_year",
      page: "spending",
      fix: "code",
    });
    expect(p?.text).toBe("Netflix shows $187 a charge 12 times a year but $17,500 a year.");
  });

  it("hold for a charge whose amount moves: the page shows the average it is priced at", () => {
    // A haircut with a tip: $42 the latest time, priced at its average of $41.75 a month.
    const r = placeAutopay(
      recurring({
        key: "barber",
        payee: "Barbershop",
        amount: "42.00",
        yearly: "501.00",
        accounts: [
          { ...recurring().accounts[0], amount: "42.00", yearly: "501.00" },
        ] as Recurring["accounts"],
      }),
    );
    expect(r).toMatchObject({ per_charge: "41.75", varies: true, list: "autopays" });
    expect(placeAutopay(recurring())).toMatchObject({ per_charge: "17.99", varies: false });
    const i = inputs();
    i.spending.recurring.push(r);
    expect(failing(i)).toEqual([]);
  });

  it("leave a service paid from two accounts to its own finding", () => {
    const i = inputs();
    const r = recurring({ yearly: "431.76" });
    r.accounts.push({ ...r.accounts[0], id: "card" } as Recurring["accounts"][number]);
    i.spending.recurring[0] = r;
    expect(failing(i)).toEqual([]);
  });

  it("catch a card's payment or a bill paid by hand listed among Autopays", () => {
    const i = inputs();
    i.spending.payments = i.spending.payments.map((r) => ({ ...r, list: "autopays" as const }));
    expect(failing(i)).toEqual(["spending.lists", "spending.lists"]);
    expect(runChecks(i).problems[0]?.text).toBe(
      "Gemini card payment shows as an autopay, but is its card's payment.",
    );
  });

  it("catch a purchase made in person listed among Autopays", () => {
    const i = inputs();
    i.spending.recurring.push(
      placeAutopay(
        recurring({
          key: "barbershop",
          payee: "X Barbershop",
          category: "personal_care",
          category_label: "Personal care",
          category_detailed: "PERSONAL_CARE_HAIR_AND_BEAUTY",
        }),
      ),
    );
    expect(failing(i)).toEqual(["spending.autopays_are_autopays"]);
    expect(runChecks(i).problems[0]?.text).toBe(
      "X Barbershop is listed under Recurring payments, but it's bought in person (personal care), not charged by itself.",
    );
  });

  it("catch an autopay that moved but still shows the old account", () => {
    const i = inputs();
    i.spending.switches = [
      {
        merchant: "netflix",
        to_account_id: "sofi",
        action_id: "a1",
        state: "done",
        source: "owner",
      },
    ];
    expect(runChecks(i).problems).toMatchObject([
      { check: "spending.moved_autopay", fix: "agent", key: "spending.moved_autopay:netflix" },
    ]);
    i.spending.recurring[0] = recurring({
      next_from: { account_id: "sofi", by_hand: false, basis: "switch" },
    });
    expect(failing(i)).toEqual([]);
  });

  it("catch Cash and Investments counting different bank cash", () => {
    const i = inputs();
    i.allocation = { ...i.allocation, bank_cash: { today: "7250.00" } } as typeof i.allocation;
    expect(runChecks(i).problems).toMatchObject([
      {
        check: "cash.matches_mix",
        text: "Cash shows $12,000 in bank accounts today, but Investments works from $7,250 of bank cash.",
      },
    ]);
  });

  it("catch cash that is free to invest missing from the Cash page", () => {
    const place = { account_id: "vg", name: "Brokerage", kind: "cash", amount: "4988.66" };
    const i = inputs();
    i.allocation = {
      ...i.allocation,
      free_to_invest: { total: "4988.66", currency: "USD", places: [place] },
    } as typeof i.allocation;
    i.cash_elsewhere = { places: [place] } as unknown as typeof i.cash_elsewhere;
    expect(failing(i)).toEqual([]);
    i.cash_elsewhere = { places: [] } as unknown as typeof i.cash_elsewhere;
    expect(runChecks(i).problems).toMatchObject([{ check: "cash.shows_free_to_invest" }]);
  });

  it("catch money already sent still counted in the bank it left", () => {
    const sent = [{ account_id: "chase", amount: "4000.00", to: "Brokerage" }];
    const i = inputs({
      on_its_way: sent,
      cash: {
        accounts: [
          { account_id: "chase", account_name: "Chase Checking", today: "5000.00" },
          { account_id: "sofi", account_name: "SoFi Savings", today: "7000.25" },
        ],
      } as unknown as ScreenInputs["cash"],
    });
    expect(runChecks(i).problems).toMatchObject([
      {
        check: "cash.sent_counted_once",
        key: "cash.sent_counted_once:chase",
        text: "Chase Checking still counts $4,000 already sent to Brokerage.",
        fix: "code",
      },
    ]);
    // Taken off, with the page saying so: fine.
    const shown = i.cash?.accounts[0] as unknown as Record<string, string>;
    shown.on_its_way = "4000.00";
    expect(failing(i)).toEqual([]);
  });

  it("catch a yearly gain priced on money the account no longer holds", () => {
    const row = (today: string, balance: string) => ({
      account_id: "chase",
      account_name: "Chase Checking",
      today,
      balance,
      alternatives: [{ annual_gain: "180.00" }],
    });
    const i = inputs({
      cash: { accounts: [row("5000.00", "5000.00")] } as unknown as ScreenInputs["cash"],
    });
    i.allocation = { ...i.allocation, bank_cash: { today: "5000.00" } } as typeof i.allocation;
    expect(failing(i)).toEqual([]);
    // Before payday a checking account holds much less than usual: fine.
    (i.cash as unknown as { accounts: unknown[] }).accounts = [row("700.00", "5000.00")];
    i.allocation = { ...i.allocation, bank_cash: { today: "700.00" } } as typeof i.allocation;
    expect(failing(i)).toEqual([]);
    (i.cash as unknown as { accounts: unknown[] }).accounts = [row("0.40", "6400.00")];
    i.allocation = { ...i.allocation, bank_cash: { today: "0.40" } } as typeof i.allocation;
    expect(runChecks(i).problems).toMatchObject([
      {
        check: "cash.priced_on_whats_there",
        text: "Chase Checking offers +$180 a year, priced on $6,400 it no longer holds ($0 today).",
        fix: "code",
      },
    ]);
  });

  it("catch a figure the agent wrote into an account's job", () => {
    const job = (text: string) => ({
      key: "job:a1",
      page: "accounts" as const,
      where: "The job of Checking",
      text,
    });
    expect(
      failing(
        inputs({
          agent_text: [job("Everyday account: keeps what the bank needs to waive its fee")],
        }),
      ),
    ).toEqual([]);
    expect(
      failing(inputs({ agent_text: [job("Paycheck lands here on the 15th and the 30th")] })),
    ).toEqual([]);
    expect(
      runChecks(inputs({ agent_text: [job("Keeps $1,500 so the bank charges no fee")] })).problems,
    ).toMatchObject([
      { check: "agent.no_figures", key: "agent.no_figures:job:a1", page: "accounts", fix: "agent" },
    ]);
    expect(failing(inputs({ agent_text: [job("Earns 3.3% on the buffer")] }))).toEqual([
      "agent.no_figures",
    ]);
  });

  it("catch a mix that doesn't add up", () => {
    const i = inputs();
    (i.allocation as { buckets: { current: string; target: string }[] }).buckets[0] = {
      current: "50.0",
      target: "54",
    };
    expect(failing(i)).toEqual(["investments.adds_up"]);
  });

  it("catch Done listing what the owner never approved, and actions whose problem went away", () => {
    const i = inputs({
      actions: {
        queue: [action({ id: "q1", state: "proposed", title: "Get the card" })],
        snoozed: 0,
        extras: [],
        in_progress: [],
        scheduled: [],
        finished: [action({ id: "f1", state: "confirmed", title: "Get the card" })],
      },
      unapproved_finished: ["f1"],
      orphaned: [{ id: "q1", finding_state: "withdrawn", since: "2026-12-02" }],
    });
    expect(runChecks(i).problems.map((p) => p.text)).toEqual([
      '"Get the card" is under Done, but you never approved it.',
      '"Get the card" is still open, though what it fixes went away over a day ago.',
    ]);
  });

  it("catch a sale of something no longer held, and words that may still count one taken off", () => {
    const change = {
      id: 1,
      at: NOW.toISOString(),
      actor: "tidysum",
      kind: "sale_dropped" as const,
      note: "You no longer hold GONE in Brokerage, so that sale came off.",
      settled: false,
    };
    const waiting = (over = {}) =>
      inputs({
        actions: {
          queue: [
            action({
              id: "s1",
              state: "proposed",
              title: "Sell two losers",
              source: "mcp:claude-code",
              change,
              ...over,
            }),
          ],
          snoozed: 0,
          extras: [],
          in_progress: [],
          scheduled: [],
          finished: [],
        },
        sold_sales: [{ proposal_id: "s2", title: "Sell it", symbol: "GONE", account: "Brokerage" }],
      });
    expect(runChecks(waiting()).problems).toMatchObject([
      {
        check: "actions.sells_what_you_hold",
        fix: "code",
        text: '"Sell it" still sells GONE, which you no longer hold in Brokerage.',
      },
      { check: "actions.sold_still_counted", fix: "agent" },
    ]);
    const settled = { ...waiting({ change: { ...change, settled: true } }), sold_sales: [] };
    expect(runChecks(settled).problems).toEqual([]);
  });

  it("catch retirement limits older than the IRS's", () => {
    const on = (today: string, key = "roth_ira:2099", irs_limits = false) =>
      runChecks({
        ...inputs({
          today,
          irs_limits,
          actions: {
            queue: [action({ id: "q1", state: "proposed", finding_key: key })],
            snoozed: 0,
            extras: [],
            in_progress: [],
            scheduled: [],
            finished: [],
          },
        }),
      }).problems.filter((p) => p.check === "actions.irs_limits_are_current");
    expect(on("2027-01-01")).toEqual([]);
    expect(on("2099-01-02")).toMatchObject([
      { key: "actions.irs_limits_are_current:2099", fix: "code" },
    ]);
    // Nothing of the owner's goes by them.
    expect(on("2099-01-02", "spare_cash")).toEqual([]);
    // Without its limits a year has no action at all, so a recorded plan or IRA counts too.
    expect(on("2099-01-02", "spare_cash", true)).toHaveLength(1);
  });

  it("catch an action that leaves the owner a look-up their agent can do", () => {
    const steps = [
      { text: "Sign in to Robinhood", by: "agent" as const, needs_you: "Two-factor code" },
      { text: "Check your email for Robinhood's invite", by: "you" as const },
      { text: "Press Submit on the application", by: "you" as const },
    ];
    const i = inputs({
      actions: {
        queue: [action({ id: "q1", state: "proposed", title: "Get the Gold Card", steps })],
        snoozed: 0,
        extras: [],
        in_progress: [action({ id: "p1", source: "mcp:claude-code", steps })],
        scheduled: [],
        finished: [],
      },
    });
    expect(runChecks(i).problems).toMatchObject([
      {
        check: "actions.no_look_ups_for_you",
        fix: "code",
        text: '"Get the Gold Card" asks you to "Check your email for Robinhood\'s invite", which your agent can do.',
      },
      { check: "actions.no_look_ups_for_you", fix: "agent" },
    ]);
    // Once the step is done, nothing is left to do by hand.
    const done = inputs({
      actions: {
        queue: [],
        snoozed: 0,
        extras: [],
        in_progress: [
          action({
            steps,
            progress: { done: [2] } as Action["progress"],
            headline: "Sign in to Robinhood",
          }),
        ],
        scheduled: [],
        finished: [],
      },
    });
    expect(failing(done)).toEqual([]);
  });

  it("catch an amount shown with no currency, but not a rate or a dollar amount", () => {
    const i = inputs({
      actions: {
        queue: [
          action({
            id: "q1",
            title: "Get the Prime Visa",
            rationale: "Adding Prime Visa would earn 9.57 a year more on your spending.",
          }),
          action({
            id: "q2",
            title: "Move cash to SoFi",
            rationale: "Checking earns 0.01% on about $12,400.00; SoFi pays 3.30%, or US$9.57.",
          }),
        ],
        snoozed: 0,
        extras: [],
        in_progress: [],
        scheduled: [],
        finished: [],
      },
    });
    expect(runChecks(i).problems).toEqual([
      {
        key: "actions.money_reads_as_money:q1",
        check: "actions.money_reads_as_money",
        page: "actions",
        text: '"Get the Prime Visa" shows 9.57 with no currency.',
        fix: "code",
      },
    ]);
  });

  it("catch a sale still naming what the position was worth when it was written", () => {
    const row = {
      seq: 1,
      kind: "trade" as const,
      from_account_id: "v",
      from_account: "Brokerage",
      to_account_id: null,
      to_account: null,
      side: "sell" as const,
      symbol: "XYZ",
      amount: "3725.00",
      currency: "USD",
      held: "2450.00",
    };
    const sale = (text: string) =>
      inputs({
        actions: {
          queue: [
            action({
              id: "q1",
              title: "Sell XYZ for the tax loss",
              source: "mcp:claude-code",
              actions: [row],
              steps: [{ text, by: "agent" }],
            }),
          ],
          snoozed: 0,
          extras: [],
          in_progress: [],
          scheduled: [],
          finished: [],
        },
      });
    expect(runChecks(sale("Sell $3,725 of XYZ in Brokerage")).problems.map((p) => p.text)).toEqual([
      '"Sell XYZ for the tax loss" says to sell $3,725 of XYZ, which is worth about $2,450 today.',
    ]);
    expect(failing(sale("Sell all shares of XYZ in Brokerage (about $2,450 today)"))).toEqual([]);
    // A tiny position a few cents down still shows the same dollars: nothing stale to see.
    const tiny = inputs({
      ...sale("x"),
      actions: {
        ...sale("x").actions,
        queue: [
          action({
            id: "q2",
            title: "Sell a near-worthless pick",
            source: "tidysum",
            actions: [{ ...row, symbol: "TINY", amount: "1.90", held: "1.77" }],
            steps: [{ text: "Sell all shares of TINY in Brokerage (about $2 today)", by: "agent" }],
          }),
        ],
      },
    });
    expect(failing(tiny)).toEqual([]);
    // One that reads differently is still caught, however small.
    const down = inputs({
      ...sale("x"),
      actions: {
        ...sale("x").actions,
        queue: [
          action({
            id: "q3",
            title: "Sell a small pick",
            source: "mcp:claude-code",
            actions: [{ ...row, symbol: "SMOL", amount: "2.60", held: "2.40" }],
            steps: [{ text: "Sell $3 of SMOL in Brokerage", by: "agent" }],
          }),
        ],
      },
    });
    expect(runChecks(down).problems.map((p) => p.text)).toEqual([
      '"Sell a small pick" says to sell $3 of SMOL, which is worth about $2 today.',
    ]);
  });

  it("catch actions taking more bank cash now than sits above the buffer", () => {
    const finding = (detector: string, inputs: Record<string, unknown>) =>
      ({ detector, inputs }) as unknown as Action["finding"];
    const i = inputs({
      actions: {
        queue: [
          action({
            id: "q1",
            title: "Do a $7,500 backdoor Roth IRA for 2026",
            finding: finding("roth_ira", { available_now: "7500.00" }),
          }),
        ],
        snoozed: 0,
        extras: [],
        in_progress: [
          action({
            id: "p1",
            title: "Move the cash above your buffer to Robinhood",
            finding: finding("spare_cash", { spare: "2300.00" }),
          }),
        ],
        scheduled: [],
        finished: [],
      },
    });
    i.allocation = {
      ...i.allocation,
      bank_cash: { today: "12000.25", buffer: "9700.00", counted: "2300.25" },
    } as typeof i.allocation;
    expect(runChecks(i).problems.map((p) => p.text)).toEqual([
      '"Do a $7,500 backdoor Roth IRA for 2026" takes $7,500 and "Move the cash above your buffer to Robinhood" takes $2,300 from the bank now, but only $2,300 is above your buffer.',
    ]);
    // Once the Roth takes its share first, the two fit.
    (i.actions.queue[0] as Action).finding = finding("roth_ira", { available_now: "2300.00" });
    (i.actions.in_progress[0] as Action).finding = finding("spare_cash", { spare: "0.25" });
    expect(failing(i)).toEqual([]);
  });

  it("catch two waiting actions that move the same dollars out of one account", () => {
    const step = (text: string, amount: string) => ({ text, by: "agent" as const, amount });
    const i = inputs({
      cash: {
        accounts: [
          { account_id: "sofi", account_name: "SoFi Savings", today: "2187.00" },
          { account_id: "chk", account_name: "Checking", today: "9813.25" },
        ],
      } as unknown as ScreenInputs["cash"],
    });
    const spare = action({
      id: "s",
      state: "proposed",
      title: "Move the cash above your buffer to Robinhood individual",
      // Where it comes from is in its finding, not its step.
      steps: [{ text: "Move about $1,001 from SoFi Savings to Robinhood individual", by: "agent" }],
      finding: {
        detector: "spare_cash",
        inputs: { from: [{ account_id: "sofi", amount: "1001.00" }] },
      },
    } as unknown as Partial<Action>);
    const xMoney = (amount: string) =>
      action({
        id: "x",
        state: "proposed",
        title: "Move your paycheck and bank cash to X Money",
        steps: [
          step(
            `Once the paycheck lands there, move everything in SoFi Savings into it (about $${amount} today)`,
            amount,
          ),
        ],
      });
    i.actions.queue = [spare, xMoney("2187")];
    expect(runChecks(i).problems.map((p) => p.text)).toEqual([
      '"Move the cash above your buffer to Robinhood individual" moves $1,001 and "Move your paycheck and bank cash to X Money" moves $2,187 out of SoFi Savings, which holds $2,187.',
    ]);
    // What's left after the first move: both fit.
    i.actions.queue = [spare, xMoney("1186")];
    expect(failing(i)).toEqual([]);
  });

  it("catch a cash plan that sends more than the buffer to another bank while it also invests", () => {
    const i = inputs();
    const move = (over: Record<string, unknown>) => ({
      finding_key: "spare_cash",
      from_id: "a",
      from: "Everyday Checking",
      from_institution: "Riverbank",
      to: "Broker individual",
      amount: "1000.00",
      why: "Cash above your buffer, to be invested",
      annual_gain: "40.00",
      ...over,
    });
    i.cash = {
      accounts: [
        { account_id: "a", account_name: "Everyday Checking", today: "9000.00", keep: null },
        { account_id: "b", account_name: "Harbor Savings", today: "3000.25", keep: null },
      ],
      plan: {
        moves: [
          move({ from_id: "b", from: "Harbor Savings", amount: "2000.00" }),
          move({
            finding_key: "deposit_rate:a",
            amount: "9000.00",
            to: "Harbor Savings",
            within_bank: true,
          }),
        ],
        stays: [{ account_id: "b", name: "Harbor Savings", amount: "1000.25", keep: null }],
      },
    } as unknown as ScreenInputs["cash"];
    i.allocation = {
      ...i.allocation,
      bank_cash: { today: "12000.25", buffer: "1000.00", counted: "11000.25" },
    } as typeof i.allocation;
    expect(runChecks(i).problems.map((p) => p.key)).toEqual(["cash.plan_adds_up:bank_move"]);
    // Everything above the buffer goes to invest, and the buffer stays where it is.
    i.cash = {
      ...i.cash,
      plan: {
        moves: [
          move({ amount: "9000.00" }),
          move({ from_id: "b", from: "Harbor Savings", amount: "2000.00" }),
        ],
        stays: [{ account_id: "b", name: "Harbor Savings", amount: "1000.25", keep: null }],
      },
    } as unknown as ScreenInputs["cash"];
    expect(failing(i)).toEqual([]);
  });

  it("catch a part-done action that leads with work behind it, or one left open when all is done", () => {
    const steps = [
      { text: "Move the card autopays to Savings", by: "agent" as const },
      { text: "Move Checking above $500 to Savings", by: "agent" as const },
    ];
    const at = (over: Partial<Action>) =>
      inputs({
        actions: {
          queue: [],
          snoozed: 0,
          extras: [],
          in_progress: [action(over)],
          scheduled: [],
          finished: [],
        },
      });
    const half = { steps, progress: { status: "working", done: [1] } as Action["progress"] };
    expect(runChecks(at(half)).problems).toMatchObject([
      {
        check: "actions.says_whats_left",
        fix: "code",
        text: '"Move your bills to SoFi" has steps done but still leads with its title, not with what\'s left.',
      },
    ]);
    // Leading with what's left is right.
    expect(failing(at({ ...half, headline: "Move Checking above $500 to Savings" }))).toEqual([]);
    // Every step done but never finished: its agent closes it.
    expect(
      runChecks(at({ steps, progress: { status: "working", done: [1, 2] } as Action["progress"] }))
        .problems,
    ).toMatchObject([
      {
        check: "actions.says_whats_left",
        fix: "agent",
        text: '"Move your bills to SoFi" has every step done but is still open.',
      },
    ]);
  });

  it("catch a waiting action that moves everything out of an account that keeps money", () => {
    const at = (over: Partial<Action>, keep: string | null) => {
      const i = inputs({
        actions: {
          queue: [
            action({
              title: "Move your bank cash to Zoom Money",
              state: "proposed",
              source: "mcp:claude-code",
              finding_key: "idea:account:zoom",
              steps: [
                {
                  text: "Once the paycheck lands there, move everything in Harbor Savings into it (about $3,000 today)",
                  by: "agent",
                },
              ],
              ...over,
            }),
          ],
          snoozed: 0,
          extras: [],
          in_progress: [],
          scheduled: [],
          finished: [],
        },
      });
      i.cash = {
        ...i.cash,
        accounts: [{ account_id: "b", account_name: "Harbor Savings", today: "3000.00", keep }],
      } as unknown as ScreenInputs["cash"];
      return i;
    };
    const mine = (i: ScreenInputs) =>
      runChecks(i).problems.filter((p) => p.check === "actions.leaves_what_accounts_keep");
    expect(mine(at({}, "500.00"))).toMatchObject([
      {
        check: "actions.leaves_what_accounts_keep",
        fix: "code",
        text: '"Move your bank cash to Zoom Money" moves everything out of Harbor Savings, which keeps $500 on purpose.',
      },
    ]);
    // No keep, or steps that leave it: nothing to say.
    expect(failing(at({}, null))).not.toContain("actions.leaves_what_accounts_keep");
    expect(
      failing(
        at(
          {
            steps: [
              {
                text: "Move what's above the $500 Harbor Savings keeps into it; Harbor Savings stays open",
                by: "agent",
              },
            ],
          },
          "500.00",
        ),
      ),
    ).not.toContain("actions.leaves_what_accounts_keep");
  });

  it("catch a finished action that still reads as waiting on a step", () => {
    const at = (over: Partial<Action>) =>
      inputs({
        actions: {
          queue: [],
          snoozed: 0,
          extras: [],
          in_progress: [],
          scheduled: [],
          finished: [
            action({
              id: "f",
              title: "Move the cash to Harbor Invest",
              state: "confirmed",
              ...over,
            }),
          ],
        },
      });
    const mine = (i: ScreenInputs) =>
      runChecks(i).problems.filter((p) => p.check === "actions.done_has_nothing_next");
    expect(
      mine(
        at({
          next_step: "Check the deposits landed, then invest",
          progress: {
            status: "paused",
            paused: {
              step: 2,
              until: "2026-12-11",
              next: "Check the deposits landed, then invest",
            },
          } as unknown as Action["progress"],
        }),
      ),
    ).toMatchObject([
      {
        key: "actions.done_has_nothing_next:f",
        fix: "code",
        text: '"Move the cash to Harbor Invest" is in Done but still reads as waiting on "Check the deposits landed, then invest".',
      },
    ]);
    expect(mine(at({}))).toEqual([]);
  });

  it("catch two new cards that each count the same spending", () => {
    const get = (id: string, held: string[], over: Partial<Action> = {}) =>
      action({
        id,
        title: `Get the ${id} card`,
        category: "card",
        finding_key: `card_wallet:${id}`,
        finding: {
          detector: "card_wallet",
          state: "open",
          inputs: { held_cards: held.map((card_id) => ({ card_id })) },
        } as unknown as Action["finding"],
        ...over,
      });
    const mine = (lists: Partial<ActionQueue>) => {
      const i = inputs();
      return runChecks({ ...i, actions: { ...i.actions, ...lists } }).problems.filter(
        (p) => p.check === "actions.cards_count_once",
      );
    };
    const zoom = get("zoom", ["flat"], { state: "proposed" });
    expect(mine({ queue: [zoom], scheduled: [get("harbor", ["flat"])] })).toMatchObject([
      {
        key: "actions.cards_count_once:harbor:zoom",
        fix: "code",
        text: '"Get the zoom card" and "Get the harbor card" each count the same spending: once you have one, the other adds less than it says.',
      },
    ]);
    // Either may come first.
    expect(mine({ queue: [zoom], scheduled: [get("harbor", ["flat", "zoom"])] })).toEqual([]);
    // One got but not linked yet still counts; once linked it's a card they have.
    const got = (state: Action["state"]) => ({
      queue: [zoom],
      finished: [get("harbor", ["flat"], { state })],
    });
    expect(mine(got("done"))).toHaveLength(1);
    expect(mine(got("confirmed"))).toEqual([]);
  });

  it("catch a Done row whose title names another percent than its agent did", () => {
    const done = (progress: Partial<NonNullable<Action["progress"]>>, over: Partial<Action> = {}) =>
      inputs({
        actions: {
          queue: [],
          snoozed: 0,
          extras: [],
          in_progress: [],
          scheduled: [],
          finished: [
            action({
              title: "Set your 401(k) contributions to 21% for the rest of the year",
              state: "done",
              progress: {
                agent: "mcp:claude-code",
                status: "finished",
                done: [1],
                note: "Set pre-tax to 28% at the plan's site",
                done_as: null,
                ...progress,
              } as Action["progress"],
              ...over,
            }),
          ],
        },
      });
    expect(runChecks(done({})).problems).toMatchObject([
      {
        check: "actions.done_reads_as_done",
        fix: "agent",
        text: 'Done says "Set your 401(k) contributions to 21% for the rest of the year", but its agent\'s note says 28%.',
      },
    ]);
    // Only the percents the title doesn't name.
    expect(
      runChecks(done({ note: "Base 28% (not 21%), bonus 24%, Roth 0%" })).problems[0]?.text,
    ).toMatch(/note says 28%, 24%, 0%\.$/);
    // Restated: the Done row leads with what was done.
    const restated = "Set your 401(k) contributions to 28% for the rest of the year";
    expect(failing(done({ done_as: restated }, { headline: restated }))).toEqual([]);
    // The same rate, or a split that adds up to it, reads the same.
    expect(failing(done({ note: "Set 21 percent pre-tax" }))).toEqual([]);
    expect(failing(done({ note: "Set 20% pre-tax and 1% Roth" }))).toEqual([]);
    // A summary's own rates (today's percent) don't count as what was planned.
    const summary = "At 6% of pay you'd miss the match; 21% fills the limit";
    expect(
      failing(
        done(
          { note: "Raised pre-tax from 6% to 28%" },
          { finding: { summary, action: "Raise it" } as Action["finding"] },
        ),
      ),
    ).toEqual(["actions.done_reads_as_done"]);
    // A title with no percent: an APY or a fund's share in the note isn't another plan.
    expect(
      failing(done({ note: "Moved it; Marcus shows 4.35% APY" }, { title: "Move it to Marcus" })),
    ).toEqual([]);
    // Ticked on the page, or a note with no percent: nothing to compare.
    expect(failing(done({ agent: "admin" }))).toEqual([]);
    expect(failing(done({ note: "Done at the plan's site" }))).toEqual([]);
  });

  it("catch a connection that broke or stopped syncing, not a CSV import", () => {
    const i = inputs({
      banks: [
        {
          id: "a",
          name: "Chase",
          source: "plaid",
          status: "relink_required",
          last_synced_at: null,
        },
        {
          id: "b",
          name: "SoFi",
          source: "simplefin",
          status: "active",
          last_synced_at: "2026-11-28 09:00:00+00",
        },
        { id: "c", name: "Export", source: "csv", status: "active", last_synced_at: null },
      ],
    });
    expect(runChecks(i).problems.map((p) => p.text)).toEqual([
      "Chase needs to be reconnected, so its numbers on every page are old.",
      "SoFi last synced 6 days ago, so its numbers on every page are old.",
    ]);
  });

  it("catch a check-in that failed", () => {
    const i = inputs({ last_run: { at: "2026-12-04T14:00:00.000Z", ok: false, timed_out: true } });
    expect(runChecks(i).problems[0]?.text).toBe(
      "Your agent's check-in on 2026-12-04 ran out of time, so the pages may not reflect its work.",
    );
  });

  it("each have a rule and a page", () => {
    expect(new Set(CHECKS.map((c) => c.id)).size).toBe(CHECKS.length);
    for (const c of CHECKS) expect(c.rule.length, c.id).toBeGreaterThan(10);
  });
});

describe("the daily check-in", () => {
  it("looks over the pages, fixes what it can and reports the rest", () => {
    const prompt = agentPrompt([]);
    expect(prompt).toMatch(/review_screens.*report_problem.*close_problem/s);
    expect(prompt).toMatch(/fixed or reported on my pages/);
  });
});

describe("screen problems", () => {
  const url = inject("databaseUrl");
  const owner = connect(url);
  const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
  const pools: { end(): Promise<void> }[] = [];
  const clients: Client[] = [];
  let userId: string;
  let agentDb: ReturnType<typeof connectAgent>;
  let proposer: ReturnType<typeof connectProposer>;
  const sources = { loadCatalog: async () => ({ version: 1, products: [] }) as never };

  async function agent() {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createTidysumMcpServer(
      agentDb,
      { proposer, loadPolicy: async () => policy, today: () => TODAY },
      { ...sources, today: () => TODAY },
    ).connect(serverSide);
    const client = new Client({ name: "claude-code", version: "0" });
    await client.connect(clientSide);
    clients.push(client);
    return async (tool: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name: tool, arguments: args });
      const [first] = res.content as { type: string; text: string }[];
      if (res.isError) throw new Error(first?.text);
      return JSON.parse(first?.text ?? "null");
    };
  }

  beforeAll(async () => {
    const [u] = await owner.db
      .insert(appUser)
      .values({ displayName: "Screens test" })
      .returning({ id: appUser.id });
    if (!u) throw new Error("no user");
    userId = u.id;
    await activatePolicy(owner.db, userId, policy);
    agentDb = connectAgent(url, userId);
    proposer = connectProposer(url, userId);
    pools.push(agentDb, proposer);
    await owner.db.insert(item).values({
      userId,
      source: "plaid",
      plaidItemId: `screens-${userId}`,
      institutionName: "Chase",
      status: "relink_required",
    });
  });

  afterAll(async () => {
    for (const c of clients) await c.close();
    for (const p of pools) await p.end();
    await owner.close();
  });

  it("records what a page gets wrong when it starts, and again only when it changes", async () => {
    const run = () => recordScreenChecks(owner.db, agentDb, userId, sources, TODAY, NOW);
    expect(await run()).toEqual({ failing: 1, found: 1, cleared: 0 });
    expect(await run()).toEqual({ failing: 1, found: 0, cleared: 0 });
    expect((await failingChecks(agentDb)).map((p) => p.key)[0]).toMatch(/^accounts\.fresh:/);

    const log = await agentLog(agentDb);
    const checked = log.events.filter((e) => e.event === "screens.checked");
    expect(checked).toHaveLength(1);
    expect(checked[0]?.data).toMatchObject({
      found: [{ text: "Chase needs to be reconnected, so its numbers on every page are old." }],
    });

    await owner.db.update(item).set({ status: "active", lastSyncedAt: NOW });
    expect(await run()).toEqual({ failing: 0, found: 0, cleared: 1 });
    expect(await failingChecks(agentDb)).toEqual([]);
  });

  it("lets the agent look over the pages, report what it can't fix, and close it", async () => {
    // review_screens judges sync age by the real clock, not the test's fixed day.
    await owner.db.update(item).set({ lastSyncedAt: new Date() });
    const call = await agent();
    const screens = await call("review_screens");
    expect(screens.checks.failing).toEqual([]);
    expect(Object.keys(screens.pages)).toEqual([
      "actions",
      "cash",
      "investments",
      "spending",
      "accounts",
      "agent",
    ]);
    expect(screens.pages.accounts.connections).toMatchObject([{ name: "Chase", status: "active" }]);

    const report = {
      page: "spending",
      text: "Rent shows under Autopays, but you pay it by hand from SoFi.",
      expected: "Under Paid by hand",
    };
    const problem = await call("report_problem", report);
    expect(problem).toMatchObject({
      ...report,
      kind: "code",
      open: true,
      reported_by: "mcp:claude-code",
    });
    const data = await call("report_problem", {
      page: "accounts",
      kind: "data",
      text: "SoFi shares balances but no transactions, so its autopays can't be seen.",
    });
    expect(data.kind).toBe("data");
    // The same report twice is one problem.
    expect((await call("report_problem", report)).id).toBe(problem.id);
    await expect(
      call("report_problem", { page: "cash", text: "Account 12345678 is wrong" }),
    ).rejects.toThrow(/account numbers/);

    expect((await call("review_screens")).reported_problems).toMatchObject([
      { id: data.id, kind: "data" },
      { id: problem.id, kind: "code" },
    ]);
    await call("close_problem", { id: data.id, note: "Recorded where each autopay comes from." });
    const closed = await call("close_problem", { id: problem.id, note: "Recorded it as by hand." });
    expect(closed).toMatchObject({ open: false, closed: { note: "Recorded it as by hand." } });
    await expect(call("close_problem", { id: problem.id, note: "again" })).rejects.toThrow(
      /already closed/,
    );
    expect((await call("review_screens")).reported_problems).toEqual([]);

    const log = await agentLog(agentDb);
    expect(
      log.events.find((e) => e.event === "screens.problem" && e.title === report.text),
    ).toMatchObject({
      title: report.text,
    });
    expect(
      log.events.find((e) => e.event === "screens.problem_closed" && e.title === report.text),
    ).toMatchObject({
      title: report.text,
      note: "Recorded it as by hand.",
    });
  });

  it("lets whoever fixed it close a problem from the command line", async () => {
    const call = await agent();
    const problem = await call("report_problem", {
      page: "actions",
      text: "An action asks you to check your email yourself.",
    });
    expect(await closeProblem(owner.db, userId, problem.id, "The step is the agent's now.")).toBe(
      true,
    );
    expect(await closeProblem(owner.db, userId, 1, "not a problem id")).toBe(false);
    const [mine] = await listProblems(agentDb);
    expect(mine).toMatchObject({ id: problem.id, open: false, closed: { by: "admin" } });
  });

  it("tells open pages when something changed, but not for an agent's reads", async () => {
    const app = createApp({
      db: owner.db,
      userId,
      agentDb,
    } as unknown as Parameters<typeof createApp>[0]);
    const version = async () =>
      (
        (await (await app.request("/api/changes", { headers: { host: "127.0.0.1" } })).json()) as {
          version: string;
        }
      ).version;
    const before = await version();
    await owner.db
      .insert(auditEvent)
      .values({ userId, actor: "mcp:claude-code", event: "agent.looked", data: {} });
    expect(await version()).toBe(before);
    await owner.db
      .insert(auditEvent)
      .values({ userId, actor: "mcp:claude-code", event: "agent.worked", data: { note: "x" } });
    expect(await version()).not.toBe(before);
  });
});

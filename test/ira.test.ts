import Big from "big.js";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, inject, it } from "vitest";
import {
  carriedBy,
  draftActions,
  landingWatch,
  rothIraSteps,
  settleFinished,
  stepsFor,
} from "../src/actions/actions.js";
import { connect } from "../src/db/client.js";
import { appUser, auditEvent, misallocation, policyVersion, proposal } from "../src/db/schema.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import { withoutBackdoorCash } from "../src/misallocation/detect.js";
import { parsePolicy } from "../src/policy/policy.js";
import type { SnapshotAccount } from "../src/policy/snapshot.js";
import { activatePolicy } from "../src/policy/store.js";
import {
  asWritten,
  magiFromPlans,
  openTaxYears,
  parseIraYear,
  type RothIraInputs,
  readIraYears,
  rothIraFindings,
  setIraYear,
} from "../src/retirement/ira.js";
import { electiveDeferralLimit, iraLimit, limitsBehind } from "../src/retirement/limits.js";
import { parseWorkplaceFacts, type StoredPlan } from "../src/retirement/workplace.js";

const acct = (id: string, over: Partial<SnapshotAccount>): SnapshotAccount => ({
  id,
  name: id,
  official_name: null,
  institution_name: null,
  type: "investment",
  subtype: null,
  currency: "USD",
  current: "0",
  available: null,
  balance_as_of: null,
  ...over,
});

const ROTH = "11111111-1111-4111-8111-111111111111";
const TRAD = "22222222-2222-4222-8222-222222222222";
const PCRA = "33333333-3333-4333-8333-333333333333";
const CHECKING = "44444444-4444-4444-8444-444444444444";
const PLAN_ACCT = "55555555-5555-4555-8555-555555555555";

const accounts: SnapshotAccount[] = [
  acct(ROTH, {
    name: "Acme Roth IRA",
    institution_name: "Acme Invest",
    subtype: "roth",
    current: "4000",
  }),
  acct(TRAD, {
    name: "Acme traditional IRA",
    institution_name: "Acme Invest",
    subtype: "ira",
    current: "0",
  }),
  // A 401(k)'s brokerage window that Plaid calls an IRA: not one.
  acct(PCRA, {
    name: "PCRA Trust",
    institution_name: "Charles Schwab",
    subtype: "ira",
    current: "50000",
  }),
  acct(CHECKING, {
    name: "TOTAL CHECKING",
    institution_name: "Chase",
    type: "depository",
    subtype: "checking",
    current: "9000",
  }),
];

const plan = (salary: string, bonus?: string): StoredPlan => ({
  account_id: PLAN_ACCT,
  facts: parseWorkplaceFacts({
    plan_name: "Acme 401(k)",
    as_of: "2026-11-12",
    pay: { salary, paychecks_per_year: 24, ...(bonus ? { bonus } : {}) },
    contributions: { year: 2026, ytd_employee: "16000", base: { pretax: "12" } },
    match: { up_to_percent: "6" },
    marginal_tax_rate: "0.24",
  }),
});

const detect = (over: Partial<Parameters<typeof rothIraFindings>[0]> = {}) =>
  rothIraFindings({
    today: "2026-11-14",
    accounts,
    holdings: [],
    plans: [plan("180000", "24000")],
    years: new Map(),
    ...over,
  });

describe("Roth IRA room", () => {
  it("opens last year's room until April 15", () => {
    expect(openTaxYears("2027-03-01")).toEqual([2026, 2027]);
    expect(openTaxYears("2027-04-15")).toEqual([2026, 2027]);
    expect(openTaxYears("2027-04-16")).toEqual([2027]);
  });

  it("goes by the IRS's published limits, and says which it lacks", () => {
    // IRS Notice 2026-66.
    expect(iraLimit(2027)).toMatchObject({
      amount: "7500",
      official: true,
      roth_phase_out: {
        single: { from: "158000", to: "173000" },
        head_of_household: { from: "158000", to: "173000" },
        married_joint: { from: "250000", to: "260000" },
        married_separate: { from: "0", to: "10000" },
      },
    });
    expect(electiveDeferralLimit(2027)).toMatchObject({ amount: "25500", official: true });
    expect(limitsBehind("2026-12-01")).toEqual([]);
    expect(limitsBehind("2027-01-01")).toEqual([]);
    // Next year's count once the IRS has surely published them.
    expect(limitsBehind("2098-11-30")).toEqual([2098]);
    expect(limitsBehind("2098-12-01")).toEqual([2098, 2099]);
    // An income between the 2026 and 2027 ranges goes in directly for 2027 only.
    const years = new Map(
      [2026, 2027].map((tax_year) => [
        tax_year,
        parseIraYear({ tax_year, as_of: "2027-01-03", magi: "155000", filing_status: "single" }),
      ]),
    );
    const items = detect({ today: "2027-01-05", years }).items;
    expect(items.map((m) => [m.key, (m.inputs as { route: string }).route])).toEqual([
      ["roth_ira:2026", "backdoor"],
      ["roth_ira:2027", "direct"],
    ]);
    expect(items[1]?.summary).not.toMatch(/estimate/);
  });

  it("records a contribution where the action's own steps put it", () => {
    const route = (now: "direct" | "backdoor", ...steps: string[]) =>
      asWritten(
        { route: now },
        steps.map((text) => ({ text })),
      ).route;
    const own = (r: "direct" | "backdoor") =>
      rothIraSteps({
        ...(detect().items[0]?.inputs as Partial<RothIraInputs>),
        route: r,
      }).map((x) => x.text);
    expect(route("direct", ...own("backdoor"))).toBe("backdoor");
    expect(route("backdoor", ...own("direct"))).toBe("direct");
    // As an agent might write them.
    const one = "Contribute $7,500 to the traditional IRA and convert it to Roth";
    expect(route("direct", one, "Report it on Form 8606")).toBe("backdoor");
    expect(route("direct", "Contribute $7,500", "Do the Roth conversion")).toBe("backdoor");
    expect(route("backdoor", "Contribute $7,500 to the IRA")).toBe("backdoor");
    expect(route("direct", "Contribute $7,500 to the IRA")).toBe("direct");
  });

  it("finishes a backdoor already begun when the income turns out to be under the limit", () => {
    const year = (traditional_contributed: string) =>
      new Map([
        [
          2027,
          parseIraYear({
            tax_year: 2027,
            as_of: "2027-01-03",
            magi: "155000",
            filing_status: "single",
            traditional_contributed,
          }),
        ],
      ]);
    const at = (put: string) =>
      detect({
        today: "2027-06-05",
        years: year(put),
        accounts: accounts.map((a) => (a.id === TRAD ? { ...a, current: put } : a)),
      }).items[0];
    expect(at("7500")?.inputs).toMatchObject({ kind: "convert", route: "backdoor" });
    const partly = at("3000");
    expect(partly?.inputs).toMatchObject({ kind: "contribute", route: "backdoor", amount: "4500" });
    expect(partly?.summary).toMatch(/already in your traditional IRA/);
    expect(partly?.summary).not.toMatch(/over the direct Roth limit/);
  });

  it("estimates income from the workplace plan, less its pre-tax contributions", () => {
    // 180,000 + 24,000 less 12% of both (24,480), under the 2026 limit of 24,500.
    expect(magiFromPlans([plan("180000", "24000")], 2026)?.toFixed()).toBe("179520");
    expect(magiFromPlans([], 2026)).toBeNull();
  });

  it("prices an unused year as a backdoor Roth above the income limit", () => {
    const found = detect();
    expect(found.warnings).toEqual([]);
    expect(found.items).toHaveLength(1);
    const [m] = found.items;
    // 7,500 x 7% growth x 15% capital gains tax.
    expect(m).toMatchObject({
      key: "roth_ira:2026",
      category: "securities",
      detector: "roth_ira",
      annual_cost: "78.75",
      account_ids: [ROTH, TRAD],
      action: "Do a $7,500 backdoor Roth IRA for 2026",
      inputs: {
        kind: "contribute",
        route: "backdoor",
        amount: "7500",
        deadline: "2027-04-15",
        year_end: "2026-12-31",
        magi: "179520",
        magi_basis: "workplace_plan",
        filing_status: "single",
        filing_status_assumed: true,
        recorded: false,
        pretax_ira_balance: "0.00",
        rollover_into: null,
        roth_account: { id: ROTH, name: "Acme Roth IRA" },
        traditional_account: { id: TRAD, name: "Acme traditional IRA" },
        from_account: { id: CHECKING, name: "TOTAL CHECKING" },
      },
    });
    expect(m?.summary).toMatch(/^Your 2026 Roth IRA room of \$7,500 is unused/);
    expect(stepsFor({ ...(m as object), accountIds: m?.account_ids } as never, () => null)).toEqual(
      [
        {
          text: "Check what's already been put in for 2026, and lower the amount to match",
          by: "agent",
          needs_you: "Sign-in",
        },
        {
          text: "Contribute $7,500 to Acme traditional IRA for 2026 from TOTAL CHECKING, never taking your bank cash below your buffer",
          by: "agent",
          needs_you: "Two-factor code",
        },
        {
          text: "Once it settles, convert all of it to Acme Roth IRA",
          by: "agent",
          needs_you: "Two-factor code",
        },
        {
          text: "Check that no traditional, SEP or SIMPLE IRA will hold pre-tax money on December 31, 2026",
          by: "agent",
        },
        {
          text: "Report it on Form 8606 with your taxes (tax software asks about a backdoor Roth)",
          by: "you",
        },
      ],
    );
  });

  it("funds it from the bank the owner keeps cash in, only out of cash above the buffer", () => {
    const savings = acct("77777777-7777-4777-8777-777777777777", {
      name: "SoFi Savings",
      institution_name: "SoFi",
      type: "depository",
      subtype: "savings",
      current: "11000",
    });
    const steps = (above: string) => {
      const [m] = detect({ cash: { from: savings, above_buffer: new Big(above) } }).items;
      expect(m?.inputs).toMatchObject({ from_account: { name: "SoFi Savings" } });
      return rothIraSteps(m?.inputs as Partial<RothIraInputs>).find((s) =>
        s.text.startsWith("Contribute"),
      )?.text;
    };
    expect(steps("2300")).toBe(
      "Contribute $7,500 to Acme traditional IRA for 2026 from SoFi Savings: about $2,300 now from the cash above your buffer, the rest from paychecks as they come in, by April 15, 2027",
    );
    expect(steps("9000")).toBe(
      "Contribute $7,500 to Acme traditional IRA for 2026 from SoFi Savings, out of the cash above your buffer",
    );
    expect(steps("0")).toBe(
      "Contribute $7,500 to Acme traditional IRA for 2026 from SoFi Savings, from paychecks as they come in, by April 15, 2027: no cash is above your buffer now",
    );
    // Last year's room takes the cash first; this year's gets what's left.
    const both = detect({
      today: "2027-02-01",
      cash: { from: savings, above_buffer: new Big("9000") },
    }).items.map((m) => (m.inputs as Partial<RothIraInputs>).available_now);
    expect(both).toEqual(["7500.00", "1500.00"]);
  });

  it("adds the net investment income tax above its threshold", () => {
    const [m] = detect({ plans: [plan("300000")] }).items;
    expect(m?.annual_cost).toBe("98.70");
  });

  it("goes straight into the Roth IRA below the income limit", () => {
    const [m] = detect({ plans: [plan("90000")] }).items;
    expect(m?.inputs).toMatchObject({ route: "direct", traditional_account: null });
    expect(m?.action).toBe("Put $7,500 in your Roth IRA for 2026");
    expect(m?.account_ids).toEqual([ROTH]);
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>).map((s) => s.text)).toEqual([
      "Check what's already been put in for 2026, and lower the amount to match",
      "Contribute $7,500 to Acme Roth IRA for 2026 from TOTAL CHECKING, never taking your bank cash below your buffer",
    ]);
  });

  it("uses the backdoor when income is unknown, and opens the accounts it needs", () => {
    const [m] = detect({ plans: [], accounts: [] }).items;
    expect(m?.inputs).toMatchObject({ route: "backdoor", magi: null, roth_account: null });
    expect(m?.summary).toMatch(/A backdoor Roth gets it in at any income\.$/);
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>).map((s) => s.text)).toEqual([
      "Open a Roth IRA",
      "Open a traditional IRA",
      "Contribute $7,500 to the traditional IRA for 2026, never taking your bank cash below your buffer",
      "Once it settles, convert all of it to the Roth IRA",
      "Check that no traditional, SEP or SIMPLE IRA will hold pre-tax money on December 31, 2026",
      "Report it on Form 8606 with your taxes (tax software asks about a backdoor Roth)",
    ]);
  });

  it("rolls pre-tax IRA money into the 401(k) first, or warns when there is none", () => {
    const rollover = acct("66666666-6666-4666-8666-666666666666", {
      name: "Rollover IRA",
      subtype: "ira",
      current: "20000",
    });
    const [m] = detect({ accounts: [...accounts, rollover] }).items;
    expect(m?.inputs).toMatchObject({
      pretax_ira_balance: "20000.00",
      rollover_into: "Acme 401(k)",
    });
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>)[0]?.text).toBe(
      "Move the pre-tax money in Rollover IRA (about $20,000) into Acme 401(k) first, so the conversion isn't taxed",
    );
    const none = detect({ accounts: [...accounts, rollover], plans: [] });
    expect(none.items).toEqual([]);
    expect(none.warnings[0]).toMatch(/would be partly taxed/);
  });

  it("is quiet once the year is recorded, and asks to convert what's left", () => {
    const done = new Map([
      [
        2026,
        parseIraYear({
          tax_year: 2026,
          as_of: "2026-11-20",
          traditional_contributed: "7500",
          converted: "7500",
        }),
      ],
    ]);
    expect(detect({ years: done })).toEqual({
      items: [],
      warnings: [],
      recorded: { 2026: "15000" },
      backdoor_account_id: TRAD,
    });

    const half = new Map([
      [
        2026,
        parseIraYear({ tax_year: 2026, as_of: "2026-11-20", traditional_contributed: "7500" }),
      ],
    ]);
    const traditional = accounts.map((a) => (a.id === TRAD ? { ...a, current: "7500" } : a));
    const [m] = detect({ years: half, accounts: traditional }).items;
    expect(m).toMatchObject({
      key: "roth_ira:2026",
      action: "Convert the $7,500 in your traditional IRA to Roth",
      inputs: { kind: "convert", amount: "7500", pretax_ira_balance: "0.00" },
    });
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>)[0]?.text).toBe(
      "Convert all $7,500 in Acme traditional IRA to Acme Roth IRA",
    );
  });

  it("converts the match and earnings with the contribution, but not other pre-tax money", () => {
    // A $7,500 contribution comes to $7,725 with a 3% match.
    const half = new Map([
      [
        2026,
        parseIraYear({ tax_year: 2026, as_of: "2026-12-04", traditional_contributed: "7500" }),
      ],
    ]);
    const holding = (current: string) =>
      accounts.map((a) => (a.id === TRAD ? { ...a, current } : a));
    const [m] = detect({ years: half, accounts: holding("7725") }).items;
    expect(m).toMatchObject({
      action: "Convert the $7,725 in your traditional IRA to Roth",
      inputs: { kind: "convert", amount: "7725", pretax_ira_balance: "0.00", rollover_into: null },
    });
    expect(m?.summary).toMatch(/^\$7,725 \(the \$7,500 you put in, plus its match and earnings\)/);
    // Empty again, converted before the record caught up: nothing left to convert.
    expect(detect({ years: half, accounts: holding("0") }).items).toEqual([]);
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>).map((x) => x.text)).toEqual([
      "Convert all $7,725 in Acme traditional IRA to Acme Roth IRA",
      "Check that no traditional, SEP or SIMPLE IRA will hold pre-tax money on December 31, 2026",
      "Report it on Form 8606 with your taxes; the $225 converted beyond what you put in counts as taxable income (tax software asks about a backdoor Roth)",
    ]);

    // Far more than the contribution: older pre-tax money, which goes to the 401(k) first.
    const [big] = detect({ years: half, accounts: holding("20000") }).items;
    expect(big?.inputs).toMatchObject({
      kind: "convert",
      amount: "7500",
      pretax_ira_balance: "12500.00",
      rollover_into: "Acme 401(k)",
    });
  });

  it("counts two open years' contributions in one traditional IRA as on their way", () => {
    const years = new Map([
      [
        2026,
        parseIraYear({ tax_year: 2026, as_of: "2027-01-03", traditional_contributed: "7500" }),
      ],
      [
        2027,
        parseIraYear({ tax_year: 2027, as_of: "2027-01-03", traditional_contributed: "7500" }),
      ],
    ]);
    const both = accounts.map((a) => (a.id === TRAD ? { ...a, current: "15000" } : a));
    const found = detect({ today: "2027-01-05", years, accounts: both }).items;
    // Neither year's money is pre-tax, so nothing is to go into the 401(k) first.
    expect(
      found.map((m) => [m.key, m.inputs.kind, m.inputs.amount, m.inputs.rollover_into]),
    ).toEqual([
      ["roth_ira:2026", "convert", "7500", null],
      ["roth_ira:2027", "convert", "7500", null],
    ]);
  });

  it("waits for the match before a paused conversion goes on", () => {
    const half = new Map([
      [
        2026,
        parseIraYear({
          tax_year: 2026,
          as_of: "2026-12-04",
          traditional_contributed: "7500",
          memberships: ["Robinhood Gold"],
        }),
      ],
    ]);
    const robinhood = accounts.map((a) =>
      a.id === ROTH || a.id === TRAD
        ? { ...a, institution_name: "Robinhood", ...(a.id === TRAD && { current: "7500" }) }
        : a,
    );
    const [m] = detect({ years: half, accounts: robinhood }).items;
    expect(m?.inputs).toMatchObject({ kind: "convert", put_in: "7500", match_expected: "225.00" });
    const steps = [
      { text: "Contribute $7,500 to Traditional IRA for 2026", by: "agent" as const },
      { text: "Once the match arrives, convert everything", by: "agent" as const },
    ];
    const paused = {
      status: "paused" as const,
      done: [1],
      paused: { step: 2, until: "2026-12-11", next: "Convert", at: "2026-12-04T21:50:00Z" },
    };
    const row = {
      state: "approved",
      finding_key: "roth_ira:2026",
      steps,
      finding: { inputs: m?.inputs ?? {} },
    } as unknown as Parameters<typeof landingWatch>[0];
    expect(landingWatch(row, paused)).toEqual({
      account_id: TRAD,
      at_least: new Big("7725"),
      since: "2026-12-04T21:50:00Z",
    });
    // Not paused, or paused before the contribution was done: nothing to watch.
    expect(landingWatch(row, { ...paused, status: "working" })).toBeNull();
    expect(landingWatch(row, { ...paused, done: [] })).toBeNull();
  });

  it("keeps the uninvested-cash finding off the traditional IRA it converts", () => {
    const half = new Map([
      [
        2026,
        parseIraYear({ tax_year: 2026, as_of: "2026-11-20", traditional_contributed: "7500" }),
      ],
    ]);
    const traditional = accounts.map((a) => (a.id === TRAD ? { ...a, current: "7500" } : a));
    const ira = detect({ years: half, accounts: traditional }).items;
    const cash = (id: string) => ({
      key: `brokerage_cash:${id}`,
      category: "securities" as const,
      detector: "brokerage_cash" as const,
      summary: "Uninvested cash earns nothing.",
      annual_cost: "10.00",
      currency: "USD",
      account_ids: [id],
      product_id: null,
      action: "Put the uninvested cash to work",
      inputs: {},
    });
    const kept = withoutBackdoorCash([cash(TRAD), cash(ROTH)], ira);
    expect(kept.map((m) => m.key)).toEqual([`brokerage_cash:${ROTH}`]);
    // Without a backdoor Roth, cash in a traditional IRA is priced like any other.
    expect(withoutBackdoorCash([cash(TRAD)], [])).toHaveLength(1);
    // Converted today, a sync can still show the cash: the account stays the backdoor's.
    const done = new Map([
      [
        2026,
        parseIraYear({
          tax_year: 2026,
          as_of: "2026-12-10",
          traditional_contributed: "7500",
          converted: "7500",
        }),
      ],
    ]);
    const after = detect({ years: done, accounts: traditional });
    expect(after.items).toEqual([]);
    expect(after.backdoor_account_id).toBe(TRAD);
    expect(withoutBackdoorCash([cash(TRAD)], after.items, after.backdoor_account_id)).toEqual([]);
    // An old rollover there too: its idle cash is idle.
    const rollover = accounts.map((a) => (a.id === TRAD ? { ...a, current: "50000" } : a));
    expect(
      detect({ years: done, accounts: rollover, plans: [plan("60000")] }).backdoor_account_id,
    ).toBeNull();
    // Someone who never put backdoor money in it: their traditional IRA's cash is idle.
    expect(
      detect({ years: new Map(), accounts: traditional, plans: [plan("60000")] })
        .backdoor_account_id,
    ).toBeNull();
  });

  it("is carried out by the owner's agent", () => {
    expect(
      carriedBy({
        category: "securities",
        actions: [],
        steps: [{ text: "Contribute", by: "agent" }],
        finding: { detector: "roth_ira" },
      }),
    ).toBe("agent");
  });
});

describe("a brokerage's IRA match", () => {
  const at = (institution: string) =>
    accounts.map((a) =>
      a.id === ROTH || a.id === TRAD ? { ...a, institution_name: institution } : a,
    );

  it("takes the paid membership when its match beats its cost, and converts the match too", () => {
    const [m] = detect({ accounts: at("Robinhood") }).items;
    // 3% of 7,500 = 225, less 24% tax on converting it (54) and a year of Gold (50): 121.
    expect(m?.inputs).toMatchObject({
      conversion_tax_rate: "0.24",
      conversion_tax_rate_assumed: false,
      match: {
        offer: "robinhood",
        membership: "Robinhood Gold",
        rate: "0.03",
        amount: "225.00",
        conversion_tax: "54.00",
        membership_fee: "50.00",
        net: "121.00",
        hold_years: 5,
      },
    });
    // The growth's tax (78.75) plus the match.
    expect(m?.annual_cost).toBe("199.75");
    expect(m?.summary).toMatch(
      /Robinhood adds a 3% match with Robinhood Gold if the money stays there 5 years\.$/,
    );
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>).map((s) => s.text)).toEqual([
      "Turn on Robinhood Gold ($50 a year) if it isn't on, and keep it at least 12 months, so the contribution earns the 3% match",
      "Check what's already been put in for 2026, and lower the amount to match",
      "Contribute $7,500 to Acme traditional IRA for 2026 from TOTAL CHECKING, never taking your bank cash below your buffer",
      "Once Robinhood's 3% match (about $225) arrives, usually within 7 days, convert everything in Acme traditional IRA to Acme Roth IRA",
      "Check that no traditional, SEP or SIMPLE IRA will hold pre-tax money on December 31, 2026",
      "Report it on Form 8606 with your taxes; the converted match counts as taxable income (tax software asks about a backdoor Roth)",
    ]);
  });

  it("doesn't count a membership the owner already pays for", () => {
    const held = new Map([
      [
        2026,
        parseIraYear({ tax_year: 2026, as_of: "2026-11-19", memberships: ["Robinhood Gold"] }),
      ],
    ]);
    const [m] = detect({ accounts: at("Robinhood"), years: held }).items;
    // 225 less 54 tax, nothing for Gold: 171, plus the growth's tax (78.75).
    expect(m?.inputs).toMatchObject({
      recorded: true,
      match: {
        membership: "Robinhood Gold",
        membership_fee: "0.00",
        membership_held: true,
        net: "171.00",
      },
    });
    expect(m?.annual_cost).toBe("249.75");
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>)[0]?.text).toMatch(
      /^Contribute \$7,500/,
    );
  });

  it("keeps the free match when the membership wouldn't pay for itself", () => {
    // 3% of 1,500 = 45, less 10.80 tax and 50 for Gold, loses to 1% = 15 less 3.60 tax.
    const half = new Map([
      [
        2026,
        parseIraYear({
          tax_year: 2026,
          as_of: "2026-11-01",
          traditional_contributed: "6000",
          converted: "6000",
        }),
      ],
    ]);
    const [m] = detect({ accounts: at("Robinhood"), years: half }).items;
    expect(m?.inputs).toMatchObject({
      amount: "1500",
      match: { membership: null, rate: "0.01", amount: "15.00", net: "11.40" },
    });
    expect(rothIraSteps(m?.inputs as Partial<RothIraInputs>)[0]?.text).toMatch(
      /^Contribute \$1,500/,
    );
  });

  it("isn't taxed on a straight Roth contribution", () => {
    const [m] = detect({ accounts: at("Robinhood"), plans: [plan("90000")] }).items;
    expect(m?.inputs).toMatchObject({
      route: "direct",
      conversion_tax_rate: "0",
      match: { membership: "Robinhood Gold", conversion_tax: "0.00", net: "175.00" },
    });
  });

  it("finds no match at a brokerage without one", () => {
    expect(detect().items[0]?.inputs).toMatchObject({ match: null });
  });
});

describe("recording IRA years", () => {
  const owner = connect(inject("databaseUrl"));
  afterAll(async () => owner.close());

  it.each([
    ["", {}],
    // The year's income limits came out after the agent started, and the owner is under them: the
    // money still went where the steps said.
    [", even if its finding has turned direct since", { route: "direct" }],
  ])(
    "records a finished IRA action for its tax year, readable only by its own user%s",
    async (_, changed) => {
      // A user of its own: audit events can't be deleted, and other files count the owner's.
      const [user] = await owner.db
        .insert(appUser)
        .values({ displayName: "IRA test" })
        .returning({ id: appUser.id });
      if (!user) throw new Error("no user");
      const userId = user.id;
      const agentDb = connectAgent(inject("databaseUrl"), userId);
      try {
        await activatePolicy(
          owner.db,
          userId,
          parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } }),
        );
        const [policy] = await owner.db
          .select({ id: policyVersion.id })
          .from(policyVersion)
          .where(eq(policyVersion.userId, userId));
        const [m] = detect().items;
        if (!m || !policy) throw new Error("setup");
        await owner.db.insert(misallocation).values({
          userId,
          key: m.key,
          detector: m.detector,
          category: m.category,
          summary: m.summary,
          action: m.action,
          annualCost: m.annual_cost,
          accountIds: [],
          inputs: { ...m.inputs, ...changed },
          firstSeenAt: new Date(),
          lastSeenAt: new Date(),
        });
        const id = crypto.randomUUID();
        await owner.db.insert(proposal).values({
          id,
          userId,
          policyVersionId: policy.id,
          source: "tidysum",
          title: m.action,
          rationale: m.summary,
          state: "approved",
          category: "securities",
          findingKey: m.key,
          validation: { violations: [], warnings: [], numbers: {} },
          steps: rothIraSteps(m.inputs as Partial<RothIraInputs>),
        });
        await owner.db.insert(auditEvent).values([
          { userId, actor: "mcp:claude-code", event: "action.started", proposalId: id, data: {} },
          {
            userId,
            actor: "mcp:claude-code",
            event: "action.finished",
            proposalId: id,
            data: { note: "Contributed and converted" },
          },
        ]);

        await draftActions(owner.db, userId, new Date("2026-11-20T12:00:00Z"));
        const years = await readIraYears(agentDb);
        expect(years.get(2026)).toEqual({
          tax_year: 2026,
          as_of: "2026-11-20",
          roth_contributed: "0",
          traditional_contributed: "7500",
          converted: "7500",
        });
        expect(detect({ years }).items).toEqual([]);
        const events = await owner.db
          .select({ event: auditEvent.event, data: auditEvent.data })
          .from(auditEvent)
          .where(eq(auditEvent.proposalId, id))
          .orderBy(auditEvent.id);
        expect(events.map((e) => e.event)).toEqual([
          "action.started",
          "action.finished",
          "proposal.done",
          "ira.recorded",
        ]);

        // Contribution reported done, conversion paused (owner, 2026-12-10): the contribution is
        // recorded that day, so the traditional IRA holds money on its way, not pre-tax money, and
        // finishing records only the conversion.
        const m2 = detect({ today: "2027-01-05" }).items.find((x) => x.key === "roth_ira:2027");
        if (!m2) throw new Error("setup 2027");
        await owner.db.insert(misallocation).values({
          userId,
          key: m2.key,
          detector: m2.detector,
          category: m2.category,
          summary: m2.summary,
          action: m2.action,
          annualCost: m2.annual_cost,
          accountIds: [],
          inputs: { ...m2.inputs, ...changed },
        });
        const id2 = crypto.randomUUID();
        const steps2 = rothIraSteps(m2.inputs as Partial<RothIraInputs>);
        const contribute = steps2.findIndex((x) => x.text.startsWith("Contribute")) + 1;
        await owner.db.insert(proposal).values({
          id: id2,
          userId,
          policyVersionId: policy.id,
          source: "tidysum",
          title: m2.action,
          rationale: m2.summary,
          state: "approved",
          category: "securities",
          findingKey: m2.key,
          validation: { violations: [], warnings: [], numbers: {} },
          steps: steps2,
        });
        const report = (event: string, data: object) =>
          owner.db
            .insert(auditEvent)
            .values({ userId, actor: "mcp:claude-code", event, proposalId: id2, data });
        await report("action.started", {});
        await report("action.step_done", { step: contribute });
        await report("action.paused", {
          step: contribute + 1,
          until: "2027-01-20",
          next: "Convert",
        });
        await settleFinished(owner.db, userId, new Date("2027-01-06T12:00:00Z"));
        await settleFinished(owner.db, userId, new Date("2027-01-06T13:00:00Z"));
        const mid = (await readIraYears(agentDb)).get(2027);
        expect(mid).toMatchObject({ traditional_contributed: "7500", converted: "0" });
        const holding = accounts.map((a) => (a.id === TRAD ? { ...a, current: "7725" } : a));
        expect(
          detect({
            today: "2027-01-06",
            years: await readIraYears(agentDb),
            accounts: holding,
          }).items.find((x) => x.key === "roth_ira:2027"),
        ).toMatchObject({ inputs: { kind: "convert", amount: "7725", rollover_into: null } });

        await report("action.started", {});
        await report("action.finished", { note: "Converted" });
        await settleFinished(owner.db, userId, new Date("2027-01-08T12:00:00Z"));
        expect((await readIraYears(agentDb)).get(2027)).toMatchObject({
          traditional_contributed: "7500",
          converted: "7500",
        });

        // The owner can correct it by hand; agents can only read.
        await setIraYear(owner.db, userId, {
          tax_year: 2025,
          as_of: "2026-04-14",
          filing_status: "single",
          traditional_contributed: "7000",
          converted: "7000",
        });
        expect([...(await readIraYears(agentDb)).keys()]).toEqual([2025, 2026, 2027]);
        await expect(agentDb.query("delete from ira_year")).rejects.toThrow(
          /read-only|permission denied/,
        );
      } finally {
        await agentDb.end();
      }
    },
  );
});

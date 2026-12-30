import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { diffPreview } from "../src/plan/preview.js";
import type { WatchedProduct, Watching } from "../src/products/watching.js";
import { type BetterLists, betterAccounts, betterBenchmark } from "../src/screens/better.js";
import { BETTER_LISTS, CHECKS, type ScreenInputs } from "../src/screens/checks.js";

// The owner, 2026-12-30, on two accounts that paid less, folded under "Better options": "why in the
// world would those two be under 'better options' if they're not better??" and "make sure this never
// happens again!"

function account(id: string, base: string, best = base, fee = "0"): WatchedProduct {
  const gain = (rate: string) => (20 * Number(rate) - 12 * Number(fee) - 70).toFixed(2);
  return {
    product_id: id,
    provider: "Bank",
    name: id,
    kind: "savings",
    insurance: "FDIC",
    apy: best,
    base_apy: base,
    requires: best === base ? null : "A paycheck",
    monthly_fee: fee,
    annual_interest: "0",
    annual_gain: gain(best),
    annual_gain_without_conditions: gain(base),
    catches: [],
    notes: null,
    source_url: "https://example.com",
    rates_as_of: "2026-12-01",
    verified_on: "2026-12-01",
    stale: false,
  };
}

/** $2,000 in the bank at 3.50%: $70 a year. */
const watching = (products: WatchedProduct[], over: Partial<Watching> = {}): Watching => ({
  on_balance: "2000.00",
  from: [],
  current_interest: "70.00",
  current_apy: "3.50",
  held: [],
  products,
  catches: [],
  bonuses: [],
  assumptions: [],
  ...over,
});

const better = account("better", "4.20");
const lower = account("lower", "3.35");
const same = account("same", "3.52");
const withPaycheck = account("with-paycheck", "3.00", "4.00");
const feeEatsIt = account("fee", "4.20", "4.20", "5");

const check = CHECKS.find((c) => c.id === "lists.better_is_better");
const problems = (lists: Partial<BetterLists>, queue: object[] = []) =>
  check
    ?.run({
      today: "2026-12-30",
      better: { accounts: null, benchmark: null, cards: null, bonuses: null, ...lists },
      actions: { queue },
    } as unknown as ScreenInputs)
    .map((p) => p.key.replace("lists.better_is_better:", ""));

describe("lists that promise something better", () => {
  it("lists an account only when it pays at least a dollar a year more", () => {
    const all = [better, withPaycheck, same, lower, feeEatsIt];
    expect(betterAccounts(watching(all)).map((p) => p.product_id)).toEqual([
      "better",
      "with-paycheck",
    ]);
    expect(betterAccounts(watching(all, { on_balance: "0.00" }))).toEqual([]);
  });

  it("gives the going rate for cash only when it beats what the cash earns", () => {
    expect(betterBenchmark({ yield: "4.44" }, watching([]))).toEqual({ yield: "4.44" });
    expect(betterBenchmark({ yield: "3.50" }, watching([]))).toBeNull();
    expect(betterBenchmark({ yield: "4.44" }, watching([], { on_balance: "0.00" }))).toBeNull();
  });

  it("fails the screen check for anything listed that isn't better", () => {
    const card = (card_id: string, added_rewards: string, annual_fee: string, gain: string) =>
      ({ card_id, name: card_id, added_rewards, annual_fee, annual_gain: gain }) as never;
    const bonus = (offer_id: string, status: string, net: string) =>
      ({ offer_id, name: offer_id, status, net }) as never;
    const w = watching([]);
    expect(problems({ accounts: { watching: w, listed: [better, withPaycheck] } })).toEqual([]);
    expect(
      problems({ accounts: { watching: w, listed: [better, lower, same, feeEatsIt] } }),
    ).toEqual(["lower", "same", "fee"]);
    // Its own figure can't vouch for it.
    const wrong = { ...lower, annual_gain: "50.00", annual_gain_without_conditions: "50.00" };
    expect(problems({ accounts: { watching: w, listed: [wrong] } })).toEqual(["lower"]);
    expect(
      problems({ accounts: { watching: w, listed: [] }, benchmark: { yield: "3.10" } }),
    ).toEqual(["benchmark"]);
    expect(
      problems({
        cards: {
          recommendations: [card("good", "200", "95", "105"), card("bad", "90", "95", "90")],
        },
      }),
    ).toEqual(["bad"]);
    expect(
      problems({
        bonuses: {
          items: [
            bonus("next", "next", "300"),
            bonus("costly", "later", "-20"),
            bonus("under-way", "in_progress", "-20"),
            bonus("no", "not_for_you", "-20"),
          ],
        },
      }),
    ).toEqual(["costly"]);
    const waits = (id: string, finding_key: string, expected_annual_value: string | null) => ({
      id,
      title: id,
      finding_key,
      expected_annual_value,
    });
    expect(
      problems({}, [
        waits("gains", "deposit_rate:a", "12"),
        waits("nothing", "card_wallet:x", "0"),
        waits("not-for-money", "allocation_drift", "0"),
        waits("unpriced", "fund_fee:a", null),
        { ...waits("sent-back", "card_wallet:y", "0"), revised_at: "2026-12-30T15:00:00Z" },
      ]),
    ).toEqual(["nothing"]);
  });

  it("holds back a release that lists one, even when the version before did too", () => {
    const problem = (check: string) =>
      ({ key: check, check, page: "cash", text: "x", fix: "code" }) as const;
    const state = {
      findings: [],
      actions: [],
      problems: [problem(BETTER_LISTS), problem("cash.matches_mix")],
    };
    expect(diffPreview(state, state).blocking.map((p) => p.check)).toEqual([BETTER_LISTS]);
  });

  it("covers every heading and fold on the page that makes the promise", async () => {
    const page = await readFile(new URL("../src/server/web/app.js", import.meta.url), "utf8");
    // Which argument is the title, by the function that draws it.
    const titled = { sectionHead: 0, subHead: 0, fold: 1, spendFold: 1 };
    const titles = [
      ...Object.entries(titled).flatMap(([name, at]) =>
        [...page.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "g"))].map(
          (m) => argumentsAt(page, m.index + m[0].length)[at] ?? "",
        ),
      ),
      ...[...page.matchAll(/\bh\(\s*"h[1-4]",/g)].map((m) =>
        argumentsAt(page, m.index + 2)
          .slice(2)
          .join(" "),
      ),
    ];
    expect(titles.length).toBeGreaterThan(40);
    const promise =
      /\b(better|best|more|cheaper|higher|lower|less|save|earns?|gains?|worth|recommended|improve|upgrade)\b/i;
    // Only the words the owner reads: what's in quotes, not the code around it.
    const words = (code: string) =>
      [...code.matchAll(/"([^"]*)"|`([^`]*)`|\}([^{}`$]*)[`$]/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    const promises = titles
      .map((t) => words(t).join(" | ").replace(/\s+/g, " "))
      .filter((t) => promise.test(t));
    // A new one belongs in src/screens/better.ts and the check first, then here.
    expect(promises.sort()).toEqual([
      // "14 more" of a list of the same kind.
      "${rest.length} more",
      "Better accounts",
      "Better options",
      "Cards that would pay you more",
      "Let's see where your money could do more.",
    ]);
  });
});

/** The arguments of the call whose bracket opens just before `from`, as written. */
function argumentsAt(code: string, from: number): string[] {
  const out: string[] = [];
  // What's open: brackets, or the quote of a string or template.
  const open: string[] = [];
  let start = from;
  for (let i = from; i < code.length; i++) {
    const c = code[i] as string;
    const top = open.at(-1);
    if (top === '"' || top === "`") {
      if (c === "\\") i++;
      else if (c === top) open.pop();
      else if (top === "`" && c === "$" && code[i + 1] === "{") {
        open.push("{");
        i++;
      }
    } else if (c === "/" && code[i + 1] === "/") i = code.indexOf("\n", i);
    else if (c === '"' || c === "`" || "([{".includes(c)) open.push(c);
    else if (")]}".includes(c)) {
      if (!open.length) {
        out.push(code.slice(start, i).trim());
        return out;
      }
      open.pop();
    } else if (c === "," && !open.length) {
      out.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  return out;
}

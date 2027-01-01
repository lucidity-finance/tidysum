import Big from "big.js";
import { type Action, type ActionQueue, TIDYSUM_SOURCE } from "../actions/actions.js";
import { PAGE_ACTOR } from "../actions/progress.js";
import type { Reminder } from "../actions/reminders.js";
import { hasFigures } from "../agentText.js";
import type { Arbitration } from "../plan/arbitrate.js";
import type { CashPlan } from "../plan/cashPlan.js";
import type { AllocationResult } from "../portfolio/allocation.js";
import type { CashElsewhere } from "../portfolio/freeToInvest.js";
import type { Comparison } from "../products/compare.js";
import { formatMoney } from "../region.js";
import { limitsBehind } from "../retirement/limits.js";
import { boughtInPerson, type Recurring, type SpendingReport } from "../spending/spending.js";
import { type BetterLists, bestGain } from "./better.js";

// Screen checks (decision 0026): rules every page must keep, run over the same data the pages are
// drawn from. Two pages showing the same dollars differently, a row that still says what was true
// before the agent changed something, an action that asks the owner to do what their agent can:
// each is a rule here, so a code change that breaks one fails the tests before it is published,
// and the hourly pass on real data records it on the Agent page and hands it to the owner's agent
// at its daily check-in. Pure functions: `readScreenInputs` (screens.ts) gathers the data.

export const PAGES = [
  "actions",
  "cash",
  "investments",
  "spending",
  "bonuses",
  "accounts",
  "agent",
] as const;
export type Page = (typeof PAGES)[number];

export interface ScreenInputs {
  today: string;
  now: Date;
  actions: ActionQueue;
  /** What the owner asked to be reminded of (decision 0046). */
  reminders?: Reminder[];
  /** Finished actions with no approval or done in their audit trail: never the owner's doing. */
  unapproved_finished: string[];
  /** Open actions whose finding was dismissed or withdrawn over a day ago. */
  orphaned: { id: string; finding_state: string; since: string }[];
  spending: SpendingReport;
  /** The Cash page's accounts, or null without a product catalog. */
  cash: Comparison | null;
  /** The cash the Cash page lists outside those accounts. */
  cash_elsewhere?: CashElsewhere | null;
  allocation: AllocationResult | null;
  /** Sales in waiting actions of something no longer held (src/actions/ownSuggestion.ts). */
  sold_sales?: { proposal_id: string; title: string; symbol: string; account: string }[];
  /** Each linked connection: what the pages' numbers are only as fresh as. */
  banks: {
    id: string;
    name: string;
    source: string;
    status: string;
    last_synced_at: string | null;
  }[];
  /**
   * The open actions weighed as one plan (decision 0030): waiting ones that reach for what an
   * approved one or a more valuable one already has, and approved ones that clash. Null when it
   * couldn't be worked out.
   */
  fit?: Arbitration | null;
  /**
   * Money already sent, by an approved action or the owner, that the bank doesn't show leaving yet
   * (src/policy/onItsWay.ts): gone from the account it left, on every page.
   */
  on_its_way?: { account_id: string; amount: string; to: string | null }[];
  /**
   * What the owner's agent wrote that a page shows as how things stand now: each account's job,
   * when the agent wrote it.
   */
  agent_text?: { key: string; page: Page; where: string; text: string }[];
  /** What the pages list as better than what the owner has (src/screens/better.ts). */
  better?: BetterLists | null;
  /** Whether a workplace plan or IRA contributions are recorded, which go by the IRS's limits. */
  irs_limits?: boolean;
  /** How the latest daily check-in the owner's agent ran ended, if it ran in the last few days. */
  last_run: { at: string; ok: boolean; timed_out: boolean } | null;
}

/** One thing a page gets wrong. `key` stays the same while it lasts, whatever its numbers do. */
export interface ScreenProblem {
  key: string;
  check: string;
  page: Page;
  /** To the owner, in the page's words. */
  text: string;
  /** Who can fix it: the owner's agent with its tools, or a change to Tidysum itself. */
  fix: "agent" | "code";
}

export interface ScreenCheck {
  id: string;
  page: Page;
  /** What it makes sure of, in a sentence. */
  rule: string;
  run(i: ScreenInputs): ScreenProblem[];
}

const big = (s: string | null | undefined) => new Big(s ?? 0);
const usd = (b: Big) =>
  `$${b
    .abs()
    .toFixed(0)
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
const PER_YEAR: Record<string, number> = { monthly: 12, quarterly: 4, yearly: 1 };
/** Linked connections that sync; a CSV import is as fresh as its file. */
const SYNCING = new Set(["plaid", "simplefin", "enable_banking"]);
/** A connection that hasn't synced in this long shows old numbers everywhere. */
const STALE_SYNC_HOURS = 72;
const DAY_MS = 86_400_000;

const repeating = (s: SpendingReport): Recurring[] => [...s.recurring, ...s.payments];
const open = (q: ActionQueue): Action[] => [
  ...q.queue,
  ...(q.extras ?? []),
  ...q.in_progress,
  ...q.scheduled,
];
const titleOf = (a: Action) => a.headline ?? a.title;

/**
 * Steps left to the owner that only look something up: an agent with a browser does those (the
 * owner, 2026-12-03, on an action asking him to check his email himself). Signing, codes and the
 * Submit button stay theirs; those are agent steps with needs_you.
 */
const LOOK_UP =
  /\b(check|look|see|find|search|confirm|verify|watch|make sure)\b[^.]*\b(e-?mail|inbox|mail|statement|website|site|app|portal|balance|paystub|pay stub|account page)\b/i;

/**
 * An amount written bare, "would earn 9.57 a year": to the cent, with no currency in front and no
 * "%" after. Text an owner reads says "$9.57" (src/region.ts formatPrice).
 */
const BARE_MONEY = /(?<![\d$£€.,]|[A-Z]{3} )\b\d{1,3}(?:,?\d{3})*\.\d{2}\b(?!\s*%|\d|\.\d)/;

/** The percents a text names: "contributions to 21%", "28 percent". */
function percentsIn(text: string | null | undefined): Big[] {
  return [...(text ?? "").matchAll(/(\d+(?:\.\d+)?)\s?(?:%|percent\b)/gi)].map(
    (m) => new Big(m[1] as string),
  );
}

/** Findings whose action is only worth a yes for the money it adds. */
const PAYS_MORE = new Set([
  "deposit_rate",
  "spare_cash",
  "brokerage_cash",
  "fund_fee",
  "card_wallet",
  "recurring_cheaper",
]);

/** The check that keeps lists of better things honest: a release never ships with it failing. */
export const BETTER_LISTS = "lists.better_is_better";

/** What open actions take from the bank now, by the finding they fix: it comes from above the buffer. */
const CASH_NOW: Record<string, string> = { spare_cash: "spare", roth_ira: "available_now" };

export const CHECKS: ScreenCheck[] = [
  {
    id: "spending.charge_matches_year",
    page: "spending",
    rule: "A repeating payment's charge and its yearly cost agree.",
    run: (i) =>
      repeating(i.spending)
        .filter((r) => r.accounts.length <= 1)
        .flatMap((r) => {
          const per = PER_YEAR[r.cadence] ?? 12;
          const year = big(r.per_charge).times(per);
          // Each charge is shown to the cent, so the year can be a cent a charge off.
          if (year.minus(r.yearly).abs().lte(new Big(per).times("0.01").plus("0.01"))) return [];
          return [
            {
              key: `spending.charge_matches_year:${r.key}`,
              check: "spending.charge_matches_year",
              page: "spending" as const,
              text: `${r.payee} shows ${usd(big(r.per_charge))} a charge ${per === 1 ? "once a year" : `${per} times a year`} but ${usd(big(r.yearly))} a year.`,
              fix: "code" as const,
            },
          ];
        }),
  },
  {
    id: "spending.lists",
    page: "spending",
    rule: "Recurring payments marks only autopays as autopays: no card's payment and no bill paid by hand.",
    run: (i) =>
      repeating(i.spending).flatMap((r) => {
        const want = r.next_from.by_hand
          ? "by_hand"
          : r.kind === "card_payment"
            ? "cards"
            : "autopays";
        if (r.list === want) return [];
        const where = {
          autopays: "an autopay",
          by_hand: "paid by hand",
          cards: "its card's payment",
        };
        return [
          {
            key: `spending.lists:${r.key}`,
            check: "spending.lists",
            page: "spending" as const,
            text: `${r.payee} shows as ${where[r.list]}, but is ${where[want]}.`,
            fix: "code" as const,
          },
        ];
      }),
  },
  {
    id: "spending.autopays_are_autopays",
    page: "spending",
    rule: "Recurring payments lists nothing bought in person: a haircut or a meal is spending, not an autopay.",
    run: (i) =>
      repeating(i.spending)
        .filter((r) => r.list === "autopays" && boughtInPerson(r.category_detailed))
        .map((r) => ({
          key: `spending.autopays_are_autopays:${r.key}`,
          check: "spending.autopays_are_autopays",
          page: "spending" as const,
          text: `${r.payee} is listed under Recurring payments, but it's bought in person (${r.category_label.toLowerCase()}), not charged by itself.`,
          fix: "code" as const,
        })),
  },
  {
    id: "spending.moved_autopay",
    page: "spending",
    rule: "An autopay the agent moved says its next payment comes from the new account.",
    run: (i) => {
      const name = (id: string | null) =>
        i.spending.pay_from.find((a) => a.id === id)?.name ?? "another account";
      return i.spending.switches
        .filter((s) => s.state === "done")
        .flatMap((s) => {
          const r = repeating(i.spending).find((x) => x.key === s.merchant);
          if (!r || r.next_from.by_hand || r.next_from.account_id === s.to_account_id) return [];
          return [
            {
              key: `spending.moved_autopay:${s.merchant}`,
              check: "spending.moved_autopay",
              page: "spending" as const,
              text:
                `${r.payee} was moved to ${name(s.to_account_id)}, but its next payment shows ` +
                `from ${name(r.next_from.account_id)}: a newer charge came from there, so the ` +
                "move may not have taken.",
              fix: "agent" as const,
            },
          ];
        });
    },
  },
  {
    id: "cash.matches_mix",
    page: "cash",
    rule: "The bank cash on the Cash page is the bank cash the investment mix counts.",
    run: (i) => {
      const a = i.allocation;
      if (!i.cash || a?.state !== "ready") return [];
      const shown = i.cash.accounts.reduce((s, x) => s.plus(x.today), new Big(0));
      const counted = big(a.bank_cash.today);
      if (shown.minus(counted).abs().lte(1)) return [];
      return [
        {
          key: "cash.matches_mix",
          check: "cash.matches_mix",
          page: "cash",
          text: `Cash shows ${usd(shown)} in bank accounts today, but Investments works from ${usd(counted)} of bank cash.`,
          fix: "code",
        },
      ];
    },
  },
  {
    id: BETTER_LISTS,
    page: "cash",
    rule: "Nothing is listed as better, or as adding money, that isn't better than what the owner has.",
    run: (i) => {
      const problem = (page: Page, key: string, text: string): ScreenProblem => ({
        key: `${BETTER_LISTS}:${key}`,
        check: BETTER_LISTS,
        page,
        text,
        fix: "code",
      });
      const { accounts, benchmark, cards, bonuses } = i.better ?? {};
      const found: ScreenProblem[] = [];
      // Worked out again from the rates, not read off the amounts the list was picked by.
      if (accounts) {
        const w = accounts.watching;
        const earns = big(w.current_interest);
        for (const p of accounts.listed) {
          const rate = big(p.apy).gt(p.base_apy) ? p.apy : p.base_apy;
          const there = big(w.on_balance).times(rate).div(100).minus(big(p.monthly_fee).times(12));
          // Rates are whole basis points, so the two can differ by a few cents.
          if (there.minus(earns).gte("0.9") && bestGain(p).gte(1)) continue;
          found.push(
            problem(
              "cash",
              p.product_id,
              `Cash lists ${p.provider} ${p.name} as a better account, but it pays no more than what that cash earns now.`,
            ),
          );
        }
        if (benchmark && big(benchmark.yield).lte(w.current_apy))
          found.push(
            problem(
              "cash",
              "benchmark",
              `Cash shows a going rate of ${benchmark.yield}% under Better options, but the bank cash earns ${w.current_apy}% already.`,
            ),
          );
      }
      for (const c of cards?.recommendations ?? []) {
        const gain = big(c.added_rewards).minus(c.annual_fee);
        if (gain.gte(1) && big(c.annual_gain).gte(1)) continue;
        found.push(
          problem(
            "spending",
            c.card_id,
            `Spending lists the ${c.name} as a card that would pay more, but it adds nothing after its fee.`,
          ),
        );
      }
      for (const b of bonuses?.items ?? []) {
        // One under way is finished even when it costs more than it pays: stopping costs too.
        if (!["next", "later"].includes(b.status) || big(b.net).gt(0)) continue;
        found.push(
          problem(
            "bonuses",
            b.offer_id,
            `Bonuses lists ${b.name} as worth doing, but it costs more than it pays.`,
          ),
        );
      }
      for (const a of i.actions.queue) {
        const value = a.expected_annual_value;
        if (!PAYS_MORE.has(a.finding_key?.split(":")[0] ?? "") || value === null) continue;
        if (big(value).gt(0)) continue;
        // Sent back today because it stopped paying: the next pass takes it off the list.
        if (a.revised_at?.slice(0, 10) === i.today) continue;
        found.push({
          ...problem("actions", a.id, `"${titleOf(a)}" waits for a yes, but it adds nothing.`),
          fix: a.source === TIDYSUM_SOURCE ? "code" : "agent",
        });
      }
      return found;
    },
  },
  {
    id: "cash.shows_free_to_invest",
    page: "cash",
    rule: "Cash that is free to invest in an investment account shows on the Cash page, with the same amount.",
    run: (i) => {
      const free = i.allocation?.free_to_invest;
      if (!i.cash_elsewhere || !free) return [];
      const shown = i.cash_elsewhere.places;
      // Two cash funds in one account are two places to invest from, and one line on Cash.
      const wanted = new Map<string, (typeof free.places)[number]>();
      for (const p of free.places) {
        if (p.kind === "bank") continue;
        const key = `${p.account_id}:${p.kind}`;
        const amount = big(wanted.get(key)?.amount ?? "0").plus(p.amount);
        wanted.set(key, { ...p, amount: amount.toFixed(2) });
      }
      return [...wanted.values()].flatMap((p) => {
        const same = shown.find((x) => x.account_id === p.account_id && x.kind === p.kind);
        if (same && big(same.amount).minus(p.amount).abs().lte(1)) return [];
        return [
          {
            key: `cash.shows_free_to_invest:${p.account_id}:${p.kind}`,
            check: "cash.shows_free_to_invest",
            page: "cash" as const,
            text: `${usd(big(p.amount))} in ${p.name} is free to invest, but Cash shows ${usd(big(same?.amount ?? "0"))} there.`,
            fix: "code" as const,
          },
        ];
      });
    },
  },
  {
    id: "cash.sent_counted_once",
    page: "cash",
    rule: "Money already sent to another account isn't shown as still in the bank it left.",
    run: (i) => {
      if (!i.cash || !i.on_its_way?.length) return [];
      const away = new Map<string, { total: Big; to: Set<string> }>();
      for (const m of i.on_its_way) {
        const e = away.get(m.account_id) ?? { total: new Big(0), to: new Set<string>() };
        e.total = e.total.plus(m.amount);
        if (m.to) e.to.add(m.to);
        away.set(m.account_id, e);
      }
      return i.cash.accounts.flatMap((a) => {
        const e = away.get(a.account_id);
        if (!e || big(a.on_its_way).minus(e.total).abs().lte(1)) return [];
        const to = e.to.size ? ` to ${[...e.to].join(" and ")}` : "";
        return [
          {
            key: `cash.sent_counted_once:${a.account_id}`,
            check: "cash.sent_counted_once",
            page: "cash" as const,
            text: `${a.account_name} still counts ${usd(e.total)} already sent${to}.`,
            fix: "code" as const,
          },
        ];
      });
    },
  },
  {
    id: "cash.priced_on_whats_there",
    page: "cash",
    rule: "A yearly gain the Cash page offers is priced on money the account still holds.",
    run: (i) =>
      (i.cash?.accounts ?? []).flatMap((a) => {
        const gain = a.alternatives?.[0]?.annual_gain;
        const today = big(a.today);
        const priced = big(a.balance);
        // A checking account dips before payday; one priced on fifty times what it holds, and
        // thousands more, is pricing money that left. An overdrawn account is another matter.
        if (
          !gain ||
          big(gain).lte(0) ||
          today.lte(0) ||
          priced.minus(today).lte(2000) ||
          today.times(50).gt(priced)
        )
          return [];
        return [
          {
            key: `cash.priced_on_whats_there:${a.account_id}`,
            check: "cash.priced_on_whats_there",
            page: "cash" as const,
            text: `${a.account_name} offers +${usd(big(gain))} a year, priced on ${usd(priced)} it no longer holds (${usd(today)} today).`,
            fix: "code" as const,
          },
        ];
      }),
  },
  {
    id: "agent.no_figures",
    page: "accounts",
    rule: "What the owner's agent writes onto a page names facts; the page shows the figures.",
    run: (i) =>
      (i.agent_text ?? [])
        .filter((t) => hasFigures(t.text))
        .map((t) => ({
          key: `agent.no_figures:${t.key}`,
          check: "agent.no_figures",
          page: t.page,
          text: `${t.where} says “${t.text}”: a figure written into it goes out of date. Your agent rewrites it without the number; the page shows it.`,
          fix: "agent" as const,
        })),
  },
  {
    id: "cash.plan_adds_up",
    page: "cash",
    rule: "The Cash page's plan never moves more out of an account than it holds above what it keeps.",
    run: (i) => {
      const plan = (i.cash as (Comparison & { plan?: CashPlan }) | null)?.plan;
      if (!plan || !i.cash) return [];
      // What stays must still cover the buffer.
      const a = i.allocation;
      const buffer = a?.state === "ready" ? a.bank_cash.buffer : null;
      // Bank cash after the plan: what stays (less what an account keeps on purpose, which is
      // apart from the buffer), and what moves to another bank.
      const stays = plan.stays
        .reduce((s, x) => {
          const keep = new Big(x.keep ?? 0);
          return s.plus(keep.lt(x.amount) ? new Big(x.amount).minus(keep) : 0);
        }, new Big(0))
        .plus(
          plan.moves.filter((m) => m.within_bank).reduce((s, m) => s.plus(m.amount), new Big(0)),
        );
      const short =
        plan.moves.length && buffer && stays.plus(5).lt(buffer)
          ? [
              {
                key: "cash.plan_adds_up:buffer",
                check: "cash.plan_adds_up",
                page: "cash" as const,
                text: `The cash plan leaves ${usd(stays)} in the bank, less than your ${usd(big(buffer))} buffer.`,
                fix: "code" as const,
              },
            ]
          : [];
      // Cash moved to a better-paying bank account stays bank cash: once the buffer is covered,
      // the rest is meant for the brokerage, so a bank move bigger than the buffer means money
      // is going the long way round (into one bank, then out to invest).
      const toBank = plan.moves
        .filter((m) => m.within_bank)
        .reduce((s, m) => s.plus(m.amount), new Big(0));
      const investing = plan.moves.some((m) => m.finding_key === "spare_cash");
      // (A bank move never carries what an account keeps on purpose: src/plan/cashPlan.ts.)
      const roundabout =
        investing && buffer != null && toBank.gt(big(buffer).plus(5))
          ? [
              {
                key: "cash.plan_adds_up:bank_move",
                check: "cash.plan_adds_up",
                page: "cash" as const,
                text: `The cash plan moves ${usd(toBank)} to another bank account for its rate, more than your ${usd(big(buffer))} buffer, while it also moves cash above the buffer to invest.`,
                fix: "code" as const,
              },
            ]
          : [];
      return [
        ...short,
        ...roundabout,
        ...i.cash.accounts.flatMap((a) => {
          const out = plan.moves
            .filter((m) => m.from_id === a.account_id)
            .reduce((s, m) => s.plus(m.amount), new Big(0));
          const can = big(a.today).minus(a.keep ?? 0);
          // Balances move a little between the hourly passes.
          if (out.lte(can.plus(5))) return [];
          return [
            {
              key: `cash.plan_adds_up:${a.account_id}`,
              check: "cash.plan_adds_up",
              page: "cash" as const,
              text: `The cash plan moves ${usd(out)} out of ${a.account_name}, which has only ${usd(can.gt(0) ? can : new Big(0))} above what it keeps.`,
              fix: "code" as const,
            },
          ];
        }),
      ];
    },
  },
  {
    id: "investments.adds_up",
    page: "investments",
    rule: "The mix and its target each add up to 100%.",
    run: (i) => {
      const a = i.allocation;
      if (a?.state !== "ready" || a.buckets.length === 0) return [];
      const sum = (k: "current" | "target") =>
        a.buckets.reduce((s, b) => s.plus(b[k] ?? 0), new Big(0));
      // An owner who picks their own investments has no target to add up.
      const parts = a.own_picks ? (["current"] as const) : (["current", "target"] as const);
      return parts.flatMap((k) => {
        const total = sum(k);
        if (total.minus(100).abs().lte("0.5")) return [];
        return [
          {
            key: `investments.adds_up:${k}`,
            check: "investments.adds_up",
            page: "investments" as const,
            text: `The ${k === "current" ? "mix" : "target"} adds up to ${total.toFixed(1)}%, not 100%.`,
            fix: "code" as const,
          },
        ];
      });
    },
  },
  {
    id: "actions.done_was_approved",
    page: "actions",
    rule: "Done lists only what the owner approved or did.",
    run: (i) =>
      i.actions.finished
        .filter((a) => i.unapproved_finished.includes(a.id))
        .map((a) => ({
          key: `actions.done_was_approved:${a.id}`,
          check: "actions.done_was_approved",
          page: "actions" as const,
          text: `"${titleOf(a)}" is under Done, but you never approved it.`,
          fix: "code" as const,
        })),
  },
  {
    id: "actions.finding_gone",
    page: "actions",
    rule: "An action whose problem went away a day ago no longer waits on anyone.",
    run: (i) =>
      open(i.actions)
        .filter((a) => i.orphaned.some((o) => o.id === a.id))
        .map((a) => ({
          key: `actions.finding_gone:${a.id}`,
          check: "actions.finding_gone",
          page: "actions" as const,
          text: `"${titleOf(a)}" is still open, though what it fixes went away over a day ago.`,
          fix: "code" as const,
        })),
  },
  {
    id: "actions.fit_together",
    page: "actions",
    rule: "The open actions are one plan: none reaches for cash, a paycheck or a credit check another already has, opens an account the owner already has, or changes a bill or a plan's paycheck elections another already changes.",
    run: (i) => [
      ...(i.fit?.held ?? []).map((h) => ({
        key: `actions.fit_together:${h.key}`,
        check: "actions.fit_together",
        page: "actions" as const,
        text: `"${h.label}" doesn't fit with the rest of your plan: ${h.reason}`,
        // The planner holds these back before they're drafted; one that got through anyway (an
        // agent's own proposal, or a rule the planner lacks) is Tidysum's to fix for everyone.
        fix: "code" as const,
      })),
      // Two open actions that change the same bill or the same paycheck elections.
      ...(i.fit?.trimmed ?? []).map((h) => ({
        key: `actions.fit_together:${h.key}`,
        check: "actions.fit_together",
        page: "actions" as const,
        text: `"${h.label}" doesn't fit with the rest of your plan: ${h.reason}`,
        fix: "code" as const,
      })),
      ...(i.fit?.clashes ?? []).map((h) => ({
        key: `actions.fit_together:${h.key}`,
        check: "actions.fit_together",
        page: "actions" as const,
        text: `"${h.label}" clashes with another approved action: ${h.reason}`,
        fix: "agent" as const,
      })),
    ],
  },
  {
    id: "actions.says_whats_left",
    page: "actions",
    rule: "An action with steps done leads, on every page, with what's left; one with every step done is finished, not left open.",
    run: (i) =>
      open(i.actions).flatMap((a) => {
        const p = a.progress;
        if (!p?.done.length || p.status === "finished" || a.headline) return [];
        const all = a.steps.every((_, n) => p.done.includes(n + 1));
        return [
          {
            key: `actions.says_whats_left:${a.id}`,
            check: "actions.says_whats_left",
            page: "actions" as const,
            text: all
              ? `"${a.title}" has every step done but is still open.`
              : `"${a.title}" has steps done but still leads with its title, not with what's left.`,
            // A finished job is its agent's to close; a page that hides what's left is Tidysum's.
            fix: all ? ("agent" as const) : ("code" as const),
          },
        ];
      }),
  },
  {
    id: "actions.no_look_ups_for_you",
    page: "actions",
    rule: "No action leaves the owner a step that only looks something up: their agent does those.",
    run: (i) =>
      open(i.actions).flatMap((a) => {
        const done = new Set(a.progress?.done ?? []);
        const step = a.steps.findIndex(
          (s, n) => s.by === "you" && !done.has(n + 1) && LOOK_UP.test(s.text),
        );
        const s = a.steps[step];
        if (!s) return [];
        return [
          {
            key: `actions.no_look_ups_for_you:${a.id}`,
            check: "actions.no_look_ups_for_you",
            page: "actions" as const,
            text: `"${titleOf(a)}" asks you to "${s.text.slice(0, 120)}", which your agent can do.`,
            fix: a.source.startsWith("mcp:") ? ("agent" as const) : ("code" as const),
          },
        ];
      }),
  },
  {
    id: "actions.money_reads_as_money",
    page: "actions",
    rule: "Every amount on an action reads as money, with its currency: never a bare 9.57.",
    run: (i) =>
      open(i.actions).flatMap((a) => {
        const texts = [a.title, a.headline, a.rationale, ...a.steps.map((s) => s.text)];
        const bare = texts.map((t) => t?.match(BARE_MONEY)?.[0]).find((m) => m);
        if (!bare) return [];
        return [
          {
            key: `actions.money_reads_as_money:${a.id}`,
            check: "actions.money_reads_as_money",
            page: "actions" as const,
            text: `"${titleOf(a)}" shows ${bare} with no currency.`,
            fix: a.source.startsWith("mcp:") ? ("agent" as const) : ("code" as const),
          },
        ];
      }),
  },
  {
    id: "actions.cash_fits_buffer",
    page: "actions",
    rule: "What the open actions take from the bank now fits in the cash above the buffer.",
    run: (i) => {
      const a = i.allocation;
      if (a?.state !== "ready" || a.bank_cash.buffer === null) return [];
      const takes = open(i.actions).flatMap((x) => {
        const field = x.finding ? CASH_NOW[x.finding.detector] : undefined;
        const amount = field ? x.finding?.inputs[field] : undefined;
        return typeof amount === "string" && big(amount).gt(0) ? [{ x, amount: big(amount) }] : [];
      });
      const total = takes.reduce((s, t) => s.plus(t.amount), new Big(0));
      const above = big(a.bank_cash.counted);
      // Balances move a little between the hourly passes.
      if (total.lte(above.times("1.01").plus(5))) return [];
      return [
        {
          key: "actions.cash_fits_buffer",
          check: "actions.cash_fits_buffer",
          page: "actions" as const,
          text: `${takes.map((t) => `"${titleOf(t.x)}" takes ${usd(t.amount)}`).join(" and ")} from the bank now, but only ${usd(above)} is above your buffer.`,
          fix: "code" as const,
        },
      ];
    },
  },
  {
    id: "actions.moves_cash_once",
    page: "actions",
    rule: "The moves not yet started never take more out of a cash account than it holds: two moves never count the same dollars.",
    run: (i) =>
      (i.cash?.accounts ?? []).flatMap((acct) => {
        const name = acct.account_name;
        const takes = open(i.actions)
          // Not yet started: once a move is under way, the bank already shows what it took.
          .filter((x) => ["proposed", "blocked", "approved"].includes(x.state) && !x.progress)
          .flatMap((x) => {
            // The spare cash says where it comes from in its finding; other moves in their steps.
            const from = (x.finding?.inputs as { from?: unknown } | undefined)?.from;
            const part = Array.isArray(from)
              ? (from as { account_id?: string; amount?: string }[]).find(
                  (f) => f.account_id === acct.account_id && f.amount,
                )
              : undefined;
            const step = x.steps.find(
              (st) =>
                st.amount &&
                big(st.amount).gt(0) &&
                (st.text.includes(`from ${name} `) || st.text.includes(`in ${name} `)),
            );
            const amount = part?.amount ?? step?.amount;
            return amount && big(amount).gt(0) ? [{ x, amount: big(amount) }] : [];
          });
        if (takes.length < 2) return [];
        const total = takes.reduce((sum, t) => sum.plus(t.amount), new Big(0));
        // Balances move a little between the hourly passes.
        if (total.lte(big(acct.today).times("1.01").plus(5))) return [];
        return [
          {
            key: `actions.moves_cash_once:${acct.account_id}`,
            check: "actions.moves_cash_once",
            page: "actions" as const,
            text: `${takes.map((t) => `"${titleOf(t.x)}" moves ${usd(t.amount)}`).join(" and ")} out of ${name}, which holds ${usd(big(acct.today))}.`,
            fix: "code" as const,
          },
        ];
      }),
  },
  {
    id: "actions.irs_limits_are_current",
    page: "actions",
    rule: "Tidysum has the IRS's 401(k) and IRA limits for this year, and from December 1 for next year.",
    run: (i) => {
      const uses = (a: Action) => /^(roth_ira|retirement_rate)\b/.test(a.finding_key ?? "");
      if (!i.irs_limits && !open(i.actions).some(uses)) return [];
      return limitsBehind(i.today).map((year) => ({
        key: `actions.irs_limits_are_current:${year}`,
        check: "actions.irs_limits_are_current",
        page: "actions" as const,
        text: `Tidysum doesn't have the IRS's ${year} limits for 401(k)s and IRAs yet, though the IRS has published them.`,
        fix: "code" as const,
      }));
    },
  },
  {
    id: "actions.sale_is_current",
    page: "actions",
    rule: "A sale's steps never name a dollar amount the position is no longer worth.",
    run: (i) =>
      open(i.actions).flatMap((a) => {
        const say = (r: (typeof a.actions)[number], s: string) =>
          formatMoney(s, r.currency ?? "USD");
        const stale = a.actions.find(
          (r) =>
            r.kind === "trade" &&
            r.side === "sell" &&
            r.held &&
            big(r.amount).gt(big(r.held).times("1.05")) &&
            // As the page shows them: a few cents' drop on a tiny position still reads the same.
            say(r, r.amount) !== say(r, r.held) &&
            a.steps.some(
              (s) => s.text.includes(say(r, r.amount)) && s.text.includes(r.symbol ?? ""),
            ),
        );
        if (!stale?.held) return [];
        return [
          {
            key: `actions.sale_is_current:${a.id}`,
            check: "actions.sale_is_current",
            page: "actions" as const,
            text: `"${titleOf(a)}" says to sell ${say(stale, stale.amount)} of ${stale.symbol}, which is worth about ${say(stale, stale.held)} today.`,
            // Tidysum writes "all shares" for such a sale; steps that don't are the agent's own.
            fix: a.source.startsWith("mcp:") ? ("agent" as const) : ("code" as const),
          },
        ];
      }),
  },
  {
    id: "actions.sells_what_you_hold",
    page: "actions",
    rule: "A waiting action never sells something you no longer hold.",
    run: (i) =>
      (i.sold_sales ?? []).map((s) => ({
        key: `actions.sells_what_you_hold:${s.proposal_id}:${s.symbol}`,
        check: "actions.sells_what_you_hold",
        page: "actions" as const,
        text: `"${s.title}" still sells ${s.symbol}, which you no longer hold in ${s.account}.`,
        fix: "code" as const,
      })),
  },
  {
    id: "actions.sold_still_counted",
    page: "actions",
    rule: "An action that lost a sale is gone over by the agent that suggested it: its title, reason and value may still count what was sold.",
    run: (i) =>
      open(i.actions)
        .filter(
          (a) =>
            (a.state === "proposed" || a.state === "blocked") &&
            a.change?.kind === "sale_dropped" &&
            !a.change.settled,
        )
        .map((a) => ({
          key: `actions.sold_still_counted:${a.id}`,
          check: "actions.sold_still_counted",
          page: "actions" as const,
          text: `"${titleOf(a)}" lost a sale of something you no longer hold. Its title, reason and yearly value may still count it: go over them with revise_action.`,
          fix: "agent" as const,
        })),
  },
  {
    id: "actions.cards_count_once",
    page: "actions",
    rule: "Two new cards never both claim the same spending: one of them is valued on top of the other.",
    run: (i) => {
      const cards = [
        ...open(i.actions),
        // Got, but not linked yet: once it is (confirmed), it counts as a card they have.
        ...i.actions.finished.filter((a) => a.state === "done"),
      ].flatMap((a) => {
        const id = a.finding_key?.startsWith("card_wallet:") ? a.finding_key.slice(12) : null;
        if (!id || a.finding?.state !== "open") return [];
        const counts = a.finding.inputs.held_cards as { card_id?: string | null }[] | undefined;
        return [{ a, id, counts: new Set((counts ?? []).map((h) => h.card_id)) }];
      });
      return cards.flatMap((x, n) => {
        const y = cards.slice(n + 1).find(
          (c) =>
            c.id !== x.id &&
            // Both got already: neither is a promise any more.
            !(c.a.state === "done" && x.a.state === "done") &&
            !c.counts.has(x.id) &&
            !x.counts.has(c.id),
        );
        if (!y) return [];
        return [
          {
            key: `actions.cards_count_once:${[x.id, y.id].sort().join(":")}`,
            check: "actions.cards_count_once",
            page: "actions" as const,
            text: `"${titleOf(x.a)}" and "${titleOf(y.a)}" each count the same spending: once you have one, the other adds less than it says.`,
            fix: "code" as const,
          },
        ];
      });
    },
  },
  {
    id: "actions.leaves_what_accounts_keep",
    page: "actions",
    rule: "No waiting action moves everything out of an account that keeps money on purpose: it moves only what's above the keep.",
    run: (i) => {
      const kept = (i.cash?.accounts ?? []).filter((x) => big(x.keep).gt(0));
      if (!kept.length) return [];
      return open(i.actions).flatMap((a) => {
        // Once approved, its steps stay as the owner approved them.
        if (a.state !== "proposed" && a.state !== "blocked") return [];
        const hit = kept.find((x) =>
          a.steps.some((s) => s.text.includes(`everything in ${x.account_name} into`)),
        );
        if (!hit) return [];
        return [
          {
            key: `actions.leaves_what_accounts_keep:${a.id}`,
            check: "actions.leaves_what_accounts_keep",
            page: "actions" as const,
            text: `"${titleOf(a)}" moves everything out of ${hit.account_name}, which keeps ${usd(big(hit.keep))} on purpose.`,
            // Tidysum's steps (its own drafts, an idea's) follow the keep within the hour; an
            // agent's own wording is the agent's to redo.
            fix:
              a.source.startsWith("mcp:") && !a.finding_key?.startsWith("idea:")
                ? ("agent" as const)
                : ("code" as const),
          },
        ];
      });
    },
  },
  {
    id: "actions.done_has_nothing_next",
    page: "actions",
    rule: "A finished action has nothing still to do: no run under way or paused, and no next step to lead with.",
    run: (i) =>
      i.actions.finished.flatMap((a) => {
        const s = a.progress?.status;
        if (s !== "working" && s !== "paused" && s !== "your_turn" && !a.next_step) return [];
        return [
          {
            key: `actions.done_has_nothing_next:${a.id}`,
            check: "actions.done_has_nothing_next",
            page: "actions" as const,
            text: `"${titleOf(a)}" is in Done but still reads as waiting on "${a.next_step ?? a.headline ?? "a step"}".`,
            fix: "code" as const,
          },
        ];
      }),
  },
  {
    id: "actions.done_reads_as_done",
    page: "actions",
    rule: "A finished action reads as what was done: when its title names a percent and its agent's note names another, the Done list leads with what was done.",
    run: (i) =>
      i.actions.finished.flatMap((a) => {
        const p = a.progress;
        if (p?.status !== "finished" || p.agent === PAGE_ACTOR || p.done_as || !p.note) return [];
        // Only the title: a finding's summary names rates of its own (today's, an account's APY).
        const planned = percentsIn(a.title);
        const did = percentsIn(p.note);
        if (!planned.length || !did.length) return [];
        const named = (d: Big) => planned.some((t) => t.eq(d));
        // "28% pre-tax and 1% Roth" for "contributions to 29%" says the same thing.
        const sum = did.reduce((x, y) => x.plus(y), new Big(0));
        if (did.every(named) || named(sum)) return [];
        return [
          {
            key: `actions.done_reads_as_done:${a.id}`,
            check: "actions.done_reads_as_done",
            page: "actions" as const,
            text: `Done says "${titleOf(a)}", but its agent's note says ${did
              .filter((d) => !named(d))
              .map((d) => `${d}%`)
              .join(", ")}.`,
            // The agent knows what it did: finish_action done_as restates it.
            fix: "agent" as const,
          },
        ];
      }),
  },
  {
    id: "accounts.fresh",
    page: "accounts",
    rule: "Every linked connection is working and synced in the last three days.",
    run: (i) =>
      i.banks
        .filter((b) => SYNCING.has(b.source))
        .flatMap((b) => {
          const key = `accounts.fresh:${b.id}`;
          const base = { key, check: "accounts.fresh", page: "accounts" as const };
          if (b.status !== "active") {
            return [
              {
                ...base,
                text: `${b.name} needs to be reconnected, so its numbers on every page are old.`,
                fix: "agent" as const,
              },
            ];
          }
          const at = b.last_synced_at ? Date.parse(b.last_synced_at) : Number.NaN;
          if (Number.isFinite(at) && i.now.getTime() - at <= STALE_SYNC_HOURS * 3_600_000)
            return [];
          const days = Number.isFinite(at) ? Math.floor((i.now.getTime() - at) / DAY_MS) : null;
          return [
            {
              ...base,
              text:
                days === null
                  ? `${b.name} hasn't synced yet.`
                  : `${b.name} last synced ${days} days ago, so its numbers on every page are old.`,
              fix: "agent" as const,
            },
          ];
        }),
  },
  {
    id: "agent.check_in",
    page: "agent",
    rule: "The agent's latest daily check-in finished.",
    run: (i) => {
      const r = i.last_run;
      if (!r || (r.ok && !r.timed_out)) return [];
      return [
        {
          key: "agent.check_in",
          check: "agent.check_in",
          page: "agent",
          text: `Your agent's check-in on ${r.at.slice(0, 10)} ${r.timed_out ? "ran out of time" : "ended with an error"}, so the pages may not reflect its work.`,
          fix: "code",
        },
      ];
    },
  },
];

/** Every check over the same data; the problems found, in the order the checks run. */
export function runChecks(inputs: ScreenInputs): { checked: number; problems: ScreenProblem[] } {
  return { checked: CHECKS.length, problems: CHECKS.flatMap((c) => c.run(inputs)) };
}

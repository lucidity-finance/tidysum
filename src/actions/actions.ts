import { randomUUID } from "node:crypto";
import Big from "big.js";
import { and, desc, eq, gt, gte, inArray, isNotNull } from "drizzle-orm";
import type { BonusPlanItem } from "../bonuses/find.js";
import type { Db } from "../db/client.js";
import {
  type ActionStep,
  account,
  actionOrder,
  auditEvent,
  type DraftedFrom,
  misallocation,
  policyVersion,
  proposal,
} from "../db/schema.js";
import { type Calm, readCalm } from "../market/calm.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { canonical, parsePolicy } from "../policy/policy.js";
import { type AllocationResult, picksOwn } from "../portfolio/allocation.js";
import { productLabel } from "../products/compare.js";
import { formatMoney } from "../region.js";
import { addToIraYear, asWritten, type RothIraInputs, recordedBy } from "../retirement/ira.js";
import {
  describeSplit,
  paycheckMirror,
  planFundsFor,
  type StoredPlan,
} from "../retirement/workplace.js";
import type { DuplicateInputs, PriceIncreaseInputs, ReviewInputs } from "../spending/findings.js";
import { SWITCH_PREFIX } from "../spending/spending.js";
import {
  type ActionProgress,
  AGENT_EVENTS,
  CHANGED_EVENTS,
  DONE_AS,
  OWNER_DID,
  type ProgressEvent,
  progressFrom,
  RUN_RESET,
} from "./progress.js";
import { type ActionSaid, readSaid } from "./said.js";

/** "an" before a vowel sound ("an Ally Savings", "an X Money account"), else "a". */
export const aOrAn = (name: string) =>
  /^(?:U(?![A-Z.]|ni|s[aeu]|t)|E(?!u)|A|I|O(?!ne|nce)|[FHLMNRSX](?:\b|[A-Z0-9]))/.test(name)
    ? "an"
    : "a";

// The Actions queue (decision 0005). Every open finding gets an action Tidysum drafts for it,
// with the steps that fix it; an agent's own proposal for the same finding replaces the draft.
// The owner decides one action at a time: approve or No thanks (don't suggest again). Approved
// actions are carried out by the owner or by their own agent over MCP (agentRun.ts), marked done,
// and confirmed when a later sync shows the finding went away because it was acted on. Nothing
// here moves money.

/** Source of the actions Tidysum drafts itself, as opposed to `mcp:<client>` for agents. */
export const TIDYSUM_SOURCE = "tidysum";

/** States in which an action is still in play for its finding. */
const LIVE = ["proposed", "blocked", "approved", "done"] as const;

/** How long "Not now" keeps an action out of the queue. */
export const SNOOZE_DAYS = 7;

/** Done and confirmed actions stay on the page this long. */
const FINISHED_DAYS = 90;

type Finding = typeof misallocation.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Today as YYYY-MM-DD, the way the rest of Tidysum dates a day. */
export const isoToday = () => new Date().toISOString().slice(0, 10);

/** "$1,234" from a decimal string, for step text; "£1,234" for an amount in pounds. */
export function dollars(s: string | number | null | undefined, currency = "USD"): string {
  return formatMoney(s, currency);
}

interface DepositInputs {
  balance?: string;
  /** What the account keeps (its job's floor) and the part above it, when it has a floor. */
  keep?: string;
  movable?: string;
  /** What stays once the spare cash (or a Roth IRA contribution) leaves first (withSpareCash). */
  stays?: string;
  chosen_by_owner?: boolean;
  /** The owner already banks there (the planner says so, decision 0030): nothing to open. */
  already_held?: boolean;
  alternative?: { provider?: string; name?: string; requires?: string | null };
}

/**
 * The deposit move's last step: how much and from where. With other moves taking part of the
 * account first, only what stays (the card says why); one amount, so an approved action follows
 * it like any other number (numbersChange).
 */
function moveText(i: DepositInputs, from: string | null | undefined, to: string): string {
  const where = from ? ` from ${from}` : "";
  const amount = i.stays ?? (i.keep ? i.movable : i.balance);
  return i.keep
    ? `Move about ${dollars(amount)}${where} ${to}, leaving the ${dollars(i.keep)} ${from ?? "the account"} keeps`
    : `Move about ${dollars(amount)}${where} ${to}`;
}

interface CardUsageInputs {
  payees?: { payee: string }[];
}

interface RetirementRateInputs {
  plan_name?: string;
  kind?: "raise" | "lower";
  year?: number;
  this_year?: boolean;
  new_percent?: string;
  bonus_too?: boolean;
  bonus_percent?: string;
  roth_to_pretax?: boolean;
  prefer?: "pretax" | "roth";
}

interface FundFeeInputs {
  plan_name?: string;
  fund?: string;
  into?: { fund: string; percent: number }[];
  paychecks_too?: boolean;
}

interface BrokerageWindowInputs {
  plan_name?: string;
  window_fund?: string;
  window_account?: { name?: string; institution?: string | null };
  funds?: { name: string }[];
  /** Funds the plan can't copy, which stay in the window (decision 0007). */
  stays?: { name: string }[];
  into?: { fund: string; percent: number }[];
  paychecks_too?: boolean;
  /** The owner's paychecks copy this plan fund instead of following the new-money card. */
  paychecks_mirror?: { fund: string; into: { fund: string; percent: number }[] } | null;
  /** The plan fund whose copy the window's money goes into, by the owner's choice. */
  matches?: string | null;
}

interface HoldingFeeInputs {
  account?: { name?: string };
  ticker?: string;
  alternative?: { ticker?: string };
  mutual_fund?: boolean;
}

interface BrokerageCashInputs {
  account?: { name?: string };
  alternative?: { ticker?: string };
  invest_toward_mix?: boolean;
  own_picks?: boolean;
}

interface SpareCashInputs {
  spare?: string;
  buffer?: string;
  keep_in?: string | null;
  from?: { name: string; amount: string }[];
  stays?: { name: string; amount: string; keep: string | null }[];
  to?: { name?: string } | null;
  alternative?: { ticker?: string };
  invest_toward_mix?: boolean;
}

/** Findings whose action is the new-money action rather than one drafted for them. */
const NEW_MONEY_FINDINGS = new Set(["allocation_drift"]);

/**
 * The steps that fix a finding, in order, and who does each once the owner's agent can carry
 * them out (decision 0005): it stops for whatever only the owner can do, named in `needs_you`.
 */
export function stepsFor(
  f: Finding,
  accountName: (id: string) => string | null,
  /** The owner picks what to buy (decision 0043), so no step names it. */
  ownPicks = false,
): ActionStep[] {
  const from = f.accountIds[0] ? accountName(f.accountIds[0]) : null;
  switch (f.detector) {
    case "deposit_rate": {
      const i = f.inputs as DepositInputs;
      const label = productLabel(
        i.alternative?.provider ?? "the better-paying bank",
        i.alternative?.name,
      );
      const product = /account$/i.test(label) ? label : `${label} account`;
      const old = from ?? "your old account";
      // The owner picked a bank whose rate needs their paycheck there: the paycheck moves, and
      // the bills with it. Tidysum's own suggestion doesn't assume that.
      const paycheck = !!i.chosen_by_owner && /direct deposit/i.test(i.alternative?.requires ?? "");
      if (i.already_held) {
        // The account is already theirs, paycheck and all: only the money is left to move.
        const to = i.alternative?.name ?? "it";
        return [
          {
            text: moveText(i, from, `to your ${to}`),
            by: "agent",
            needs_you: "Two-factor code",
          },
        ];
      }
      return [
        {
          text: `Open ${aOrAn(product)} ${product}`,
          by: "agent",
          needs_you: "Identity check and signature",
        },
        { text: "Link the new account on the Accounts page", by: "you" },
        ...(paycheck
          ? [
              {
                text: "Send your paycheck's direct deposit to it",
                by: "agent",
                needs_you: "Payroll sign-in",
              } satisfies ActionStep,
              {
                text: `Move the bills and autopays paid from ${old} to it, or leave enough in ${old} to cover them`,
                by: "agent",
                needs_you: "Sign-ins",
              } satisfies ActionStep,
            ]
          : []),
        {
          text: moveText(i, from, "into it"),
          by: "agent",
          needs_you: "Two-factor code",
        },
      ];
    }
    case "card_usage": {
      const payees = (f.inputs as CardUsageInputs).payees ?? [];
      return [
        ...payees.map(
          (p): ActionStep => ({
            text: `Switch ${p.payee} to your best card`,
            by: "agent",
            needs_you: "Two-factor code",
          }),
        ),
        {
          text: "Turn on full-statement autopay for that card",
          by: "agent",
          needs_you: "Two-factor code",
        },
      ];
    }
    case "card_wallet": {
      const { card_name, kind, spends_from } = f.inputs as {
        card_name?: string;
        kind?: string;
        spends_from?: string | null;
      };
      const name = card_name ?? "the card";
      if (kind === "debit") {
        // A debit card comes with the account it spends from: no credit application.
        const account = spends_from ?? "the account it spends from";
        return [
          {
            text: `Open ${account} and order its ${name} (skip the opening if ${account} is already open)`,
            by: "agent",
            needs_you: "Identity check and signature",
          },
          { text: `Link ${account} on the Accounts page`, by: "you" },
          { text: "Use it where it earns the most (the Spending page says where)", by: "you" },
        ];
      }
      return [
        {
          text: `Apply for the ${name}`,
          by: "agent",
          needs_you: "Credit check consent and signature",
        },
        { text: "Link it on the Accounts page when it arrives", by: "you" },
        { text: "Use it where it earns the most (the Spending page says where)", by: "you" },
      ];
    }
    case "foreign_fees":
      return [
        {
          text: "Use a card with no foreign transaction fee abroad and on sites that charge in other currencies",
          by: "you",
        },
      ];
    case "card_statement":
      return [
        {
          text: `Pay ${from ?? "the card's"} statement in full`,
          by: "agent",
          needs_you: "Two-factor code",
        },
        { text: "Turn on full-statement autopay", by: "agent", needs_you: "Two-factor code" },
      ];
    case "extra_payment":
      return [{ text: f.action, by: "agent", needs_you: "Two-factor code" }];
    case "retirement_rate": {
      const i = f.inputs as RetirementRateInputs;
      const plan = i.plan_name ?? "your 401(k)";
      const kind = i.prefer === "roth" ? "Roth" : "pre-tax";
      const pay = i.bonus_too ? "base and bonus pay" : "base pay";
      const when = i.this_year
        ? `for the rest of ${i.year}`
        : `starting with the first ${i.year} paycheck`;
      const of = i.bonus_percent
        ? `${i.new_percent}% of base pay and ${i.bonus_percent}% of bonus pay`
        : `${i.new_percent}% of ${pay}`;
      const steps: ActionStep[] = [
        {
          text: `In ${plan}, set ${kind} contributions to ${of} ${when}`,
          by: "agent",
          needs_you: "Sign-in",
        },
      ];
      if (i.roth_to_pretax) {
        steps.push({
          text: "Make every contribution pre-tax: set Roth to 0% and add it to pre-tax",
          by: "agent",
          needs_you: "Sign-in",
        });
      }
      if (i.kind === "raise" && i.this_year) {
        steps.push({
          text: "Check that checking stays above your cash buffer with the smaller paychecks",
          by: "agent",
        });
      }
      return steps;
    }
    case "fund_fee": {
      const i = f.inputs as FundFeeInputs;
      const plan = i.plan_name ?? "your 401(k)";
      const into = describeSplit(i.into ?? []);
      return [
        {
          text: `In ${plan}, exchange all of ${i.fund ?? "the fund"} into ${into}`,
          by: "agent",
          needs_you: "Sign-in",
        },
        ...(i.paychecks_too
          ? [
              {
                text: `Stop sending paychecks to ${i.fund ?? "the fund"}: put its share in the same funds`,
                by: "agent",
                needs_you: "Sign-in",
              } satisfies ActionStep,
            ]
          : []),
      ];
    }
    case "brokerage_window": {
      const i = f.inputs as BrokerageWindowInputs;
      const plan = i.plan_name ?? "your 401(k)";
      const at = i.window_account?.institution ? ` at ${i.window_account.institution}` : "";
      const where = `${i.window_account?.name ?? "the brokerage window"}${at}`;
      // Named in a fixed order: the holdings come in whatever order the database returns them,
      // and a reshuffle isn't a change the owner has to approve again.
      const names = (xs: { name: string }[]) =>
        xs
          .map((x) => x.name)
          .sort((a, b) => a.localeCompare(b))
          .join(" and ");
      const funds = names(i.funds ?? []);
      const stays = names(i.stays ?? []);
      const steps: ActionStep[] = [
        {
          text: stays
            ? `In ${where}, ${plan}'s brokerage window, sell ${funds || "the funds the plan can copy"} and keep ${stays}`
            : `In ${where}, ${plan}'s brokerage window, sell everything${funds ? ` (${funds})` : ""}`,
          by: "agent",
          needs_you: "Sign-in",
        },
        {
          text: `Once the sale settles, move ${stays ? "that" : "all the"} cash back into ${plan} and put it into ${describeSplit(i.into ?? [])}${i.matches ? `, a copy of ${i.matches}` : ""}`,
          by: "agent",
          needs_you: "Sign-in",
        },
      ];
      if (i.paychecks_too) {
        steps.push({
          text: i.paychecks_mirror
            ? `Stop sending paychecks to ${i.window_fund ?? "the brokerage window"}: invest each whole paycheck ${describeSplit(i.paychecks_mirror.into)}, a copy of ${i.paychecks_mirror.fund}`
            : `Stop sending paychecks to ${i.window_fund ?? "the brokerage window"}: give its share to ${ownPicks ? "the plan funds you pick" : "the funds on the new-money card"}`,
          by: "agent",
          needs_you: "Sign-in",
        });
      }
      steps.push({
        text: stays
          ? `Check that only ${stays} is left in ${where} and ${plan} holds the rest`
          : `Check that ${where} is empty and ${plan} holds the money`,
        by: "agent",
      });
      return steps;
    }
    case "roth_ira":
      return rothIraSteps(f.inputs as Partial<RothIraInputs>);
    case "holding_fee": {
      const i = f.inputs as HoldingFeeInputs;
      const acct = i.account?.name ?? from ?? "the account";
      const alt = i.alternative?.ticker ?? "the cheaper fund";
      return [
        {
          text: `In ${acct}, sell all of ${i.ticker ?? "the fund"}`,
          by: "agent",
          needs_you: SUBMIT,
        },
        {
          text: i.mutual_fund
            ? `Once the sale settles, buy ${alt} with all of the money`
            : `Buy ${alt} with all of the money, the same day`,
          by: "agent",
          needs_you: SUBMIT,
        },
        {
          text: `From now on, buy ${alt} wherever you'd have bought ${i.ticker ?? "the old fund"}`,
          by: "you",
        },
      ];
    }
    case "brokerage_cash": {
      const i = f.inputs as BrokerageCashInputs;
      const acct = i.account?.name ?? from ?? "the brokerage account";
      const alt = i.alternative?.ticker ?? "a Treasury bill fund";
      if (ownPicks) {
        return [
          {
            text: `Tell your agent what to buy with the uninvested cash in ${acct}, or that it stays as cash`,
            by: "you",
          },
          {
            text: `In ${acct}, fill in the order for what you picked, and nothing else`,
            by: "agent",
            needs_you: SUBMIT,
          },
        ];
      }
      return [
        {
          text: i.invest_toward_mix
            ? `In ${acct}, invest the uninvested cash the way the new-money action splits each paycheck, and buy ${alt} with any part you want to keep as cash`
            : `In ${acct}, buy ${alt} with the uninvested cash you don't need to keep as cash`,
          by: "agent",
          needs_you: SUBMIT,
        },
      ];
    }
    case "spare_cash": {
      const i = f.inputs as SpareCashInputs;
      const to = i.to?.name;
      const from = i.from ?? [];
      // From more than one account, each says how much, so the owner can tell what leaves where.
      const fromText =
        from.length > 1
          ? ` (${from.map((x) => `${dollars(x.amount)} from ${x.name}`).join(" and ")})`
          : from[0]
            ? ` from ${from[0].name}`
            : "";
      const keep = i.keep_in ? ` in ${i.keep_in}` : " in the bank";
      // Where the buffer really sits once the money moves, when that covers it.
      // Each account's part, leaving out a few dollars here and there.
      // What an account keeps on purpose (checks, Zelle, a fee waiver) is apart from the buffer.
      const kept = (x: { amount: string; keep: string | null }) => {
        const k = new Big(x.keep ?? 0);
        return k.lt(x.amount) ? k : new Big(x.amount);
      };
      const forBuffer = (i.stays ?? []).map((x) => ({
        ...x,
        part: new Big(x.amount).minus(kept(x)),
      }));
      const bufferTotal = forBuffer.reduce((s, x) => s.plus(x.part), new Big(0));
      const stays = forBuffer.filter((x) => x.part.gte(50));
      const keeping = (i.stays ?? []).filter((x) => kept(x).gte(1));
      const where =
        stays.length && i.buffer && bufferTotal.plus(1).gte(i.buffer)
          ? `. What stays covers your ${dollars(i.buffer)} buffer: ${stays
              .map((x) => `${dollars(x.part.toFixed(2))} in ${x.name}`)
              .join(" and ")}${keeping
              .map((x) => `. ${x.name} also keeps ${dollars(kept(x).toFixed(2))} on purpose`)
              .join("")}`
          : `, keeping your ${dollars(i.buffer)} buffer${keep}`;
      return [
        ...(to
          ? []
          : [
              {
                text: "Open a brokerage account in your name, at a broker that buys ETFs without a commission",
                by: "agent",
                needs_you: "Identity check and signature",
              } satisfies ActionStep,
              { text: "Link it on the Accounts page", by: "you" } satisfies ActionStep,
            ]),
        {
          // Investing it is never part of the move (owner, 2026-12-08: "the investing stuff
          // should be an action ... it shouldn't be automatic"): once the cash lands, the broker's
          // uninvested cash is its own action (brokerage_cash), for the owner to approve.
          text: `Move about ${dollars(i.spare)}${fromText} to ${to ?? "the brokerage account"}${where}. Don't invest it: ${ownPicks ? "it waits there until you pick what to buy" : "once it lands, investing it is its own action for you to approve"}`,
          by: "agent",
          needs_you: "Two-factor code",
        },
      ];
    }
    // Repeating charges (decision 0018): the agent works on the provider's own site or app,
    // and comes back to the owner before any plan changes.
    case "price_increase": {
      const i = f.inputs as Partial<PriceIncreaseInputs>;
      const payee = i.payee ?? "the provider";
      return [
        {
          text: `Ask ${payee} to bring the price back to ${dollars(i.from, i.currency)}, or to move you to a plan that costs no more`,
          by: "agent",
          needs_you: "Sign-in, and your OK before any plan changes",
        },
      ];
    }
    case "duplicate_recurring": {
      const i = f.inputs as Partial<DuplicateInputs>;
      const payee = i.payee ?? "the service";
      const extra = (i.cancel ?? []).map((a) => a.name).join(" and ") || "the other account";
      return [
        {
          text: `Cancel the ${payee} charged to ${extra}, and keep the one on ${i.keep?.name ?? "your main card"}`,
          by: "agent",
          needs_you: "Sign-in, and which one is the extra if it isn't clear",
        },
      ];
    }
    case "recurring_cancel": {
      const i = f.inputs as Partial<ReviewInputs>;
      return [
        {
          text: `Cancel ${i.payee ?? "the subscription"} before its next charge`,
          by: "agent",
          needs_you: "Sign-in",
        },
      ];
    }
    case "recurring_cheaper": {
      const i = f.inputs as Partial<ReviewInputs>;
      const payee = i.payee ?? "the provider";
      return [
        {
          text: `Ask ${payee} for a lower price or a cheaper plan, about ${dollars(f.annualCost, i.currency)} a year less`,
          by: "agent",
          needs_you: "Sign-in or a call, and your OK before any plan changes",
        },
      ];
    }
    case "welcome_bonus":
      return bonusSteps(f.inputs as Partial<BonusPlanItem>, ownPicks);
    default:
      return [{ text: f.action, by: "you" }];
  }
}

const shortDate = (d: string | null | undefined) =>
  d
    ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      })
    : null;

/** "your Jan 15 paycheck", "each of your Jan 15 and Jan 30 paychecks", or the next n when unknown. */
function payWhich(dates: string[] | null | undefined, n: number): string {
  const days = (dates ?? []).map((d) => shortDate(d)).filter((d): d is string => !!d);
  if (days.length !== n || !n)
    return n === 1 ? "the next paycheck" : `each of the next ${n} paychecks`;
  if (n === 1) return `your ${days[0]} paycheck`;
  return `each of your ${days.slice(0, -1).join(", ")} and ${days[days.length - 1]} paychecks`;
}

/**
 * A welcome bonus (decision 0029), from opening the account to winding it down. The owner signs
 * every application and does every identity check; the agent does the rest and checks the payout.
 */
export function bonusSteps(i: Partial<BonusPlanItem>, ownPicks = false): ActionStep[] {
  const name = i.name ?? "the account";
  const gross = i.gross ? dollars(i.gross) : "the";
  const code = i.promo_code ? ` with promo code ${i.promo_code}` : "";
  const by = shortDate(i.meet_by);
  const paidBy = shortDate(i.paid_by);
  const keep = shortDate(i.keep_until);
  const started = i.status === "in_progress";
  // With named paydays the split's own date is the paycheck, and the account must be open in time.
  const named = i.kind === "bank" && !!i.pay_dates?.length;
  const openBy = named ? shortDate(i.open_for_pay) : null;
  const steps: ActionStep[] = [];
  if (!started) {
    steps.push(
      i.kind === "card"
        ? {
            text: `Apply for the ${name}${code} (${i.how ?? "on the card's page"})`,
            by: "agent",
            needs_you: "Credit check consent, and you press submit",
          }
        : {
            text: `Open ${name}${code}${openBy ? ` by ${openBy}, in time for your ${shortDate(i.pay_dates?.[0])} paycheck` : ""} (${i.how ?? "on its offer page"})`,
            by: "agent",
            needs_you: "Identity check, and you press submit",
          },
      { text: "Link it on the Accounts page", by: "you" },
    );
  }
  if (i.kind === "bank") {
    const per = i.per_paycheck ? dollars(i.per_paycheck) : null;
    const n = i.paychecks ?? 1;
    steps.push(
      {
        text: per
          ? `Split your paycheck's direct deposit: send ${per} of ${payWhich(i.pay_dates, n)} to ${name}${by && !named ? `, done by ${by}` : ""}`
          : `Send your direct deposits to ${name} until its requirement is met${by ? ` (by ${by})` : ""}`,
        by: "agent",
        needs_you: "Payroll sign-in",
      },
      {
        text: "Move each deposit back to your main account the day it lands, keeping what the account needs open",
        by: "agent",
        needs_you: "Two-factor code",
      },
      {
        text: "Once the requirement is met, undo the paycheck split",
        by: "agent",
        needs_you: "Payroll sign-in",
      },
    );
  } else if (i.kind === "brokerage") {
    steps.push(
      {
        text: `Move ${i.needs ? dollars(i.needs) : "the amount it needs"} of spare cash there${by ? ` by ${by}` : ""}`,
        by: "agent",
        needs_you: "Two-factor code",
      },
      {
        text: ownPicks
          ? "Invest it in what you pick, and nothing else"
          : "Invest it the way the new-money action splits each paycheck",
        by: "agent",
        needs_you: SUBMIT,
      },
    );
  } else if (i.kind === "card") {
    steps.push(
      {
        text: `Put ${i.needs ? dollars(i.needs) : "the required amount"} of your usual purchases on it${by ? ` by ${by}` : ""}, nothing extra`,
        by: "you",
      },
      {
        text: "Turn on full-statement autopay for it",
        by: "agent",
        needs_you: "Two-factor code",
      },
    );
  }
  steps.push({
    text: `Check the ${gross} bonus is paid${paidBy ? ` by ${paidBy}` : ""}, and record it`,
    by: "agent",
  });
  steps.push(
    i.kind === "card"
      ? {
          text: "Before the next annual fee, keep the card only if its rewards beat the fee; otherwise downgrade it to a no-fee card",
          by: "agent",
          needs_you: "Your OK",
        }
      : {
          text: `${keep ? `After ${keep}, ` : "Once it's paid, "}move the money back and close ${name}, unless it's worth keeping`,
          by: "agent",
          needs_you: "Your OK before closing",
        },
  );
  return steps;
}

/** A Roth IRA contribution, straight in or through a traditional IRA (a backdoor Roth). */
const longDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

/**
 * How a Roth contribution fits the cash buffer: what can go in now from the cash above it (the
 * shared cash position the Cash and Investments pages show), and the rest from paychecks.
 */
function fromCash(i: Partial<RothIraInputs>): string {
  const deadline = i.deadline ? `, by ${longDate(i.deadline)}` : "";
  if (i.available_now == null) return ", never taking your bank cash below your buffer";
  const now = new Big(i.available_now);
  if (now.gte(i.amount ?? "0")) return ", out of the cash above your buffer";
  if (now.lt(1))
    return `, from paychecks as they come in${deadline}: no cash is above your buffer now`;
  return `: about ${dollars(i.available_now)} now from the cash above your buffer, the rest from paychecks as they come in${deadline}`;
}

export function rothIraSteps(i: Partial<RothIraInputs>): ActionStep[] {
  const year = i.tax_year ?? "the year";
  const amount = dollars(i.amount);
  const roth = i.roth_account?.name ?? "the Roth IRA";
  const traditional = i.traditional_account?.name ?? "the traditional IRA";
  const from = i.from_account
    ? ` from ${i.from_account.name}`
    : i.match?.bank_funded_only
      ? " from your bank account"
      : "";
  const at = i.roth_account?.institution ? ` at ${i.roth_account.institution}` : "";
  const backdoor = i.route !== "direct";
  const steps: ActionStep[] = [];
  if (!i.roth_account) {
    steps.push({ text: "Open a Roth IRA", by: "agent", needs_you: "Identity check and signature" });
  }
  if (backdoor && !i.traditional_account) {
    steps.push({
      text: `Open a traditional IRA${at}`,
      by: "agent",
      needs_you: "Identity check and signature",
    });
  }
  const match = i.kind === "convert" ? null : i.match;
  const matchPct = match ? `${new Big(match.rate).times(100).toFixed()}%` : "";
  if (match?.membership && !match.membership_held) {
    const fee = match.membership_annual_fee
      ? ` (${dollars(match.membership_annual_fee)} a year)`
      : match.membership_monthly_fee
        ? ` (${dollars(match.membership_monthly_fee)} a month)`
        : "";
    steps.push({
      text: `Turn on ${match.membership}${fee} if it isn't on, and keep it at least ${match.membership_keep_months ?? 12} months, so the contribution earns the ${matchPct} match`,
      by: "agent",
      needs_you: "Confirm the subscription",
    });
  }
  if (i.rollover_into && i.pretax_accounts?.length) {
    const names = i.pretax_accounts.map((a) => a.name).join(" and ");
    steps.push({
      text: `Move the pre-tax money in ${names} (about ${dollars(i.pretax_ira_balance)}) into ${i.rollover_into} first, so the conversion isn't taxed`,
      by: "agent",
      needs_you: "Sign-ins and signature",
    });
  }
  if (i.kind === "convert") {
    steps.push({
      text: `Convert all ${amount} in ${traditional} to ${roth}`,
      by: "agent",
      needs_you: "Two-factor code",
    });
  } else {
    if (!i.recorded && (i.roth_account || i.traditional_account)) {
      steps.push({
        text: `Check what's already been put in for ${year}, and lower the amount to match`,
        by: "agent",
        needs_you: "Sign-in",
      });
    }
    steps.push({
      text: `Contribute ${amount} to ${backdoor ? traditional : roth} for ${year}${from}${fromCash(i)}`,
      by: "agent",
      needs_you: "Two-factor code",
    });
    if (backdoor) {
      steps.push({
        text: match
          ? `Once ${match.provider}'s ${matchPct} match (about ${dollars(match.amount)}) arrives, usually within ${match.credited_within_days} days, convert everything in ${traditional} to ${roth}`
          : `Once it settles, convert all of it to ${roth}`,
        by: "agent",
        needs_you: "Two-factor code",
      });
    }
  }
  if (backdoor) {
    const yearEnd = i.year_end ? `December 31, ${i.year_end.slice(0, 4)}` : "December 31";
    steps.push({
      text: `Check that no traditional, SEP or SIMPLE IRA will hold pre-tax money on ${yearEnd}`,
      by: "agent",
    });
    // Converted on top of what was put in: the match and earnings, taxed as income.
    const earned =
      i.kind === "convert" && i.put_in && i.amount ? new Big(i.amount).minus(i.put_in) : null;
    steps.push({
      text: match
        ? "Report it on Form 8606 with your taxes; the converted match counts as taxable income (tax software asks about a backdoor Roth)"
        : earned?.gte(1)
          ? `Report it on Form 8606 with your taxes; the ${dollars(earned.toFixed(2))} converted beyond what you put in counts as taxable income (tax software asks about a backdoor Roth)`
          : "Report it on Form 8606 with your taxes (tax software asks about a backdoor Roth)",
      by: "you",
    });
  }
  return steps;
}

export interface DraftResult {
  drafted: number;
  updated: number;
  superseded: number;
  confirmed: number;
  withdrawn: number;
}

const sameValue = (a: string | null, b: string | null) =>
  a === null || b === null ? a === b : new Big(a).eq(b);

/** The finding_key of the investing action, which fixes allocation drift rather than a finding. */
export const NEW_MONEY_KEY = "new_money";

/** A step that sets how a workplace plan invests each paycheck: "In <plan>, invest each paycheck ...". */
const ELECTION_STEP = /^In (.+), invest each paycheck /;
const electionStep = (plan: string, rest: string) => `In ${plan}, invest each paycheck ${rest}`;

/**
 * The workplace plans whose paycheck elections these steps set (the new-money action's), so the
 * planner sees it reach for them like any suggestion (decision 0030).
 */
export function plansElected(steps: Pick<ActionStep, "text">[]): string[] {
  return steps.flatMap((s) => {
    const m = ELECTION_STEP.exec(s.text);
    return m?.[1] ? [m[1]] : [];
  });
}

/** The owner's part of a buy or sell: the agent fills in the order, the owner places it. */
export const SUBMIT = "Review the order and press Submit";
const NEW_MONEY_QUIET_DAYS = 30;

// Bucket labels can hold "and" themselves ("bonds and cash"), so several are joined with "+".
const joinWords = (words: string[]) => words.join(" + ");

/**
 * Where new money should go while some buckets are under target, as an action: percentages and
 * the fund to buy, never amounts, gains or selling (the owner asked for calm, hands-off investing).
 * Null when there is nothing to steer: investing is off, or the mix is on target.
 */
export function newMoneyDraft(
  allocation: AllocationResult,
  workplace: StoredPlan[] = [],
  /**
   * Workplace plans whose paychecks an approved action already redirects (a fund swap's "stop
   * sending paychecks to it"): one setter of a plan's elections at a time (decision 0030), so
   * these wait until it's done.
   */
  electionsSet: ReadonlySet<string> = new Set(),
) {
  if (allocation.state !== "ready") return null;
  const m = allocation.new_money;
  if (m.basis !== "catch_up" || m.split.length === 0) return null;
  const label = (key: string) =>
    // "International stocks" reads as "international stocks" mid-sentence; "US stocks" stays.
    (allocation.buckets.find((b) => b.key === key)?.label ?? key).replace(/^[A-Z](?![A-Z])/, (c) =>
      c.toLowerCase(),
    );
  const names = m.split.map((r) => label(r.bucket));
  const steps: ActionStep[] = m.split.map((r) => ({
    text:
      m.split.length === 1
        ? `Put the money you invest from each paycheck into ${label(r.bucket)}${r.buy ? ` (${r.buy.ticker})` : ""}`
        : `Put ${r.percent}% of what you invest from each paycheck into ${label(r.bucket)}${r.buy ? ` (${r.buy.ticker})` : ""}`,
    by: "agent",
    needs_you: SUBMIT,
  }));
  // A workplace plan invests each paycheck by its own election, in its own funds: the same split,
  // in the plan's cheapest fund for each bucket (buckets it has no fund for are left out, and
  // the policy's cap on one bucket's share still holds once they are).
  for (const { facts } of workplace) {
    if (electionsSet.has(facts.plan_name.toLowerCase())) continue;
    // The owner chose to have this plan's paychecks match one of its funds: they copy it, and the
    // target mix is steered with other money.
    const mirror = paycheckMirror(facts);
    if (mirror) {
      if (!("into" in mirror)) continue;
      const now = new Map(facts.paycheck_investments.map((p) => [p.fund, String(p.percent)]));
      const matches =
        mirror.into.length === now.size &&
        mirror.into.every(
          (p) => now.get(p.fund) !== undefined && new Big(now.get(p.fund) ?? 0).eq(p.percent),
        );
      if (!matches) {
        steps.push({
          text: electionStep(
            facts.plan_name,
            `${describeSplit(mirror.into)}, a copy of ${mirror.fund}`,
          ),
          by: "agent",
          needs_you: "Sign-in",
        });
      }
      continue;
    }
    const split = planFundsFor(
      facts.lineup,
      m.split.map((r) => {
        const bucket = allocation.buckets.find((b) => b.key === r.bucket);
        return {
          classes: bucket?.classes ?? [r.bucket],
          share: new Big(r.percent),
          target: bucket?.target ? new Big(bucket.target) : undefined,
        };
      }),
      1,
      m.max_share ? new Big(m.max_share) : undefined,
    );
    const current = new Map(facts.paycheck_investments.map((p) => [p.fund, String(p.percent)]));
    const same =
      split &&
      split.length === current.size &&
      split.every(
        (p) => current.get(p.fund) !== undefined && new Big(current.get(p.fund) ?? 0).eq(p.percent),
      );
    if (split && !same) {
      steps.push({
        text: electionStep(facts.plan_name, describeSplit(split)),
        by: "agent",
        needs_you: "Sign-in",
      });
    }
  }
  steps.push({ text: "Leave everything you already hold as it is", by: "you" });
  return {
    title: "Invest new money toward your target mix",
    rationale: `Each paycheck you invest goes to ${joinWords(names)}, so your mix drifts back to its target with no selling.`,
    category: "securities" as const,
    expectedAnnualValue: null,
    steps,
  };
}

/**
 * When a finding's fix can be done (decision 0006): a detector that knows, like next year's
 * 401(k) percent, which must wait for this year's last payday, says so in `inputs.window`.
 */
export function windowOf(f: Pick<Finding, "inputs">): {
  notBefore: string | null;
  dueBy: string | null;
  waitFor: "calm_markets" | null;
} {
  const i = f.inputs as {
    window?: { not_before?: unknown; due_by?: unknown };
    wait_for?: unknown;
  } | null;
  const w = i?.window;
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  return {
    notBefore: day(w?.not_before),
    dueBy: day(w?.due_by),
    // A sale that leaves money out of the market for days waits for calm markets (decision 0008).
    waitFor: i?.wait_for === "calm_markets" ? "calm_markets" : null,
  };
}

// jsonb doesn't keep key order, so compare canonical forms.
const sameJson = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);

/** How long a finding the data withdrew stays away before its approved action is withdrawn too. */
const RETIRE_AFTER_MS = 24 * 3_600_000;

/** An amount in step text, as `dollars` writes it: "$1,234", "US$1,234", "£1,234", "€1,234". */
const AMOUNT = /[$£€](\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g;
/** Within this share of the approved amount, an amount hasn't really moved. */
const AMOUNT_NOISE = new Big("0.05");
/** More than this share above the approved amount, the owner hasn't approved it. */
const AMOUNT_RAISE = new Big("0.10");

/** The amounts in steps' text, in order. */
const amountsIn = (text: string) =>
  [...text.matchAll(AMOUNT)].map((m) => new Big(m[0].slice(1).replace(/,/g, "")));

/**
 * How the steps the owner approved compare with the steps the data asks for now: the same,
 * `minor` (only amounts moved, none of them up by more than a tenth), or `material` (anything
 * else: a percent, a year, a fund, a product, an account, a step, or much more money). Amounts
 * within a twentieth of the approved ones count as the same.
 */
export function numbersChange(approved: unknown, now: unknown): "same" | "minor" | "material" {
  const before = canonical(approved ?? null);
  const after = canonical(now ?? null);
  if (before === after) return "same";
  const mask = (s: string) => s.replace(AMOUNT, "¤");
  if (mask(before) !== mask(after)) return "material";
  const is = amountsIn(after);
  let moved = false;
  for (const [i, a] of amountsIn(before).entries()) {
    const b = is[i] ?? a;
    if (b.gt(a.times(new Big(1).plus(AMOUNT_RAISE)))) return "material";
    if (b.minus(a).abs().gt(a.times(AMOUNT_NOISE))) moved = true;
  }
  return moved ? "minor" : "same";
}

/** Whether the steps hold the same numbers other than amounts (percents, years, counts). */
function sameNumbers(before: unknown, after: unknown): boolean {
  const numbers = (v: unknown) =>
    canonical(v ?? null)
      .replace(AMOUNT, "")
      .match(/\d+(?:[.,]\d+)*/g)
      ?.join(" ") ?? "";
  return numbers(before) === numbers(after);
}

/** Whether any amount in the steps moved past the noise, or amounts came or went. */
function amountsMoved(before: unknown, after: unknown): boolean {
  const was = amountsIn(canonical(before ?? null));
  const is = amountsIn(canonical(after ?? null));
  if (was.length !== is.length) return true;
  return was.some((a, i) => (is[i] ?? a).minus(a).abs().gt(a.times(AMOUNT_NOISE)));
}

/**
 * Of these approved actions, the ones an agent is part way through (`inHand`), the ones whose
 * last run an agent stopped before doing any step (`stopped`), and those of `inHand` it is still
 * working on or paused to go on with later (`underWay`), from the agents' reports.
 */
async function runsOf(tx: Tx, userId: string, ids: string[]) {
  const inHand = new Set<string>();
  const stopped = new Set<string>();
  const underWay = new Set<string>();
  // Past the start: a step done, or the run paused, handed to the owner or finished.
  const begun = new Set<string>();
  if (!ids.length) return { inHand, stopped, underWay, begun };
  const events = await tx
    .select({
      proposalId: auditEvent.proposalId,
      at: auditEvent.at,
      actor: auditEvent.actor,
      event: auditEvent.event,
      data: auditEvent.data,
    })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        inArray(auditEvent.proposalId, ids),
        inArray(auditEvent.event, [...AGENT_EVENTS, RUN_RESET]),
      ),
    )
    .orderBy(auditEvent.id);
  for (const id of ids) {
    const progress = progressFrom(
      events
        .filter((e) => e.proposalId === id)
        .map((e) => ({
          at: e.at.toISOString(),
          actor: e.actor,
          event: e.event as ProgressEvent["event"],
          data: e.data as ProgressEvent["data"],
        })),
    );
    if (!progress) continue;
    if (progress.status === "stopped" && progress.done.length === 0) stopped.add(id);
    else inHand.add(id);
    if (progress.status === "working" || progress.status === "paused") underWay.add(id);
    if (progress.done.length > 0 || !["working", "stopped"].includes(progress.status)) {
      begun.add(id);
    }
  }
  return { inHand, stopped, underWay, begun };
}

/**
 * Brings the actions in line with the finding ledger, after each detection: an open finding with
 * no action gets a draft; a draft not yet decided follows its finding's latest numbers; a draft
 * gives way to an agent's proposal for the same finding; a finding resolved because it was acted
 * on confirms its actions; one that went away for another reason, or was dismissed, withdraws
 * the actions still waiting. Needs an active policy, which every proposal records.
 */
export async function draftActions(
  db: Db,
  userId: string,
  now = new Date(),
  /** The allocation, when the caller read it: drives the new-money action (investing only). */
  allocation?: AllocationResult,
  /** Recorded workplace plans: the new-money action also sets how their paychecks are invested. */
  workplace: StoredPlan[] = [],
): Promise<DraftResult> {
  const result: DraftResult = { drafted: 0, updated: 0, superseded: 0, confirmed: 0, withdrawn: 0 };
  await db.transaction(async (tx) => {
    const [policy] = await tx
      .select({ id: policyVersion.id, content: policyVersion.content })
      .from(policyVersion)
      .where(eq(policyVersion.userId, userId))
      .orderBy(desc(policyVersion.activatedAt))
      .limit(1);
    const ownPicks = !!policy && picksOwn(parsePolicy(policy.content).policy);
    // Idle cash follows its finding: whether a fund was named is part of what the owner said yes to.
    const namesNoFund = (f: { detector: string; inputs: unknown }) =>
      f.detector === "brokerage_cash"
        ? (f.inputs as BrokerageCashInputs).own_picks === true
        : ownPicks;
    const findings = await tx
      .select()
      .from(misallocation)
      .where(eq(misallocation.userId, userId))
      .for("update");
    const proposals = await tx
      .select({
        id: proposal.id,
        state: proposal.state,
        source: proposal.source,
        findingKey: proposal.findingKey,
        title: proposal.title,
        rationale: proposal.rationale,
        category: proposal.category,
        expectedAnnualValue: proposal.expectedAnnualValue,
        steps: proposal.steps,
        notBefore: proposal.notBefore,
        dueBy: proposal.dueBy,
        waitFor: proposal.waitFor,
        draftedFrom: proposal.draftedFrom,
      })
      .from(proposal)
      .where(and(eq(proposal.userId, userId), isNotNull(proposal.findingKey)))
      .for("update");
    await markAgentFinished(tx, userId, now, proposals);
    // Which approved actions an agent is part way through: those keep what was approved. A run
    // stopped before any step was done doesn't count (an agent that saw different numbers on the
    // site stops there, so Tidysum can redo the action).
    const { inHand, stopped, underWay } = await runsOf(
      tx,
      userId,
      proposals.filter((p) => p.state === "approved").map((p) => p.id),
    );
    const accounts = await tx
      .select({ id: account.id, name: account.name, officialName: account.officialName })
      .from(account)
      .where(eq(account.userId, userId));
    const names = new Map(accounts.map((a) => [a.id, a.name || a.officialName || null]));
    const accountName = (id: string) => names.get(id) ?? null;

    const audit = (event: string, proposalId: string, data: object) =>
      tx.insert(auditEvent).values({
        userId,
        at: now,
        actor: TIDYSUM_SOURCE,
        event: `proposal.${event}`,
        proposalId,
        data,
      });
    const close = async (
      ids: string[],
      state: "confirmed" | "dismissed",
      event: string,
      data: object,
    ) => {
      for (const id of ids) {
        await tx
          .update(proposal)
          .set({ state, decidedAt: now })
          .where(and(eq(proposal.id, id), eq(proposal.userId, userId)));
        await audit(event, id, data);
      }
    };

    for (const f of findings) {
      // A mix off its target is fixed by the new-money action below, which carries its price.
      if (NEW_MONEY_FINDINGS.has(f.detector)) continue;
      const mine = proposals.filter((p) => p.findingKey === f.key);
      const live = mine.filter((p) => (LIVE as readonly string[]).includes(p.state));
      const ref = { misallocation_id: f.id, finding_key: f.key };

      if (f.state === "resolved") {
        // An approved action still waiting for its day or for calm markets, that no agent has
        // started on, wasn't carried out: the finding going away (a sync that missed a holding,
        // say) is no sign it took effect. It stays approved while that could be a blip, then
        // goes like any action whose problem went away, never showing as done.
        const today = now.toISOString().slice(0, 10);
        const stillWaiting = (p: (typeof live)[number]) =>
          p.state === "approved" &&
          !inHand.has(p.id) &&
          ((!!p.notBefore && p.notBefore > today) || !!p.waitFor);
        const settled = !!f.decidedAt && now.getTime() - f.decidedAt.getTime() >= RETIRE_AFTER_MS;
        const unstarted = settled ? live.filter(stillWaiting).map((p) => p.id) : [];
        await close(unstarted, "dismissed", "withdrawn", {
          ...ref,
          finding_state: f.state,
          why: "What it fixes went away before it was carried out, so it no longer applies.",
        });
        result.withdrawn += unstarted.length;
        // Only what the owner approved was acted on. One still waiting for a decision didn't fix
        // anything (they already had the card, say, or did it some other way): it goes, like any
        // action whose problem went away, rather than showing as done.
        // Nor is one confirmed while its agent is still on it or paused to go on later (owner,
        // 2026-12-08: cash moved to the broker read "Confirmed" while investing it, the next step,
        // waited for the deposits to land). It finishes its steps first, then this confirms it.
        const done = live
          .filter(
            (p) =>
              (p.state === "approved" &&
                !stillWaiting(p) &&
                // A spare-cash move is done once the cash left: one approved before its steps
                // stopped investing it must not go on to invest it (decision 0035).
                (!underWay.has(p.id) || f.key === "spare_cash") &&
                // An IRA action part way through (the conversion handed to the owner, say) isn't
                // confirmed by its finding going: only finishing it records the conversion.
                !(f.detector === "roth_ira" && inHand.has(p.id))) ||
              p.state === "done",
          )
          .map((p) => p.id);
        await close(done, "confirmed", "confirmed", {
          ...ref,
          expected_annual_value: new Big(f.annualCost).toFixed(2),
          realized_annual_value: f.realizedAnnualValue
            ? new Big(f.realizedAnnualValue).toFixed(2)
            : null,
        });
        result.confirmed += done.length;
        const undecided = live.filter((p) => p.state === "proposed").map((p) => p.id);
        await close(undecided, "dismissed", "withdrawn", { ...ref, finding_state: f.state });
        result.withdrawn += undecided.length;
        continue;
      }
      if (f.state !== "open") {
        // Withdrawn by the data, or dismissed by the owner: what still waits for a decision goes.
        const waiting = live
          .filter((p) => p.state === "proposed" || p.state === "blocked")
          .map((p) => p.id);
        await close(waiting, "dismissed", "withdrawn", { ...ref, finding_state: f.state });
        result.withdrawn += waiting.length;
        // So does an approved one no agent is carrying out: what it fixes isn't there any more.
        // A finding the data withdrew must stay away a day first, so one that flickers (a balance
        // just under the line for a night) doesn't cost the owner a fresh approval.
        const settled =
          f.state === "dismissed" ||
          (!!f.decidedAt && now.getTime() - f.decidedAt.getTime() >= RETIRE_AFTER_MS);
        const retired = settled
          ? live.filter((p) => p.state === "approved" && !inHand.has(p.id)).map((p) => p.id)
          : [];
        await close(retired, "dismissed", "withdrawn", {
          ...ref,
          finding_state: f.state,
          why: "What it fixes isn't there any more, so the approved action no longer applies.",
        });
        result.withdrawn += retired.length;
        continue;
      }

      const theirs = live.filter((p) => p.source !== TIDYSUM_SOURCE);
      const ours = live.filter((p) => p.source === TIDYSUM_SOURCE);
      if (theirs.length > 0) {
        // An agent's concrete plan replaces the generic one, unless the owner already said yes.
        const replaced = ours.filter((p) => p.state === "proposed").map((p) => p.id);
        await close(replaced, "dismissed", "superseded", {
          ...ref,
          by: theirs.map((p) => p.id),
        });
        result.superseded += replaced.length;
        // What a new card is worth depends on which other card comes first, whoever wrote it up.
        const value = new Big(f.annualCost).toFixed(2);
        for (const p of f.detector === "card_wallet" ? theirs : []) {
          if (p.state === "done" || sameValue(p.expectedAnnualValue, value)) continue;
          await tx
            .update(proposal)
            .set({ expectedAnnualValue: value })
            .where(eq(proposal.id, p.id));
          result.updated++;
        }
        continue;
      }

      const draft = {
        title: f.action,
        rationale: f.summary,
        category: f.category,
        expectedAnnualValue: new Big(f.annualCost).toFixed(2),
        steps: stepsFor(f, accountName, namesNoFund(f)),
        ...windowOf(f),
      };
      const from: DraftedFrom = { action: f.action, inputs: f.inputs, account_ids: f.accountIds };
      if (ours.length === 0) {
        if (!policy) continue;
        const [created] = await tx
          .insert(proposal)
          .values({
            id: randomUUID(),
            userId,
            policyVersionId: policy.id,
            source: TIDYSUM_SOURCE,
            state: "proposed",
            findingKey: f.key,
            validation: { violations: [], warnings: [], numbers: {} },
            createdAt: now,
            ...draft,
            draftedFrom: from,
          })
          .returning({ id: proposal.id });
        if (!created) throw new Error("insert returned nothing");
        await audit("created", created.id, {
          state: "proposed",
          policy_version: policy.id,
          ...ref,
          ...draft,
          evidence: { finding_inputs: f.inputs },
        });
        result.drafted++;
        continue;
      }
      // An approved action follows its finding's latest numbers too (owner, 2026-12-02: "the
      // action items should be refreshed regularly and checked to see whether they still apply
      // or need to be altered"; decision 0014). The owner's yes was for what it said then, so
      // that is redrawn from the finding as it stood (in today's wording: a reworded step in a
      // new version of Tidysum is not a change) and compared with what the data asks for now.
      // Amounts that drifted a little, the price and the days follow quietly; any other change
      // (a different percent, fund, product or step, or much more money) is something they
      // haven't approved, so the action goes back to them rather than an agent carrying out the
      // old one. Not while an agent is part way through it: that run goes on, and the agent
      // checks the numbers against the site each time it starts (AGENT_RULES).
      for (const p of ours.filter((x) => x.state === "approved" && !inHand.has(x.id))) {
        // What the owner approved: redrawn from the finding as it stood then. An action approved
        // before Tidysum kept that has only its own steps; where they hold the same numbers as
        // today's (no amount past the noise, every other number equal), the difference is
        // Tidysum's wording, and today's steps stand for what was approved.
        const legacyWording =
          !p.draftedFrom &&
          !amountsMoved(p.steps ?? [], draft.steps) &&
          sameNumbers(p.steps ?? [], draft.steps);
        const yes = legacyWording
          ? { title: draft.title, steps: draft.steps }
          : p.draftedFrom
            ? {
                title: p.draftedFrom.action,
                steps: stepsFor(
                  {
                    ...f,
                    action: p.draftedFrom.action,
                    inputs: p.draftedFrom.inputs,
                    accountIds: p.draftedFrom.account_ids,
                  },
                  accountName,
                  namesNoFund({ detector: f.detector, inputs: p.draftedFrom.inputs }),
                ),
              }
            : { title: p.title, steps: p.steps ?? [] };
        const change = numbersChange(yes.steps, draft.steps);
        if (change === "material") {
          await tx
            .update(proposal)
            .set({ ...draft, draftedFrom: from, state: "proposed", decidedAt: null })
            .where(eq(proposal.id, p.id));
          await audit("revised", p.id, {
            ...ref,
            why: "The numbers changed after it was approved; it needs the owner's yes again.",
            state: "proposed",
            from_title: p.title,
            to_title: draft.title,
            from_steps: p.steps,
            to_steps: draft.steps,
            evidence: { finding_inputs: f.inputs },
          });
          // A run an agent stopped before doing any step was for the old numbers: once the owner
          // approves the new ones, the next run starts afresh.
          if (stopped.has(p.id)) {
            await tx.insert(auditEvent).values({
              userId,
              at: now,
              actor: TIDYSUM_SOURCE,
              event: RUN_RESET,
              proposalId: p.id,
              data: { finding_key: f.key },
            });
          }
          result.updated++;
          continue;
        }
        // What the card shows: the approved numbers while the data is within a few percent of
        // them (a balance moves a little with every sync, and the steps say "about"), the new
        // ones once they moved further. Shown amounts change only past that noise, so a drifting
        // balance doesn't rewrite the steps every hour.
        const shown =
          change === "same"
            ? yes
            : numbersChange(p.steps ?? [], draft.steps) === "same"
              ? { title: p.title, steps: p.steps ?? [] }
              : { title: draft.title, steps: draft.steps };
        const moved = amountsMoved(p.steps ?? [], shown.steps);
        const days =
          p.notBefore !== draft.notBefore || p.dueBy !== draft.dueBy || p.waitFor !== draft.waitFor;
        const rest = {
          rationale: draft.rationale,
          category: draft.category,
          expectedAnnualValue: draft.expectedAnnualValue,
          notBefore: draft.notBefore,
          dueBy: draft.dueBy,
          waitFor: draft.waitFor,
        };
        // An action approved before Tidysum kept what it was drawn from adopts today's finding,
        // once that matches what was approved.
        const adopt = !p.draftedFrom && change === "same";
        const unchanged =
          p.title === shown.title &&
          sameJson(p.steps, shown.steps) &&
          p.rationale === rest.rationale &&
          p.category === rest.category &&
          sameValue(p.expectedAnnualValue, rest.expectedAnnualValue) &&
          !days &&
          !adopt;
        if (unchanged) continue;
        await tx
          .update(proposal)
          .set({
            ...rest,
            title: shown.title,
            steps: shown.steps,
            ...(adopt && { draftedFrom: from }),
          })
          .where(eq(proposal.id, p.id));
        if (moved || days) {
          await audit("refreshed", p.id, {
            ...ref,
            why: "Its numbers moved a little since it was approved; the approval still covers them.",
            ...(moved && {
              from_title: p.title,
              to_title: shown.title,
              from_steps: p.steps,
              to_steps: shown.steps,
            }),
            ...(days && {
              from_days: { not_before: p.notBefore, due_by: p.dueBy, wait_for: p.waitFor },
              to_days: {
                not_before: draft.notBefore,
                due_by: draft.dueBy,
                wait_for: draft.waitFor,
              },
            }),
          });
          result.updated++;
        }
      }
      // One an agent is part way through keeps its steps and numbers, but its why reads as the
      // finding does now: the same pages show both, and a stale why (an old yearly figure, an
      // older wording) would disagree with them. Words only, so nothing for the owner to approve.
      for (const p of ours.filter((x) => x.state === "approved" && inHand.has(x.id))) {
        // A new card's value follows too: it depends on which other card comes first, not on how
        // far along this one is.
        const value =
          f.detector === "card_wallet" ? draft.expectedAnnualValue : p.expectedAnnualValue;
        if (p.rationale === draft.rationale && sameValue(p.expectedAnnualValue, value)) continue;
        await tx
          .update(proposal)
          .set({ rationale: draft.rationale, expectedAnnualValue: value })
          .where(eq(proposal.id, p.id));
        result.updated++;
      }
      for (const p of ours.filter((x) => x.state === "proposed")) {
        const unchanged =
          p.title === draft.title &&
          p.rationale === draft.rationale &&
          p.category === draft.category &&
          sameValue(p.expectedAnnualValue, draft.expectedAnnualValue) &&
          sameJson(p.steps, draft.steps) &&
          p.notBefore === draft.notBefore &&
          p.dueBy === draft.dueBy &&
          p.waitFor === draft.waitFor;
        // What the owner will be approving is drawn from the finding as it is now.
        if (unchanged && sameJson(p.draftedFrom, from)) continue;
        await tx
          .update(proposal)
          .set({ ...draft, draftedFrom: from })
          .where(eq(proposal.id, p.id));
        if (!unchanged) result.updated++;
      }
    }

    if (!allocation) return;
    // Investing (decision 0005): one action says where new money goes while the mix is under
    // target. It never suggests selling. While the mix is outside its band, the allocation_drift
    // finding prices the drift and the action carries that yearly value.
    const live = proposals.filter(
      (p) => p.findingKey === NEW_MONEY_KEY && (LIVE as readonly string[]).includes(p.state),
    );
    const ref = { finding_key: NEW_MONEY_KEY };
    const electionsSet = new Set(
      proposals.flatMap((p) => {
        const i = p.draftedFrom?.inputs as { plan_name?: unknown; paychecks_too?: unknown } | null;
        return p.state === "approved" &&
          /^(fund_fee|brokerage_window):/.test(p.findingKey ?? "") &&
          i?.paychecks_too === true &&
          typeof i.plan_name === "string"
          ? [i.plan_name.toLowerCase()]
          : [];
      }),
    );
    const drafted = newMoneyDraft(allocation, workplace, electionsSet);
    // What the drift costs (allocation_drift), when the mix is outside its band: the value of
    // steering new money back to the target.
    const drift = findings.find((f) => NEW_MONEY_FINDINGS.has(f.detector) && f.state === "open");
    const draft = drafted && {
      ...drafted,
      expectedAnnualValue: drift ? new Big(drift.annualCost).toFixed(2) : null,
    };
    if (!draft) {
      if (allocation.state === "ready" && !ownPicks) {
        // The mix reached its target: what the owner approved worked.
        const done = live.filter((p) => p.state === "approved" || p.state === "done");
        await close(
          done.map((p) => p.id),
          "confirmed",
          "confirmed",
          { ...ref, basis: allocation.new_money.basis },
        );
        result.confirmed += done.length;
      }
      // An owner who picks their own investments (decision 0043) dropped the target, so an
      // approved split no longer stands either.
      const waiting = live.filter(
        (p) =>
          p.state === "proposed" || p.state === "blocked" || (ownPicks && p.state === "approved"),
      );
      await close(
        waiting.map((p) => p.id),
        "dismissed",
        "withdrawn",
        { ...ref, allocation_state: ownPicks ? "own_picks" : allocation.state },
      );
      result.withdrawn += waiting.length;
      return;
    }
    if (live.length === 0) {
      if (!policy) return;
      // "Don't suggest again" holds for a month; the mix moves slowly.
      const dismissed = proposals
        .filter((p) => p.findingKey === NEW_MONEY_KEY && p.state === "dismissed")
        .map((p) => p.id);
      if (dismissed.length) {
        const since = new Date(now.getTime() - NEW_MONEY_QUIET_DAYS * 86_400_000);
        const [owner] = await tx
          .select({ id: auditEvent.id })
          .from(auditEvent)
          .where(
            and(
              inArray(auditEvent.proposalId, dismissed),
              eq(auditEvent.event, "proposal.dismissed"),
              gte(auditEvent.at, since),
            ),
          )
          .limit(1);
        if (owner) return;
      }
      const [created] = await tx
        .insert(proposal)
        .values({
          id: randomUUID(),
          userId,
          policyVersionId: policy.id,
          source: TIDYSUM_SOURCE,
          state: "proposed",
          findingKey: NEW_MONEY_KEY,
          validation: { violations: [], warnings: [], numbers: {} },
          createdAt: now,
          ...draft,
        })
        .returning({ id: proposal.id });
      if (!created) throw new Error("insert returned nothing");
      await audit("created", created.id, {
        state: "proposed",
        policy_version: policy.id,
        ...ref,
        ...draft,
        evidence: { new_money: allocation.state === "ready" ? allocation.new_money : null },
      });
      result.drafted++;
      return;
    }
    for (const p of live.filter((x) => x.state === "proposed" && x.source === TIDYSUM_SOURCE)) {
      if (
        p.title === draft.title &&
        p.rationale === draft.rationale &&
        sameJson(p.steps, draft.steps) &&
        sameValue(p.expectedAnnualValue, draft.expectedAnnualValue)
      )
        continue;
      await tx.update(proposal).set(draft).where(eq(proposal.id, p.id));
      result.updated++;
    }
    // An approved new-money action is a standing instruction to invest toward the target mix, not
    // a one-off trade: when the split changes (the policy changed, or the mix moved), it follows,
    // with the change in the audit log. Leaving it would keep buying what the owner since dropped.
    for (const p of live.filter((x) => x.state === "approved" && x.source === TIDYSUM_SOURCE)) {
      if (
        p.title === draft.title &&
        p.rationale === draft.rationale &&
        sameJson(p.steps, draft.steps)
      ) {
        // Only the price moved: keep it current without calling it a revision.
        if (!sameValue(p.expectedAnnualValue, draft.expectedAnnualValue)) {
          await tx
            .update(proposal)
            .set({ expectedAnnualValue: draft.expectedAnnualValue })
            .where(eq(proposal.id, p.id));
        }
        continue;
      }
      await tx
        .update(proposal)
        .set({ ...draft, ...(policy && { policyVersionId: policy.id }) })
        .where(eq(proposal.id, p.id));
      await audit("revised", p.id, {
        ...ref,
        why: "The new-money split changed; the approved action follows the target mix.",
        from_steps: p.steps,
        to_steps: draft.steps,
        evidence: { new_money: allocation.state === "ready" ? allocation.new_money : null },
      });
      result.updated++;
    }
  });
  return result;
}

/**
 * An approved action the owner's agent reported finished is done, as if the owner had said so:
 * the agent can only report (it has no write on proposals), so the owner side moves the state.
 * So is one the agent says the owner did themselves (`OWNER_DID`), approved or not.
 */
async function markAgentFinished(
  tx: Tx,
  userId: string,
  now: Date,
  proposals: { id: string; state: string }[],
) {
  const open = await tx
    .select({
      id: proposal.id,
      state: proposal.state,
      findingKey: proposal.findingKey,
      followUpOf: proposal.followUpOf,
      steps: proposal.steps,
    })
    .from(proposal)
    .where(
      and(
        eq(proposal.userId, userId),
        inArray(proposal.state, ["proposed", "blocked", "approved"]),
      ),
    );
  const ids = open.map((p) => p.id);
  if (!ids.length) return;
  const events = await tx
    .select({
      id: auditEvent.id,
      proposalId: auditEvent.proposalId,
      at: auditEvent.at,
      actor: auditEvent.actor,
      event: auditEvent.event,
      data: auditEvent.data,
    })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        inArray(auditEvent.proposalId, ids),
        inArray(auditEvent.event, [...AGENT_EVENTS, RUN_RESET]),
      ),
    )
    .orderBy(auditEvent.id);
  for (const row of open) {
    const mine = events.filter((e) => e.proposalId === row.id);
    const ownerDid = mine.find((e) => e.event === OWNER_DID);
    const progress =
      row.state === "approved"
        ? progressFrom(
            mine.map((e) => ({
              at: e.at.toISOString(),
              actor: e.actor,
              event: e.event as ProgressEvent["event"],
              data: e.data as ProgressEvent["data"],
            })),
          )
        : null;
    if (progress) await recordIraContribution(tx, userId, row, progress.done, now);
    let done: { actor: string; note: string | null; data: object };
    if (ownerDid) {
      const note = (ownerDid.data as ProgressEvent["data"]).note ?? null;
      done = { actor: ownerDid.actor, note, data: { by_owner: true, note } };
    } else if (progress?.status === "finished") {
      done = {
        actor: progress.agent,
        note: progress.note,
        data: { by_agent: true, note: progress.note },
      };
    } else continue;
    // Another pass may have got here first (the page settles on load, the loop after a sync).
    const moved = await tx
      .update(proposal)
      .set({ state: "done", decidedAt: now })
      .where(and(eq(proposal.id, row.id), eq(proposal.state, row.state)))
      .returning({ id: proposal.id });
    if (!moved.length) continue;
    await tx.insert(auditEvent).values({
      userId,
      at: now,
      actor: done.actor,
      event: "proposal.done",
      proposalId: row.id,
      data: done.data,
    });
    for (const p of proposals) if (p.id === row.id) p.state = "done";
    await recordIraAction(tx, userId, row, now);
    if (row.followUpOf) await confirmFollowed(tx, userId, row.followUpOf, row.id, done.note, now);
  }
}

/**
 * A change no sync can see, like a 401(k) election, is confirmed by its follow-up check
 * (decision 0006): once the agent finishes the check, and fixes what it found, the action it
 * checked is confirmed.
 */
async function confirmFollowed(
  tx: Tx,
  userId: string,
  followed: string,
  by: string,
  note: string | null,
  now: Date,
) {
  const confirmed = await tx
    .update(proposal)
    .set({ state: "confirmed", decidedAt: now })
    .where(
      and(
        eq(proposal.id, followed),
        eq(proposal.userId, userId),
        inArray(proposal.state, ["approved", "done"]),
      ),
    )
    .returning({ id: proposal.id });
  if (!confirmed.length) return;
  await tx.insert(auditEvent).values({
    userId,
    at: now,
    actor: TIDYSUM_SOURCE,
    event: "proposal.confirmed",
    proposalId: followed,
    data: { by_follow_up: by, note },
  });
}

/**
 * Marks done what the owner's agent finished, at once rather than on the next sync: the agent
 * can only report, so the owner side moves the state. Cheap; the Actions page calls it on load.
 */
export async function settleFinished(db: Db, userId: string, now = new Date()): Promise<void> {
  await db.transaction(async (tx) => markAgentFinished(tx, userId, now, []));
}

/** The contribution an IRA action's agent reported done before finishing it, when recorded. */
async function recordedContribution(tx: Tx, userId: string, proposalId: string) {
  const rows = await tx
    .select({ data: auditEvent.data })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        eq(auditEvent.proposalId, proposalId),
        eq(auditEvent.event, "ira.recorded"),
      ),
    );
  return (
    rows
      .map(
        (r) => r.data as { part?: string; tax_year?: number; traditional?: string; roth?: string },
      )
      .find((d) => d.part === "contribution") ?? null
  );
}

/**
 * A backdoor Roth's contribution, recorded the day its agent reports the contribution step done
 * rather than when the whole action finishes: until then the money sitting in the traditional
 * IRA reads as pre-tax money to roll into the 401(k), not money on its way to the Roth, and the
 * finding can't say what's left is the conversion (owner, 2026-12-10). Once per action.
 */
async function recordIraContribution(
  tx: Tx,
  userId: string,
  row: { id: string; findingKey: string | null; steps: ActionStep[] | null },
  done: number[],
  now: Date,
) {
  if (!row.findingKey?.startsWith("roth_ira:")) return;
  const index = (row.steps ?? []).findIndex((x) => /^Contribute\b/.test(x.text));
  if (index < 0 || !done.includes(index + 1)) return;
  if (await recordedContribution(tx, userId, row.id)) return;
  const [finding] = await tx
    .select({ inputs: misallocation.inputs })
    .from(misallocation)
    .where(and(eq(misallocation.userId, userId), eq(misallocation.key, row.findingKey)));
  const i = asWritten((finding?.inputs ?? {}) as Partial<RothIraInputs>, row.steps);
  if (i.kind !== "contribute" || !i.tax_year) return;
  // What the step said as last shown is what was put in.
  const shown = amountsIn(row.steps?.[index]?.text ?? "")[0];
  const amount = shown?.gt(0) ? shown.toFixed() : i.amount;
  if (!amount) return;
  const add = i.route === "direct" ? { roth: amount } : { traditional: amount };
  await addToIraYear(tx, userId, i.tax_year, add, now.toISOString().slice(0, 10));
  await tx.insert(auditEvent).values({
    userId,
    at: now,
    actor: TIDYSUM_SOURCE,
    event: "ira.recorded",
    proposalId: row.id,
    data: { finding_key: row.findingKey, tax_year: i.tax_year, ...add, part: "contribution" },
  });
}

/**
 * Plaid doesn't say which tax year an IRA contribution counts for, so a finished IRA action is
 * what records it: the next detection then sees the year's room used and confirms the action.
 * A contribution recorded when its step was done isn't added again: only its conversion is.
 */
async function recordIraAction(
  tx: Tx,
  userId: string,
  row: { id: string; findingKey: string | null; steps: ActionStep[] | null },
  now: Date,
) {
  const { id: proposalId, findingKey: key } = row;
  if (!key?.startsWith("roth_ira:")) return;
  const early = await recordedContribution(tx, userId, proposalId);
  if (early) {
    if (!early.tax_year || !early.traditional) return;
    const add = { converted: early.traditional };
    await addToIraYear(tx, userId, early.tax_year, add, now.toISOString().slice(0, 10));
    await tx.insert(auditEvent).values({
      userId,
      at: now,
      actor: TIDYSUM_SOURCE,
      event: "ira.recorded",
      proposalId,
      data: { finding_key: key, tax_year: early.tax_year, ...add },
    });
    return;
  }
  const [finding] = await tx
    .select({ inputs: misallocation.inputs })
    .from(misallocation)
    .where(and(eq(misallocation.userId, userId), eq(misallocation.key, key)));
  const r = finding
    ? recordedBy(asWritten(finding.inputs as Partial<RothIraInputs>, row.steps))
    : null;
  if (!r) return;
  await addToIraYear(tx, userId, r.year, r.add, now.toISOString().slice(0, 10));
  await tx.insert(auditEvent).values({
    userId,
    at: now,
    actor: TIDYSUM_SOURCE,
    event: "ira.recorded",
    proposalId,
    data: { finding_key: key, tax_year: r.year, ...r.add },
  });
}

/** What a sale would leave behind that isn't worth keeping: one leaving less sells it all. */
const SCRAP = "10";

/** A part of a bank's account label that is only its number: "****5501 (Margin)", "x1234", "12345678". */
const MASK_PART = /^(?:[*x•.…]+\s*\d{2,}|[*•.…]+|\d{4,})(?:\s*\(.+\))?$/i;
/** Words that say what an account is, so a part holding one isn't a person's name. */
const ACCOUNT_WORD =
  /\b(?:account|acct|checking|savings?|brokerage|ira|roth|401|403|457|hsa|card|credit|individual|joint|trust|tod|margin|cash|money|plan|fund|retirement|investing|invest|self-directed|rewards?|spending|deposit|bank|premier|plus|select)\b/i;
/** A first part like "Jane Doe" or "JANE Q DOE": two or three name words, nothing about an account. */
const personName = (p: string) =>
  /^[A-Z][A-Za-z'.-]*(?:\s+[A-Z][A-Za-z'.-]*){1,2}$/.test(p) && !ACCOUNT_WORD.test(p);
/** Words in a bank's name that don't tell banks apart. */
const BANK_FILLER = new Set(
  "the bank of national financial group investments investment inc llc corp corporation co na n.a. credit union services securities company".split(
    " ",
  ),
);

/**
 * "Vanguard Brokerage Account ending 5501" for "Jane Doe - Brokerage Account - ****5501 (Margin)":
 * an account as a person names it. Banks often put the owner's own name first and the
 * mask last; those go, the rest stays, with the bank in front unless the name already says it and
 * the last digits from the account's mask.
 */
export function plainAccount(
  name: string,
  mask?: string | null,
  institution?: string | null,
): string {
  let parts = name
    .split(/\s+-\s+/)
    .map((p) => p.trim())
    .filter((p) => p && !MASK_PART.test(p));
  if (parts.length > 1 && parts[0] && personName(parts[0])) parts = parts.slice(1);
  const own = parts.join(" ") || name.trim();
  // "Principal Financial Group - Participant Logon": the login page's name isn't the bank's.
  const bankWords =
    (institution ?? "")
      .split(/\s+-\s+/)[0]
      ?.trim()
      .split(/\s+/) ?? [];
  const filler = (w: string | undefined) => !!w && BANK_FILLER.has(w.toLowerCase());
  // "Principal Financial Group" -> "Principal", "The Huntington National Bank" -> "Huntington";
  // "Bank of America" stays whole.
  const short = bankWords.filter(Boolean);
  if (short.length > 1 && short[0]?.toLowerCase() === "the") short.shift();
  while (short.length > 1 && filler(short.at(-1))) short.pop();
  const bank = short.join(" ");
  const ownWords = new Set(own.toLowerCase().split(/[^a-z0-9&]+/));
  const said = short.some((w) => !filler(w) && ownWords.has(w.toLowerCase()));
  const named = bank && !said ? `${bank} ${own}` : own;
  const digits = mask?.replace(/\D/g, "").slice(-4);
  const shown = digits && new RegExp(`(?:[*x•.…]|ending\\s)\\s*\\d*${digits}\\b`, "i").test(named);
  return digits && !shown ? `${named} ending ${digits}` : named;
}

/** Steps for an agent's proposal, from its structured actions. */
function stepsFromActions(actions: ActionRow[]): ActionStep[] {
  return actions.map((a) => {
    if (a.kind === "trade") {
      const side = a.side === "sell" ? "Sell" : "Buy";
      const where = a.from_account
        ? ` in ${plainAccount(a.from_account, a.from_mask, a.from_institution)}`
        : "";
      const money = (s: string) => dollars(s, a.currency ?? undefined);
      // A sale of the whole position says so, at today's value: prices move after it's written.
      // One written before sell_all existed counts too when it asks for at least what the
      // position is worth now, or would leave only a scrap.
      const held = a.side === "sell" && a.held && new Big(a.held).gt(0) ? new Big(a.held) : null;
      const all = a.side === "sell" && (a.sell_all || held?.minus(a.amount).lt(SCRAP));
      if (all) {
        return {
          text: `Sell all shares of ${a.symbol}${where}${held ? ` (about ${money(held.toFixed(2))} today)` : ""}`,
          by: "agent",
          needs_you: SUBMIT,
          ...(held ? { amount: held.toFixed(2) } : {}),
        };
      }
      return {
        text: `${side} ${money(a.amount)} of ${a.symbol}${where}`,
        by: "agent",
        needs_you: SUBMIT,
        amount: a.amount,
      };
    }
    const verb = a.kind === "payment" ? "Pay" : "Move";
    const from = a.from_account
      ? plainAccount(a.from_account, a.from_mask, a.from_institution)
      : "an account";
    const to = a.to_account
      ? plainAccount(a.to_account, a.to_mask, a.to_institution)
      : "an account";
    return {
      text: `${verb} ${dollars(a.amount, a.currency ?? undefined)} from ${from} to ${to}`,
      by: "agent",
      needs_you: "Two-factor code",
      amount: a.amount,
    };
  });
}

interface ActionRow {
  seq: number;
  kind: "transfer" | "payment" | "trade";
  from_account_id: string | null;
  from_account: string | null;
  to_account_id: string | null;
  to_account: string | null;
  side: "buy" | "sell" | null;
  symbol: string | null;
  amount: string;
  /** The currency of the account the money leaves (or else arrives in). */
  currency: string | null;
  /** A sale of the whole position (create_proposal sell_all). */
  sell_all?: boolean;
  /** A sale: what the position is worth at the latest sync, or null when it isn't held. */
  held?: string | null;
  /** The accounts' last digits and banks, so steps can name them the way people do. */
  from_mask?: string | null;
  from_institution?: string | null;
  to_mask?: string | null;
  to_institution?: string | null;
}

export interface Action {
  id: string;
  title: string;
  rationale: string;
  state: (typeof proposal.$inferSelect)["state"];
  category: string;
  expected_annual_value: string | null;
  finding_key: string | null;
  source: string;
  validation: { violations: string[]; warnings: string[] };
  steps: ActionStep[];
  snoozed_until: string | null;
  /** Scheduled (decision 0006): not to be carried out before this day. */
  not_before: string | null;
  /** The last day it still does its job. */
  due_by: string | null;
  /** The action this one is a follow-up check of; finishing it confirms that one. */
  follow_up_of: string | null;
  /** A condition it waits for besides its days (decision 0008). */
  wait_for: "calm_markets" | null;
  /** For an action waiting for calm markets: the VIX reading it waits on. */
  market: Calm | null;
  /**
   * The day it waits for: `not_before`, or a later day the owner's agent paused it until (an
   * invite still to come, a paycheck still to land). Null when it waits for no day.
   */
  starts_on: string | null;
  /**
   * What happens next, in a few words: what the agent paused it for, or the first step not done
   * yet. The Actions page leads with it while the action waits or is part done. Null when every
   * step is done.
   */
  next_step: string | null;
  /**
   * What its card leads with instead of its title, when that's the next step (owner,
   * 2026-11-20: a scheduled "Checking earns nothing" didn't say the day's job was to
   * check the paycheck landed): a paused action's next step; for any approved action with steps
   * done, its next step, since its title names work partly behind it; and for one about a finding
   * that waits for a day, its next step when it fits in a headline; for a finished one whose
   * agent did something other than its title says, what it did (`done_as`). The title then goes
   * underneath. Null to lead with the title, as for an untouched action with its own title, which
   * already says what to do. Every page that names an action names it this way.
   */
  headline: string | null;
  /** Where it stands against those days, today: see `timingOf`. Null when it has neither. */
  timing: Timing | null;
  /**
   * The owner approved it on its last day or later (they still want it done), so its agent gets
   * it even once it's overdue: see `approvedLate`.
   */
  approved_late: boolean;
  /** Its place in the owner's own order (action_order), or null when they haven't placed it. */
  position: number | null;
  /** When it was put there. */
  placed_at?: string | Date | null;
  created_at: string;
  decided_at: string | null;
  actions: ActionRow[];
  /** The owner's agent's progress on it, once one has started it (decision 0005). */
  progress: ActionProgress | null;
  /**
   * When Tidysum last sent it back to the owner because its numbers changed after they approved
   * it (`proposal.revised`), or null.
   */
  revised_at: string | null;
  /**
   * The last change to what it does since it was suggested: its agent revised it (with why), or
   * Tidysum took off a sale of something no longer held. `settled` once its agent has gone over
   * its words since. Null when it stands as first written.
   */
  change?: {
    id: number;
    at: string;
    actor: string;
    kind: "revised" | "sale_dropped";
    note: string | null;
    settled: boolean;
  } | null;
  /**
   * The latest the owner and their agent said about it in their chat (decision 0046), while it's
   * open: the owner's own words, and where the agent says it stands. Approves nothing.
   */
  said?: ActionSaid;
  /** Who carries it out once approved: see `carriedBy`. */
  carried_by: CarriedBy;
  /** The agent's reports, as stored; `progress` is what they add up to. */
  agent_events?: ProgressEvent[] | null;
  /**
   * For a finished action: how the owner knows it took effect, or what will tell them and when.
   * Null while it isn't finished. See `confirmOf`.
   */
  confirm: Confirm | null;
  /** For a finished action: what was said when it was marked done, and by whom. */
  done_note?: string | null;
  done_by?: "agent" | "owner" | null;
  /** Both as stored: `shape` spreads them into the two above. */
  done?: { note: string | null; by: "agent" | "owner" } | null;
  /** A pending follow-up check of this action: the day it is due, or null for no set day. */
  check_on?: string | null;
  has_check?: boolean;
  /** It was confirmed by its follow-up check rather than by a sync. */
  checked?: boolean;
  /** The ledger row this action fixes, when it fixes one. */
  finding: {
    id: string;
    key: string;
    detector: string;
    summary: string;
    action: string;
    annual_cost: string;
    account_ids: string[];
    product_id: string | null;
    inputs: Record<string, unknown>;
    state: string;
    realized_annual_value: string | null;
    realized_basis: string | null;
    first_seen_at: string;
  } | null;
}

const ACTION_SELECT = `
  select p.id, p.title, p.rationale, p.state, p.category,
    p.expected_annual_value::numeric(19,2)::text as expected_annual_value, p.finding_key,
    p.source, p.validation, p.steps, p.snoozed_until::text as snoozed_until,
    p.not_before::text as not_before, p.due_by::text as due_by, p.follow_up_of, p.wait_for,
    p.created_at, p.decided_at,
    (select max(r.at) from audit_event r
      where r.proposal_id = p.id and r.event = 'proposal.revised') as revised_at,
    (select json_build_object('id', c.id, 'at', c.at, 'actor', c.actor,
        'kind', split_part(c.event, '.', 2), 'note', c.data ->> 'note',
        'settled', c.event = 'suggestion.revised' or exists (select 1 from audit_event w
          where w.proposal_id = p.id and w.event = 'action.reworded' and w.id > c.id))
      from audit_event c
      where c.proposal_id = p.id and c.event in ('suggestion.revised', 'suggestion.sale_dropped')
      order by c.id desc limit 1) as change,
    (select o.position from action_order o
      where o.user_id = p.user_id and o.key = coalesce(p.finding_key, p.id::text)) as position,
    (select o.set_at from action_order o
      where o.user_id = p.user_id and o.key = coalesce(p.finding_key, p.id::text)) as placed_at,
    coalesce((
      select json_agg(json_build_object(
        'seq', a.seq, 'kind', a.kind, 'from_account_id', a.from_account_id,
        'from_account', fa.name, 'to_account_id', a.to_account_id, 'to_account', ta.name,
        'from_mask', fa.mask, 'from_institution', fi.institution_name,
        'to_mask', ta.mask, 'to_institution', ti.institution_name,
        'side', a.side, 'symbol', a.symbol, 'amount', a.amount::text,
        'currency', coalesce(fa.currency, ta.currency), 'sell_all', a.sell_all,
        -- A sale's position as the latest sync values it: its steps say what selling it means now.
        'held', case when a.kind = 'trade' and a.side = 'sell' then (
          select sum(h.institution_value)::numeric(19,2)::text from holding h
            join security s on s.id = h.security_id
           where h.account_id = coalesce(a.from_account_id, a.to_account_id)
             and upper(s.ticker_symbol) = upper(a.symbol)) end) order by a.seq)
      from proposal_action a
      left join account fa on fa.id = a.from_account_id
      left join account ta on ta.id = a.to_account_id
      left join item fi on fi.id = fa.item_id
      left join item ti on ti.id = ta.item_id
      where a.proposal_id = p.id
    ), '[]') as actions,
    (select json_build_object(
        'id', m.id, 'key', m.key, 'detector', m.detector, 'summary', m.summary,
        'action', m.action, 'annual_cost', m.annual_cost::numeric(19,2)::text,
        'account_ids', m.account_ids, 'product_id', m.product_id,
        -- A finished action reads as it was done: the finding's numbers as last seen before it
        -- was marked done or confirmed, not today's (two 401(k) raises a month apart would both
        -- show the current rate).
        'inputs', case when p.state in ('done', 'confirmed') then coalesce(
          (select e.data -> 'inputs' from audit_event e
            where e.user_id = p.user_id and e.data ->> 'key' = p.finding_key
              and e.event in ('misallocation.found', 'misallocation.changed',
                'misallocation.reopened')
              and e.data ? 'inputs' and e.at <= p.decided_at
            order by e.at desc limit 1),
          p.drafted_from -> 'inputs', m.inputs) else m.inputs end,
        'state', m.state,
        'realized_annual_value', m.realized_annual_value::numeric(19,2)::text,
        'realized_basis', m.realized_basis, 'first_seen_at', m.first_seen_at)
      from misallocation m where m.key = p.finding_key) as finding,
    (select json_agg(json_build_object(
        'at', e.at, 'actor', e.actor, 'event', e.event, 'data', e.data) order by e.id)
      from audit_event e
      where e.proposal_id = p.id and e.event like 'action.%') as agent_events,
    -- A finished action: what was said when it was marked done, and whether a check confirmed it.
    (select json_build_object('note', e.data ->> 'note',
        'by', case when e.data ? 'by_agent' then 'agent' else 'owner' end)
      from audit_event e
      where p.state in ('done', 'confirmed') and e.proposal_id = p.id
        and e.event = 'proposal.done'
      order by e.id desc limit 1) as done,
    exists (select 1 from audit_event e
      where p.state = 'confirmed' and e.proposal_id = p.id
        and e.event = 'proposal.confirmed' and e.data ? 'by_follow_up') as checked,
    exists (select 1 from proposal c
      where p.state = 'done' and c.user_id = p.user_id and c.follow_up_of = p.id
        and c.state in ('proposed', 'blocked', 'approved')) as has_check,
    (select min(c.not_before)::text from proposal c
      where p.state = 'done' and c.user_id = p.user_id and c.follow_up_of = p.id
        and c.state in ('proposed', 'blocked', 'approved')) as check_on
  from proposal p`;

export type CarriedBy = "agent" | "tidysum" | "owner";

/**
 * Retirement account elections: the 401(k) contribution rate and which plan funds it holds, set
 * on the plan's own site (owner, 2026-11-13), and an IRA contribution and its Roth conversion
 * (owner, 2026-11-14). No order to buy or sell is placed, so the owner's agent may do them once
 * approved. Emptying the 401(k)'s brokerage window (owner, 2026-11-16) sells its mutual funds, but
 * only to move the money back into the same plan with the same mix: like a plan exchange, it
 * picks no price and owes no tax, so it counts as one.
 */
const PLAN_ELECTIONS = new Set(["retirement_rate", "fund_fee", "brokerage_window", "roth_ira"]);

/**
 * Who carries out an approved action (decision 0005): anything with steps for an agent goes to
 * the owner's agent, trades and other investing included (owner, 2026-11-19): the agent fills in
 * the order in the owner's browser up to the broker's or plan's review screen, and the owner
 * presses Submit. Investing with no steps for an agent waits for Tidysum's own executor (Phase 4),
 * and the rest is the owner's alone. The MCP tools refuse agents anything this doesn't give them.
 */
export function carriedBy(
  a: Pick<Action, "category" | "actions" | "steps"> & {
    finding?: { detector: string } | null;
    finding_key?: string | null;
  },
): CarriedBy {
  const forAgent = a.steps.some((s) => s.by === "agent");
  // A scheduled action can be about a finding that isn't (or isn't yet) in the ledger, like next
  // year's 401(k) percent: its key still names the detector.
  const detector = a.finding?.detector ?? a.finding_key?.split(":")[0];
  const election = !!detector && PLAN_ELECTIONS.has(detector);
  const investing =
    a.actions.some((x) => x.kind === "trade") || (a.category === "securities" && !election);
  if (investing && !forAgent) return "tidysum";
  return forAgent ? "agent" : "owner";
}

export type Timing = "scheduled" | "waiting" | "due" | "overdue";

/**
 * Where an action stands against its days (decision 0006) and what it waits for (decision
 * 0008): `scheduled` before its first day, `waiting` while markets aren't calm for one that waits
 * for them, `overdue` after its last day, `due` in between. Null for an action with neither day
 * nor condition.
 */
export function timingOf(
  a: {
    not_before: string | null;
    due_by: string | null;
    wait_for?: string | null;
    /** A later first day: the day a paused action goes on (see `startsOn`). */
    starts_on?: string | null;
  },
  today: string,
  calm?: Pick<Calm, "calm"> | null,
): Timing | null {
  const first = a.starts_on ?? a.not_before;
  if (!first && !a.due_by && !a.wait_for) return null;
  if (first && first > today) return "scheduled";
  if (a.wait_for === "calm_markets" && !calm?.calm) return "waiting";
  if (a.due_by && a.due_by < today) return "overdue";
  return "due";
}

/** A day as the owner's computer reads it, YYYY-MM-DD: the agent's hours are local. */
export function localDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Whether the owner approved an action on its last day or after it. The page showed them the day
 * had come or gone, so their yes means "do it anyway": the day no longer keeps it from their
 * agent, which first checks that it still does its job.
 */
export function approvedLate(a: Pick<Action, "state" | "due_by" | "decided_at">): boolean {
  return (
    a.state === "approved" &&
    !!a.due_by &&
    !!a.decided_at &&
    localDay(new Date(a.decided_at)) >= a.due_by
  );
}

/** What an agent handed an overdue action is told first. Null for one still in its days. */
export function pastLastDay(a: Pick<Action, "timing" | "due_by">): string | null {
  if (a.timing !== "overdue") return null;
  return (
    `Its last day was ${a.due_by}. Before anything else, check that doing it now still does its ` +
    "job (the reason it gives, a tax year, an offer's own deadline). If it does, carry it out. If " +
    "it doesn't, do nothing and call stop_action with why."
  );
}

/** The first day an action may go on: its own, or the later day its agent paused it until. */
export function startsOn(
  notBefore: string | null,
  progress: Pick<ActionProgress, "status" | "paused"> | null,
): string | null {
  const until = progress?.status === "paused" ? (progress.paused?.until ?? null) : null;
  if (!until) return notBefore;
  return !notBefore || until > notBefore ? until : notBefore;
}

/**
 * A step in a few words, for a headline: its first sentence, cut at a word under about 80
 * characters. "Check that a paycheck has landed in Savings" from a step that goes on
 * to say what to do if it hasn't.
 */
export function stepHeadline(text: string): string {
  const clean = firstSentence(text);
  if (clean.length <= HEADLINE_MAX) return clean;
  return `${clean.slice(0, HEADLINE_MAX).replace(/[\s,;:(]+\S*$/, "")}…`;
}

const HEADLINE_MAX = 80;

function firstSentence(text: string): string {
  const first = text.trim().split(/(?<=[a-z0-9)])[.;]\s+(?=[A-Z])/)[0] ?? text;
  return first.replace(/[.;:,\s]+$/, "");
}

/** What a card leads with instead of its title: see `Action.headline`. */
export function headlineOf(
  a: Pick<Action, "state" | "steps" | "timing"> & {
    progress:
      | (Pick<ActionProgress, "status" | "paused" | "done"> &
          Partial<Pick<ActionProgress, "done_as">>)
      | null;
    finding: unknown;
  },
): string | null {
  const p = a.progress;
  if (p?.status === "paused" && p.paused?.next) return p.paused.next;
  // Done, and its agent did something other than the title says: what was done. Not while it is
  // still approved: a list of what's open would read it as a step to take.
  if (p?.status === "finished" && p.done_as && a.state !== "approved") return p.done_as;
  if (a.state !== "approved" || p?.status === "finished") return null;
  const open = a.steps.findIndex((_, i) => !p?.done.includes(i + 1));
  const step = a.steps[open];
  if (!step) return null;
  // Part done: its title, its own or its finding's, names work that's behind it now (the owner,
  // 2026-12-04, on a Cash chip still saying "Switch bills to SoFi" after the bills had moved).
  // The whole first sentence, never one cut off mid-name (owner, 2026-12-16): a long one wraps.
  const line = firstSentence(step.text);
  if (p?.done.length) return line;
  if (!a.finding || (a.timing !== "scheduled" && a.timing !== "waiting")) return null;
  return line.length <= HEADLINE_MAX ? line : null;
}

/** What happens next on an action: what its agent paused it for, or its first open step. */
export function nextStep(
  steps: ActionStep[],
  progress: Pick<ActionProgress, "status" | "paused" | "done"> | null,
): string | null {
  if (progress?.status === "finished") return null;
  if (progress?.status === "paused" && progress.paused?.next) return progress.paused.next;
  const open = steps.findIndex((_, i) => !progress?.done.includes(i + 1));
  const step = steps[open];
  return step ? stepHeadline(step.text) : null;
}

/**
 * How a finished action stands (owner, 2026-12-08: "are we still waiting for a sync to confirm
 * it? is it done? why is it in done?"). Every finished action is done; this says how the owner
 * knows it took effect, or what will tell them and when:
 * - `seen`: their accounts showed it (its finding went away, the charge came from the new
 *   account, the mix reached its target).
 * - `checked`: its follow-up check found it done (a 401(k) election no sync can see).
 * - `check`: done, and a follow-up check is coming, on `on` when it has a day.
 * - `sync`: done, and the data that shows it hasn't come in yet: the next syncs confirm it.
 * - `final`: done, and nothing in the data can show it (a step at a site that isn't linked, or
 *   the action was itself a check), so there is nothing more to wait for.
 */
export type Confirm =
  | { kind: "seen" | "checked" | "sync" | "final" }
  | { kind: "check"; on: string | null };

/** A done action's finding_key that a sync can still confirm, though no ledger row backs it. */
const CONFIRMED_BY_DATA = [NEW_MONEY_KEY, `${SWITCH_PREFIX}:`];

export function confirmOf(
  a: Pick<
    Action,
    "state" | "follow_up_of" | "finding_key" | "has_check" | "check_on" | "checked"
  > & {
    finding: { state: string } | null;
  },
): Confirm | null {
  if (a.state === "confirmed") return { kind: a.checked ? "checked" : "seen" };
  if (a.state !== "done") return null;
  // A check is finished once it's done: nothing checks the check.
  if (a.follow_up_of) return { kind: "final" };
  if (a.has_check) return { kind: "check", on: a.check_on ?? null };
  const key = a.finding_key ?? "";
  // While its finding is still found (or just went away, for the next pass to confirm), the data
  // will show the change. A finding withdrawn or dismissed since, or none, never confirms it.
  if (a.finding && (a.finding.state === "open" || a.finding.state === "resolved")) {
    return { kind: "sync" };
  }
  if (CONFIRMED_BY_DATA.some((k) => key === k || (k.endsWith(":") && key.startsWith(k)))) {
    return { kind: "sync" };
  }
  return { kind: "final" };
}

/** A decimal string as a Big, or null when it isn't one. */
const decimalOf = (s: unknown) => {
  try {
    return typeof s === "string" || typeof s === "number" ? new Big(s) : null;
  } catch {
    return null;
  }
};

/**
 * The account a paused backdoor Roth waits on, and how much has to show in it: the conversion
 * goes on once the contribution, and the brokerage's match with it, has landed in the
 * traditional IRA (the step says to convert once the match arrives). Null for any other action,
 * one not paused after its contribution step was done, or one without the numbers to tell.
 */
export function landingWatch(
  row: Pick<Action, "state" | "finding_key" | "steps" | "finding">,
  progress: Pick<ActionProgress, "status" | "paused" | "done"> | null,
): { account_id: string; at_least: Big; since: string } | null {
  if (row.state !== "approved" || !row.finding_key?.startsWith("roth_ira:")) return null;
  if (progress?.status !== "paused" || !progress.paused) return null;
  const i = (row.finding?.inputs ?? {}) as Partial<RothIraInputs>;
  if (i.route === "direct") return null;
  const id = i.traditional_account?.id;
  const amount = decimalOf(i.amount);
  if (!id || !amount?.gt(0)) return null;
  // Paused on the conversion, with the contribution reported done and the conversion not: a
  // pause on a later step (the December 31 check) waits for its own day.
  const steps = row.steps ?? [];
  const contribute = steps.findIndex((x) => /^Contribute\b/.test(x.text)) + 1;
  const convert = steps.findIndex((x, n) => n >= contribute && /\bconvert\b/i.test(x.text)) + 1;
  if (!contribute || !convert || !progress.done.includes(contribute)) return null;
  if (progress.paused.step !== convert || progress.done.includes(convert)) return null;
  // Everything put in, and the match on it: a conversion before the match lands leaves the match
  // behind as pre-tax money on December 31.
  const putIn = i.kind === "convert" ? (decimalOf(i.put_in) ?? amount) : amount;
  const match = decimalOf(i.kind === "convert" ? i.match_expected : i.match?.amount);
  return {
    account_id: id,
    at_least: match?.gt(0) ? putIn.plus(match) : putIn,
    since: progress.paused.at,
  };
}

/**
 * The highest balances, since each pause, of the accounts paused backdoor Roths wait on: a pause
 * whose money has landed is over that day, whatever day the agent guessed (owner, 2026-12-10: the
 * contribution landed and nothing said to convert it until the paused day). Any balance since the
 * pause counts, not only the latest: money converted before the action is next read has still
 * landed, and the action has to come back for its conversion to be reported. Returns the ids of
 * those actions.
 */
async function landedIds(db: AgentDb, rows: Action[]): Promise<Set<string>> {
  const watches = rows.flatMap((r) => {
    const w = landingWatch(r, progressFrom(r.agent_events));
    return w ? [{ id: r.id, ...w }] : [];
  });
  if (!watches.length) return new Set();
  const { rows: highs } = await db.query<{ id: string; high: string | null }>(
    `select w.id, max(b.current)::text as high
       from unnest($1::uuid[], $2::uuid[], $3::timestamptz[]) as w(id, account_id, since)
       join balance_snapshot b on b.account_id = w.account_id and b.as_of >= w.since
      group by w.id`,
    [watches.map((w) => w.id), watches.map((w) => w.account_id), watches.map((w) => w.since)],
  );
  const high = new Map(highs.map((h) => [h.id, decimalOf(h.high)]));
  // A cent short is a rounding of the match, not money still on its way.
  return new Set(
    watches.filter((w) => high.get(w.id)?.gte(w.at_least.minus("1"))).map((w) => w.id),
  );
}

/**
 * A run that never finished on an action that is over (a spare-cash move confirmed while its run
 * waited to invest the cash, decision 0035): it ends with the action. Nothing goes on, and no
 * step it was paused for or waiting on reads as what happens next (owner, 2026-12-17: a Done row
 * led with "Check the deposits landed, then invest").
 */
export function endedWith(
  state: Action["state"],
  progress: ActionProgress | null,
): ActionProgress | null {
  if (!progress || progress.status === "finished" || progress.status === "stopped") return progress;
  if (isOpen(state)) return progress;
  // Its note said what it waited for: nothing waits now.
  return { ...progress, status: "stopped", paused: null, your_turn: null, note: null };
}

const isOpen = (state: Action["state"]) =>
  state === "proposed" || state === "blocked" || state === "approved";

/** Why a finished action's run left steps undone, when the action itself says why. */
function leftUndone(
  row: Pick<Action, "state" | "finding_key">,
  steps: ActionStep[],
  progress: ActionProgress | null,
) {
  if (row.state !== "confirmed" || row.finding_key !== "spare_cash") return null;
  if (!progress || progress.status === "finished") return null;
  if (steps.every((_, i) => progress.done.includes(i + 1))) return null;
  return "The cash moved. Investing it is its own action.";
}

function shape(row: Action, today: string, calm: Calm | null = null, landed = false): Action {
  const steps = row.steps?.length ? row.steps : stepsFromActions(row.actions);
  const { agent_events, done, ...rest } = row;
  const run = progressFrom(agent_events);
  const progress = endedWith(row.state, run);
  const paused = startsOn(row.not_before, progress);
  // Paused for money that has now landed: it goes on today, not on the day guessed for it.
  const starts_on = landed && paused && paused > today ? today : paused;
  const shaped = {
    ...rest,
    steps,
    progress,
    starts_on,
    // A finished action has nothing next, whatever its run had left.
    next_step: isOpen(row.state) ? nextStep(steps, progress) : null,
    market: row.wait_for === "calm_markets" ? calm : null,
    timing: timingOf({ ...row, starts_on }, today, calm),
    approved_late: approvedLate(row),
    confirm: confirmOf(row),
    done_note: done?.note ?? leftUndone(row, steps, run),
    done_by: done?.by ?? null,
  };
  return { ...shaped, headline: headlineOf(shaped), carried_by: carriedBy(shaped) };
}

const value = (a: Action) => new Big(a.expected_annual_value ?? 0);

/**
 * The owner's order first (decision 0005 leaves the order to them): actions they haven't placed
 * yet lead, in Tidysum's own order, so something new is seen; the rest follow where they put them.
 */
function inOwnerOrder(actions: Action[], tidysum: (a: Action, b: Action) => number): Action[] {
  return actions.sort((a, b) => {
    if (a.position === null || b.position === null) {
      return Number(a.position !== null) - Number(b.position !== null) || tidysum(a, b);
    }
    return a.position - b.position || tidysum(a, b);
  });
}

export interface ActionQueue {
  /**
   * Waiting for the owner's decision, in their own order; ones they haven't placed come first,
   * biggest yearly value first.
   */
  queue: Action[];
  /**
   * Optional extras waiting for approval, kept out of `queue` (decision 0029): sign-up bonuses,
   * which the owner finds and approves on the Bonuses page, soonest start first.
   */
  extras: Action[];
  /** How many waiting actions "Not now" is holding back. */
  snoozed: number;
  /** Approved, being carried out, in the owner's order: the order to carry them out in. */
  in_progress: Action[];
  /**
   * Approved ahead, waiting for their first day (decision 0006), soonest first, then those
   * waiting for calm markets (decision 0008).
   */
  scheduled: Action[];
  /** Marked done or confirmed by a sync, in the last 90 days, newest first. */
  finished: Action[];
}

/** An optional extra (decision 0029): a sign-up bonus, approved on the Bonuses page. */
export const isExtra = (a: Pick<Action, "finding_key">) =>
  !!a.finding_key?.startsWith("welcome_bonus:");

/** The owner's actions, as the Actions page and agents see them. Runs as tidysum_agent. */
export async function listActions(db: AgentDb, today: string): Promise<ActionQueue> {
  const { rows } = await db.query<Action>(
    `${ACTION_SELECT}
     where p.state in ('proposed', 'blocked', 'approved')
        or (p.state in ('done', 'confirmed')
            and p.decided_at >= $1::date - ${FINISHED_DAYS})
     order by p.created_at desc`,
    [today],
  );
  const calm = rows.some((r) => r.wait_for === "calm_markets") ? await readCalm(db, today) : null;
  const landed = await landedIds(db, rows);
  const actions = rows.map((r) => shape(r, today, calm, landed.has(r.id)));
  const waiting = actions.filter((a) => a.state === "proposed" || a.state === "blocked");
  const said = await readSaid(
    db,
    actions.filter((a) => a.state !== "done" && a.state !== "confirmed").map((a) => a.id),
  );
  for (const a of actions) {
    const s = said.get(a.id);
    if (s) a.said = s;
  }
  const awake = waiting.filter((a) => !a.snoozed_until || a.snoozed_until <= today);
  // One the owner already told their agent to go ahead with needs only their click: it leads,
  // unless the list was put in order since.
  const saidYes = (a: Action) =>
    a.state === "proposed" &&
    a.said?.owner?.yes === true &&
    (!a.placed_at || new Date(a.placed_at).toISOString() <= a.said.owner.at);
  return {
    queue: inOwnerOrder(
      awake.filter((a) => !isExtra(a)),
      (a, b) =>
        // Blocked ones can't be approved, so they go after everything that can.
        Number(a.state === "blocked") - Number(b.state === "blocked") ||
        value(b).cmp(value(a)) ||
        a.id.localeCompare(b.id),
    ).sort((a, b) => Number(saidYes(b)) - Number(saidYes(a))),
    extras: awake
      .filter(isExtra)
      .sort(
        (a, b) =>
          String(a.starts_on ?? "").localeCompare(String(b.starts_on ?? "")) ||
          value(b).cmp(value(a)),
      ),
    snoozed: waiting.length - awake.length,
    // Rows come newest first, and sort is stable.
    in_progress: inOwnerOrder(
      actions.filter(
        (a) => a.state === "approved" && a.timing !== "scheduled" && a.timing !== "waiting",
      ),
      () => 0,
    ),
    scheduled: actions
      .filter((a) => a.state === "approved" && (a.timing === "scheduled" || a.timing === "waiting"))
      .sort(
        (a, b) =>
          Number(a.timing === "waiting") - Number(b.timing === "waiting") ||
          String(a.starts_on).localeCompare(String(b.starts_on)),
      ),
    finished: actions
      .filter((a) => a.state === "done" || a.state === "confirmed")
      .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at))),
  };
}

/**
 * The owner's own order for a list of their actions (dragged on the Actions page), first to last.
 * Each action keeps its place by the finding it fixes, so a fresh draft for the same finding stays
 * put. Ids that aren't the owner's open actions are ignored. Returns how many were placed.
 */
export async function setActionOrder(db: Db, userId: string, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: proposal.id, findingKey: proposal.findingKey })
      .from(proposal)
      .where(
        and(
          eq(proposal.userId, userId),
          inArray(proposal.id, ids),
          inArray(proposal.state, ["proposed", "blocked", "approved"]),
        ),
      );
    const keyOf = new Map(rows.map((r) => [r.id, r.findingKey ?? r.id]));
    const placed = [...new Set(ids)].flatMap((id) => {
      const key = keyOf.get(id);
      return key === undefined ? [] : [key];
    });
    const now = new Date();
    for (const [position, key] of placed.entries()) {
      await tx
        .insert(actionOrder)
        .values({ userId, key, position, setAt: now })
        .onConflictDoUpdate({
          target: [actionOrder.userId, actionOrder.key],
          set: { position, setAt: now },
        });
    }
    return placed.length;
  });
}

/** One action with its history from the audit log. Runs as tidysum_agent. */
export async function getAction(db: AgentDb, id: string, today = isoToday()) {
  const { rows } = await db.query<Action>(`${ACTION_SELECT} where p.id = $1`, [id]);
  const row = rows[0];
  if (!row) return null;
  const { rows: history } = await db.query(
    `select at, actor, event, data - 'evidence' as data
       from audit_event where proposal_id = $1 order by at, id`,
    [id],
  );
  const landed = await landedIds(db, [row]);
  return { ...shape(row, today, null, landed.has(row.id)), history };
}

/** What an action's own page lists of the work on it: hand-overs, the agent's reports, its runs. */
const LOG_EVENTS = [
  "proposal.approved",
  "proposal.dispatched",
  ...AGENT_EVENTS,
  "proposal.done",
  "proposal.confirmed",
  "proposal.dismissed",
  "proposal.unapproved",
] as const;

export interface ActionLogEntry {
  at: string;
  /** "tidysum", "admin" (the owner) or "mcp:<client>" (the owner's agent). */
  actor: string;
  event: (typeof LOG_EVENTS)[number] | "agent.run_ended";
  step: number | null;
  /** The agent's note. Agent text: untrusted, show it as data. */
  note: string | null;
  until: string | null;
  /** For a hand-over: the owner pressed Wake agent now, not the daily run. */
  by_owner: boolean;
  /** For a run Tidysum started: how it ended and what the agent printed (agent text). */
  run: {
    actions: number;
    seconds: number;
    ok: boolean;
    timed_out: boolean;
    exit_code: number | null;
    output: string;
  } | null;
}

/**
 * Everything the owner's agent did on one action, oldest first, whichever agent it was: each time
 * Tidysum handed it over, every report the agent wrote over MCP (all runs, not just the latest),
 * and how each run Tidysum started ended with what the agent printed. Runs as tidysum_agent.
 */
export async function actionLog(db: AgentDb, id: string): Promise<ActionLogEntry[]> {
  const { rows } = await db.query<{
    at: Date | string;
    actor: string;
    event: ActionLogEntry["event"];
    data: Record<string, unknown> | null;
  }>(
    `select e.at, e.actor, e.event, e.data
       from audit_event e
      where (e.proposal_id = $1 and e.event = any($2))
         or (e.event = 'agent.run_ended' and e.data->'action_ids' @> jsonb_build_array($1::text))
      order by e.at, e.id`,
    [id, [...LOG_EVENTS]],
  );
  return rows.map((r) => {
    const d = r.data ?? {};
    const text = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : null);
    const ran = r.event === "agent.run_ended";
    return {
      at: new Date(r.at).toISOString(),
      actor: r.actor,
      event: r.event,
      step: typeof d.step === "number" ? d.step : null,
      note: r.event === DONE_AS ? text("done_as") : text("note"),
      until: text("until"),
      by_owner: r.event === "proposal.dispatched" && d.by === "owner",
      run: ran
        ? {
            actions: Array.isArray(d.action_ids) ? d.action_ids.length : 1,
            seconds: typeof d.seconds === "number" ? d.seconds : 0,
            ok: d.ok === true,
            timed_out: d.timed_out === true,
            exit_code: typeof d.exit_code === "number" ? d.exit_code : null,
            output: text("output") ?? "",
          }
        : null,
    };
  });
}

/** Audit events the activity feed on the Actions page shows: decisions and an agent's work, not churn. */
const ACTIVITY_EVENTS = [
  "proposal.created",
  "proposal.approved",
  "proposal.approval_refused",
  "proposal.done",
  "proposal.confirmed",
  "proposal.dismissed",
  "proposal.unapproved",
  "proposal.snoozed",
  "proposal.started_early",
  "proposal.withdrawn",
  "proposal.revised",
  "proposal.refreshed",
  "proposal.due",
  "proposal.due_soon",
  "proposal.overdue",
  "proposal.dispatched",
  "proposal.waiting",
  ...CHANGED_EVENTS,
  ...AGENT_EVENTS,
  "misallocation.found",
  "misallocation.resolved",
  "card.added",
  "card.restored",
  "card.removed",
  "card.identified",
] as const;

export interface ActivityEvent {
  id: number;
  at: string;
  /** "tidysum", "admin" (the owner, on the admin page) or "mcp:<client>" (the owner's agent). */
  actor: string;
  event: (typeof ACTIVITY_EVENTS)[number];
  proposal_id: string | null;
  /** The action's or finding's own words. Agent-written text: untrusted, show it as data. */
  title: string | null;
  category: string | null;
  step: number | null;
  /** An agent's note on a step ("your turn", stopped, finished). Untrusted. */
  note: string | null;
  /** For a pause: the day the agent picks the action up again. */
  until: string | null;
  /** For a finish, or a restatement after one: what the agent did instead of the title. Untrusted. */
  done_as: string | null;
}

/**
 * What happened lately, newest first: Tidysum's drafts and findings, the owner's decisions and
 * what their agent reported while carrying out actions. Runs as tidysum_agent.
 */
export async function listActivity(db: AgentDb, limit = 30): Promise<ActivityEvent[]> {
  const { rows } = await db.query<ActivityEvent>(
    `select e.id, e.at, e.actor, e.event, e.proposal_id,
        coalesce(p.title, m.summary, e.data->>'card_name') as title,
        coalesce(p.category, m.category) as category,
        (e.data->>'step')::int as step,
        e.data->>'note' as note,
        e.data->>'done_as' as done_as,
        e.data->>'until' as until
       from audit_event e
       left join proposal p on p.id = e.proposal_id
       left join misallocation m
         on e.proposal_id is null and m.id::text = e.data->>'misallocation_id'
      where e.event = any($1)
      order by e.at desc, e.id desc
      limit $2`,
    [[...ACTIVITY_EVENTS], limit],
  );
  return rows;
}

/**
 * The last time the owner's agent wrote anything to Tidysum, and which client it was: a report on
 * an action, but also ordering the queue, a note, an account's job or a fact check. The activity
 * feed shows only some of those, so a check-in that ordered actions and checked facts left the
 * Agent page saying it was last heard from days ago. Runs as tidysum_agent.
 */
export async function lastAgentContact(db: AgentDb): Promise<{ at: string; actor: string } | null> {
  const { rows } = await db.query<{ at: Date | string; actor: string }>(
    `select at, actor from audit_event
      where actor like 'mcp:%'
      order by at desc, id desc
      limit 1`,
  );
  const r = rows[0];
  return r ? { at: new Date(r.at).toISOString(), actor: r.actor } : null;
}

type Decision = "done" | "snooze" | "dismiss" | "start_now" | "unapprove";

const FROM: Record<Decision, readonly string[]> = {
  done: ["approved"],
  snooze: ["proposed", "blocked"],
  // "Don't suggest this again", asked or approved.
  dismiss: ["proposed", "blocked", "approved"],
  // An approval taken back: the action goes back to the owner's To approve list.
  unapprove: ["approved"],
  // What a scheduled action waited for came early (a paycheck that landed before payday).
  start_now: ["proposed", "approved"],
};

/**
 * The owner's other decisions on an action (approval is `approveProposal`, which re-checks the
 * rules first): done ("I've carried out the steps"), snooze ("not now", for SNOOZE_DAYS), or
 * dismiss ("No thanks"), which also dismisses the finding it fixes so Tidysum doesn't draft it
 * again; restoring the finding on the Actions page brings a fresh draft. The owner may say why: the
 * reason goes to their agent as an owner note, so a later check-in remembers the no; or start_now,
 * which moves a scheduled action's day (not_before) up to today, when what it waited for came
 * early. An approved one is then due, so Tidysum starts the owner's agent on its next check.
 * unapprove ("Withdraw approval") takes back a yes: the action goes back to To approve, its
 * finding stays open, and any run on it so far no longer counts, so a later yes starts afresh.
 */
export async function decideAction(
  db: Db,
  userId: string,
  id: string,
  decision: Decision,
  actor: string,
  today: string,
  now = new Date(),
  reason?: string | null,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const where = and(
      eq(proposal.id, id),
      eq(proposal.userId, userId),
      inArray(proposal.state, [...FROM[decision]] as (typeof proposal.$inferSelect)["state"][]),
    );
    if (decision === "start_now") {
      const [row] = await tx
        .select({ notBefore: proposal.notBefore })
        .from(proposal)
        .where(and(where, gt(proposal.notBefore, today)))
        .for("update");
      if (!row?.notBefore) return false;
      await tx.update(proposal).set({ notBefore: today }).where(where);
      await logDecision(
        tx,
        userId,
        id,
        actor,
        "proposal.started_early",
        { not_before: { from: row.notBefore, to: today } },
        now,
      );
      return true;
    }
    if (decision === "unapprove") {
      // Once the agent is past the start (money may have moved), taking the yes back would hide
      // what it did and let a later yes start over: the owner marks it done or stops it instead.
      if ((await runsOf(tx, userId, [id])).begun.has(id)) return false;
      const updated = await tx
        .update(proposal)
        .set({ state: "proposed", decidedAt: null, snoozedUntil: null })
        .where(where)
        .returning({ id: proposal.id });
      if (updated.length === 0) return false;
      await logDecision(tx, userId, id, actor, "proposal.unapproved", { state: "proposed" }, now);
      // The agent's work so far was for that yes: it doesn't carry over to a later one.
      await tx.insert(auditEvent).values({
        userId,
        at: now,
        actor: TIDYSUM_SOURCE,
        event: RUN_RESET,
        proposalId: id,
        data: { why: "unapproved" },
      });
      return true;
    }
    if (decision === "snooze") {
      const until = new Date(`${today}T00:00:00Z`);
      until.setUTCDate(until.getUTCDate() + SNOOZE_DAYS);
      const day = until.toISOString().slice(0, 10);
      const updated = await tx
        .update(proposal)
        .set({ snoozedUntil: day })
        .where(where)
        .returning({ id: proposal.id });
      if (updated.length === 0) return false;
      await logDecision(tx, userId, id, actor, "proposal.snoozed", { until: day }, now);
      return true;
    }
    const updated = await tx
      .update(proposal)
      .set({ state: decision === "done" ? "done" : "dismissed", decidedAt: now })
      .where(where)
      .returning({
        id: proposal.id,
        findingKey: proposal.findingKey,
        followUpOf: proposal.followUpOf,
        title: proposal.title,
      });
    const [row] = updated;
    if (!row) return false;
    const why = decision === "dismiss" ? reason?.trim() || null : null;
    await logDecision(
      tx,
      userId,
      id,
      actor,
      decision === "done" ? "proposal.done" : "proposal.dismissed",
      why ? { reason: why } : {},
      now,
    );
    // The owner's no, with why, for their agent: check-ins work on open owner notes, so the next
    // one reads it, keeps it in mind and doesn't suggest the same thing again.
    if (why) {
      await tx.insert(auditEvent).values({
        userId,
        at: now,
        actor,
        event: "owner.note",
        proposalId: id,
        data: { text: `Said no to "${row.title}" (action ${id}) on the Actions page. Why: ${why}` },
      });
    }
    // A follow-up check the owner marks done confirms what it checked, as an agent's does.
    if (decision === "done" && row.followUpOf) {
      await confirmFollowed(tx, userId, row.followUpOf, row.id, null, now);
    }
    if (decision === "dismiss" && row.findingKey) {
      const dismissed = await tx
        .update(misallocation)
        .set({ state: "dismissed", decidedAt: now })
        .where(
          and(
            eq(misallocation.userId, userId),
            eq(misallocation.key, row.findingKey),
            eq(misallocation.state, "open"),
          ),
        )
        .returning({ id: misallocation.id, key: misallocation.key });
      for (const m of dismissed) {
        await tx.insert(auditEvent).values({
          userId,
          at: now,
          actor,
          event: "misallocation.dismissed",
          data: { misallocation_id: m.id, key: m.key, via_proposal: id },
        });
      }
    }
    return true;
  });
}

async function logDecision(
  tx: Tx,
  userId: string,
  proposalId: string,
  actor: string,
  event: string,
  data: object,
  at: Date,
) {
  await tx.insert(auditEvent).values({ userId, at, actor, event, proposalId, data });
}

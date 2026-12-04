import Big from "big.js";
import { type Claim, namesInstitution } from "./claims.js";

// The planner (decision 0030): every suggestion is weighed against the whole household before the
// owner sees it. What is already under way (approved actions, a bonus in progress) holds its
// claims first; then suggestions take theirs from what is left, most valuable first. One that
// reaches for cash, a paycheck or a credit check that something else already has, or opens an
// account the owner already has, is held back with the reason, never shown side by side with
// what it contradicts. Pure: the household and the claims in, what to hold back out.

/** The household as the planner needs it (household.ts reads it). */
export interface PlanHousehold {
  /** Lowercase institution names of every linked account, balance-only ones included. */
  institutions: string[];
  /** Catalog ids of the cards the owner holds. */
  card_ids: string[];
  /**
   * What each bank account can give: `free` to another bank account (what it keeps stays), `room`
   * out of the bank altogether (its share of the buffer stays too).
   */
  cash: { account_id: string; name: string; room: string; free: string }[];
  /** The usual paycheck, net, when one is seen or recorded. */
  paycheck: string | null;
}

/** One suggestion, or one thing under way, with what it uses up. */
export interface PlanItem {
  key: string;
  /** How the owner knows it: its title. */
  label: string;
  /** What it is worth a year: the bigger one goes first. */
  value: string;
  claims: Claim[];
  /** Already under way (approved, or a bonus in progress): it keeps its claims. */
  committed?: boolean;
  /** Already done on this day (a card applied for lately): it still holds its claims for a while. */
  done_on?: string;
}

export interface Held {
  key: string;
  label: string;
  /** To the owner: why it waits, naming what comes first. */
  reason: string;
  /** The key of what it gave way to, when it gave way to something rather than to a fact. */
  behind: string | null;
}

export interface Arbitration {
  /** Suggestions held back, with why. */
  held: Held[];
  /** Two things already under way that reach for the same thing: only the owner's agent or a fix can untangle them. */
  clashes: Held[];
}

const ZERO = new Big(0);
/** Small differences are rounding and a day's spending, not a conflict. */
const slack = (b: Big) => {
  const pct = b.times("0.02");
  return pct.gt(25) ? pct : new Big(25);
};
const usd = (b: Big) =>
  `$${b
    .round(0, Big.roundHalfUp)
    .toFixed(0)
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
const overlaps = (a: { from: string; until: string }, b: { from: string; until: string }) =>
  a.from <= b.until && b.from <= a.until;
const atAny = (institution: string, wanted: string[]) =>
  wanted.some((w) => namesInstitution(institution, w));

/** How long a card application holds the next one: banks look at new cards over months. */
export const CARD_GAP_DAYS = 90;
export const addDays = (day: string, days: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const movesWithin = (i: PlanItem) => i.claims.some((c) => c.kind === "cash" && c.within_bank);

export function arbitrate(h: PlanHousehold, items: PlanItem[]): Arbitration {
  const held: Held[] = [];
  const clashes: Held[] = [];
  const room = new Map(h.cash.map((c) => [c.account_id, new Big(c.room)]));
  const free = new Map(h.cash.map((c) => [c.account_id, new Big(c.free)]));
  // What can still leave the bank from an account: above the buffer, and not moved away already.
  const leavable = (id: string) => {
    const r = room.get(id) ?? ZERO;
    const f = free.get(id) ?? ZERO;
    return r.lt(f) ? r : f;
  };
  const names = new Map(h.cash.map((c) => [c.account_id, c.name]));
  const takers = new Map<string, PlanItem[]>();
  const paychecks: { item: PlanItem; amount: Big | null; from: string; until: string }[] = [];
  let creditCheck: PlanItem | null = null;
  const opening: {
    item: PlanItem;
    product: string;
    institutions: string[];
    card_id: string | null;
  }[] = [];
  const paycheck = h.paycheck ? new Big(h.paycheck) : null;

  // Under way first, in the order given; then the rest, most valuable first.
  const order = [
    ...items.filter((i) => i.committed),
    ...items
      .filter((i) => !i.committed)
      .sort(
        (a, b) =>
          // A move between bank accounts takes what is left once money leaving the bank (to a
          // brokerage, an IRA) has what it needs: it is about where the rest earns most.
          Number(movesWithin(a)) - Number(movesWithin(b)) ||
          new Big(b.value).cmp(a.value) ||
          a.key.localeCompare(b.key),
      ),
  ];

  for (const item of order) {
    const conflict = check(item);
    if (conflict) {
      (item.committed ? clashes : held).push({ key: item.key, label: item.label, ...conflict });
      // A clash between two things under way still takes its claims: both are going ahead.
      if (!item.committed) continue;
    }
    take(item);
  }
  return { held, clashes };

  function check(item: PlanItem): { reason: string; behind: string | null } | null {
    // Totals per account, so two claims on one account in the same item add up.
    const want = new Map<string, { amount: Big; within: boolean }>();
    for (const c of item.claims) {
      if (c.kind !== "cash") continue;
      const was = want.get(c.account_id);
      want.set(c.account_id, {
        amount: (was?.amount ?? ZERO).plus(c.amount),
        within: (was?.within ?? true) && !!c.within_bank,
      });
    }
    for (const [id, { amount, within }] of want) {
      // Not a bank account the household tracks (a brokerage's own cash).
      if (!room.has(id)) continue;
      const left = within ? (free.get(id) ?? ZERO) : leavable(id);
      // A bank move is about where the usual balance earns most, not a fixed sum: it fits while
      // anything is left to move, and only gives way when other moves already take it all.
      const short = within ? left.lte(slack(amount)) : amount.minus(left).gt(slack(amount));
      if (short) {
        const before = takers.get(id) ?? [];
        const have = left.gt(0) ? left : ZERO;
        const name = names.get(id) ?? "that account";
        return {
          reason: before.length
            ? `It needs ${usd(amount)} from ${name}, but ${before.map((b) => `"${b.label}"`).join(" and ")} already ${before.length > 1 ? "take" : "takes"} that cash: ${usd(have)} is left there.`
            : `It needs ${usd(amount)} from ${name}, but only ${usd(have)} there is above what it keeps for your bills.`,
          behind: before[0]?.key ?? null,
        };
      }
    }
    const spare = item.claims.reduce((s, c) => (c.kind === "spare" ? s.plus(c.amount) : s), ZERO);
    if (spare.gt(0)) {
      const left = [...room.keys()].reduce((s, id) => {
        const l = leavable(id);
        return l.gt(0) ? s.plus(l) : s;
      }, ZERO);
      if (spare.minus(left).gt(slack(spare))) {
        const before = [...new Set([...takers.values()].flat())];
        return {
          reason: before.length
            ? `It needs ${usd(spare)} of the cash above your buffer, but ${before.map((b) => `"${b.label}"`).join(" and ")} already ${before.length > 1 ? "take" : "takes"} it: ${usd(left)} is left.`
            : `It needs ${usd(spare)} of the cash above your buffer, and only ${usd(left)} is there.`,
          behind: before[0]?.key ?? null,
        };
      }
    }
    for (const c of item.claims) {
      if (c.kind === "credit_check" && creditCheck && creditCheck.key !== item.key) {
        return {
          reason: creditCheck.done_on
            ? `One new card at a time: "${creditCheck.label}" was done on ${creditCheck.done_on}, so this waits until ${addDays(creditCheck.done_on, CARD_GAP_DAYS)}. Each application is a hard credit check, and banks turn down people who open several cards close together.`
            : `One new card at a time: "${creditCheck.label}" comes first. Each application is a hard credit check, and banks turn down people who open several cards at once.`,
          behind: creditCheck.key,
        };
      }
      if (c.kind === "opens") {
        if (c.account === "card") {
          if (c.card_id && h.card_ids.includes(c.card_id)) {
            return { reason: `You already have the ${c.product}.`, behind: null };
          }
        } else {
          const have = h.institutions.find((i) => atAny(i, c.institutions));
          if (have) {
            return {
              reason: "You already have an account there, so this isn't a new account for you.",
              behind: null,
            };
          }
        }
        const twice = opening.find(
          (o) =>
            o.item.key !== item.key &&
            // Two balances moving to the same new account open it once: that's one plan.
            o.product !== c.product &&
            (c.card_id
              ? o.card_id === c.card_id
              : c.institutions.some((w) => o.institutions.includes(w))),
        );
        if (twice) {
          return {
            reason: `"${twice.item.label}" already opens an account there.`,
            behind: twice.item.key,
          };
        }
      }
      if (c.kind === "paycheck") {
        const window = { from: c.from, until: c.until };
        const same = paychecks.filter((p) => p.item.key !== item.key && overlaps(p, window));
        const whole = same.find((p) => p.amount === null);
        if (whole) {
          return {
            reason: `"${whole.item.label}" needs your paychecks through ${whole.until}, so nothing else can take part of them until then.`,
            behind: whole.item.key,
          };
        }
        if (paycheck && same.length) {
          const taken = same.reduce((s, p) => s.plus(p.amount ?? ZERO), ZERO);
          const mine = c.amount ? new Big(c.amount) : paycheck;
          if (taken.plus(mine).minus(paycheck).gt(slack(mine))) {
            return {
              reason: `Your paycheck is about ${usd(paycheck)}, and ${same.map((p) => `"${p.item.label}"`).join(" and ")} already ${same.length > 1 ? "send" : "sends"} ${usd(taken)} of it elsewhere then.`,
              behind: same[0]?.item.key ?? null,
            };
          }
        }
      }
    }
    return null;
  }

  function take(item: PlanItem) {
    for (const c of item.claims) {
      if (c.kind === "cash") {
        const left = room.get(c.account_id);
        if (!left) continue;
        if (c.within_bank) {
          // Whatever is left there goes: nothing more can leave from it.
          free.set(c.account_id, ZERO);
        } else {
          room.set(c.account_id, left.minus(c.amount));
          free.set(c.account_id, (free.get(c.account_id) ?? ZERO).minus(c.amount));
        }
        takers.set(c.account_id, [...(takers.get(c.account_id) ?? []), item]);
      } else if (c.kind === "spare") {
        // Taken from whichever accounts have the most to give.
        let left = new Big(c.amount);
        for (const id of [...room.keys()].sort((a, b) => leavable(b).cmp(leavable(a)))) {
          if (left.lte(0)) break;
          const l = leavable(id);
          if (l.lte(0)) continue;
          const part = l.lt(left) ? l : left;
          room.set(id, (room.get(id) ?? ZERO).minus(part));
          free.set(id, (free.get(id) ?? ZERO).minus(part));
          takers.set(id, [...(takers.get(id) ?? []), item]);
          left = left.minus(part);
        }
      } else if (c.kind === "paycheck") {
        paychecks.push({
          item,
          amount: c.amount ? new Big(c.amount) : null,
          from: c.from,
          until: c.until,
        });
      } else if (c.kind === "credit_check") {
        creditCheck ??= item;
      } else if (c.kind === "opens") {
        opening.push({
          item,
          product: c.product,
          institutions: c.institutions,
          card_id: c.card_id ?? null,
        });
      }
    }
  }
}

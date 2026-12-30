import Big from "big.js";
import type { BonusPlan } from "../bonuses/find.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { avoidsCreditCards } from "../misallocation/detect.js";
import { readPreferences } from "../policy/store.js";
import { type CardCatalog, withoutCryptoRewards } from "../products/cardCatalog.js";
import {
  type CardReport,
  compareCards,
  readCardFees,
  readHeldCards,
  readPaidMemberships,
  readSpending,
  totalInterest,
} from "../products/cards.js";
import type { WatchedProduct, Watching } from "../products/watching.js";

// Lists that promise something better than what the owner has. Only what is better goes in one: the
// owner (2026-12-30), on two accounts that paid less, folded under "Better options": "why in the
// world would those two be under 'better options' if they're not better??". What belongs is decided
// here, for the page's endpoint and for the screen check `lists.better_is_better` alike, and the
// page draws what it's sent.

/** Under a dollar a year reads as "+$0", which is no better. */
const WORTH_LISTING = new Big(1);

/** What a listed account adds at its best: with its conditions met, when it has any. */
export const bestGain = (p: WatchedProduct) => {
  const [plain, conditional] = [p.annual_gain_without_conditions, p.annual_gain].map(
    (s) => new Big(s),
  ) as [Big, Big];
  return conditional.gt(plain) ? conditional : plain;
};

/** The watched accounts that pay more than the bank cash earns where it is. */
export function betterAccounts(w: Watching): WatchedProduct[] {
  if (new Big(w.on_balance).lte(0)) return [];
  return w.products.filter((p) => bestGain(p).gte(WORTH_LISTING));
}

/** The going rate for cash, when it beats what the bank cash earns; null when it doesn't. */
export function betterBenchmark<T extends { yield: string }>(
  benchmark: T | null,
  w: Watching | null | undefined,
): T | null {
  if (!benchmark || !w || new Big(w.on_balance).lte(0)) return null;
  return new Big(benchmark.yield).gt(w.current_apy) ? benchmark : null;
}

/** The Spending page's cards: the report, with only the cards that would pay the owner more. */
export async function readCardPage(
  db: AgentDb,
  catalog: CardCatalog,
  today: string,
): Promise<CardReport> {
  // The owner's choices count here as in the findings: with crypto left out a crypto-reward
  // card earns nothing, and a style that steers away from credit cards suggests none.
  const noCrypto = (await readPreferences(db)).no_crypto === true;
  const report = compareCards(
    noCrypto ? withoutCryptoRewards(catalog) : catalog,
    await readSpending(db, today),
    await readHeldCards(db),
    today,
    {},
    totalInterest(await readCardFees(db, today)),
    await readPaidMemberships(db, today),
  );
  if (await avoidsCreditCards(db)) {
    report.recommendations = [];
    report.recommended_wallet = { card_ids: [], cards: [], annual_gain: "0.00" };
  }
  report.recommendations = report.recommendations.filter((c) =>
    new Big(c.annual_gain).gte(WORTH_LISTING),
  );
  return report;
}

/** The lists as the pages show them, for the screen check. */
export interface BetterLists {
  accounts: { watching: Watching; listed: WatchedProduct[] } | null;
  benchmark: { yield: string } | null;
  cards: Pick<CardReport, "recommendations"> | null;
  bonuses: Pick<BonusPlan, "items"> | null;
}

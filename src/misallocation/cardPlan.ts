import Big from "big.js";
import { type Action, type ActionQueue, listActions } from "../actions/actions.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { CardCatalog } from "../products/cardCatalog.js";
import type { CardRecommendation, CardReport, HeldCardRow } from "../products/cards.js";

// Two new cards that pay on the same spending can't both earn it. Each is valued on top of the
// ones the owner has first: the card they get first counts first, and the next one only for what
// it still adds. So the values on the Actions page can all come true together.

export const CARD_KEY = "card_wallet:";

/** A card the owner said yes to getting and doesn't have yet. */
export interface CardUnderWay {
  card_id: string;
  /**
   * Whether something still has to come before it can be had: a later day, or its agent paused or
   * stopped it before the first step (an invite, say). One already applied for isn't waiting, whatever its
   * agent paused it for next: the card is in the mail.
   */
  waiting: boolean;
}

/** One card to suggest or already approved, and what it's worth on top of the ones before it. */
export interface PlannedCard {
  card_id: string;
  name: string;
  /** Never under zero: a card the owner approved stays listed even when it adds nothing. */
  annual_gain: string;
  /** What it would cost a year when its fees come to more than it adds. */
  annual_loss: string | null;
  under_way: boolean;
  /** The comparison it was valued with, whose held cards include the ones before it. */
  report: CardReport;
  recommendation: CardRecommendation | null;
  /** Names of the cards that aren't the owner's yet but come before it. */
  after: string[];
}

/** The owner's yes to new cards, in the order they'll have them. */
export function cardsUnderWay(
  q: Pick<ActionQueue, "in_progress" | "scheduled" | "finished">,
  today: string,
): CardUnderWay[] {
  const rows = [...q.in_progress, ...q.scheduled, ...q.finished].flatMap((a) => {
    const card_id = a.finding_key?.startsWith(CARD_KEY) ? a.finding_key.slice(CARD_KEY.length) : "";
    // Confirmed means Tidysum saw the card linked: from then on it's one they have, or had.
    if (!card_id || a.state === "confirmed") return [];
    // The owner said no since: the approved action goes too.
    if (a.finding?.state === "dismissed") return [];
    return [{ card_id, stage: stageOf(a, today), starts: a.starts_on ?? "", at: a.decided_at }];
  });
  rows.sort(
    (x, y) =>
      x.stage - y.stage ||
      (x.stage === WAITING ? x.starts.localeCompare(y.starts) : 0) ||
      Date.parse(String(x.at)) - Date.parse(String(y.at)) ||
      x.card_id.localeCompare(y.card_id),
  );
  const seen = new Set<string>();
  return rows.flatMap((r) => {
    if (seen.has(r.card_id)) return [];
    seen.add(r.card_id);
    return [{ card_id: r.card_id, waiting: r.stage === WAITING }];
  });
}

const APPLIED = 0;
const CAN_START = 1;
const WAITING = 2;

function stageOf(a: Action, today: string): number {
  const p = a.progress;
  if (a.state === "done" || p?.done.includes(1)) return APPLIED;
  // Handed to the owner to sign: they're applying.
  if (p?.status === "your_turn") return CAN_START;
  // An agent looking again at what it waited for hasn't got it yet: a card that comes and goes with
  // every look would take the suggestions beside it along.
  const waits = p?.status === "paused" || p?.status === "stopped" || !!p?.again;
  return waits || (a.starts_on ?? "") > today ? WAITING : CAN_START;
}

export async function readCardsUnderWay(db: AgentDb, today: string): Promise<CardUnderWay[]> {
  return cardsUnderWay(await listActions(db, today), today);
}

/** Cards the owner turned down: they never count as coming before another. */
export async function readDismissedCards(db: AgentDb): Promise<Set<string>> {
  const { rows } = await db.query<{ card_id: string }>(
    `select substr(key, length($1) + 1) as card_id from misallocation
     where key like 'card\\_wallet:%' and state = 'dismissed'`,
    [CARD_KEY],
  );
  return new Set(rows.map((r) => r.card_id));
}

/** At most this many new cards beside the ones already approved, as compareCards picks. */
const MAX_NEW = 3;
/** Under a dollar a year isn't worth suggesting. */
const MIN_GAIN = 1;

/**
 * Every new card with its value, each on top of the ones the owner has first: approved ones they
 * can get now, then suggestions they can get now, then approved ones still waiting for something,
 * then the suggestions the planner puts off (`putOff`), which no other card waits for.
 */
export function planCards(
  catalog: CardCatalog,
  heldRows: HeldCardRow[],
  heldIds: readonly string[],
  underWay: CardUnderWay[],
  dismissed: ReadonlySet<string>,
  putOff: ReadonlySet<string>,
  compare: (catalog: CardCatalog, rows: HeldCardRow[], keep: ReadonlySet<string>) => CardReport,
): PlannedCard[] {
  const byId = new Map(catalog.cards.map((c) => [c.id, c]));
  const coming = underWay.filter((u) => byId.has(u.card_id) && !heldIds.includes(u.card_id));
  const mine = new Set(coming.map((c) => c.card_id));
  const out: PlannedCard[] = [];
  const before: string[] = [];
  let left = MAX_NEW;
  const rows = () => [...heldRows, ...before.map(comingCard)];
  const names = () => before.map((id) => byId.get(id)?.name ?? id);

  const approved = (id: string) => {
    const report = compare(catalog, rows(), new Set([id]));
    const rec = report.recommendations.find((r) => r.card_id === id) ?? null;
    const gain = new Big(rec?.annual_gain ?? 0);
    out.push({
      card_id: id,
      name: byId.get(id)?.name ?? id,
      annual_gain: (gain.gt(0) ? gain : new Big(0)).toFixed(2),
      annual_loss: gain.lte(-MIN_GAIN) ? gain.abs().toFixed(2) : null,
      under_way: true,
      report,
      recommendation: rec,
      after: names(),
    });
    before.push(id);
  };
  // One at a time while the next still pays for itself, each on top of the one before.
  const suggest = (among: (c: CardCatalog["cards"][number]) => boolean) => {
    while (left > 0) {
      const cards = catalog.cards.filter(
        (c) =>
          heldIds.includes(c.id) ||
          before.includes(c.id) ||
          (!out.some((o) => o.card_id === c.id) && among(c)),
      );
      const report = compare({ ...catalog, cards }, rows(), new Set());
      const [next] = report.recommended_wallet.cards;
      if (!next || new Big(next.annual_gain).lt(MIN_GAIN)) return;
      out.push({
        ...next,
        annual_loss: null,
        under_way: false,
        report,
        recommendation: report.recommendations.find((r) => r.card_id === next.card_id) ?? null,
        after: names(),
      });
      left--;
      // One the owner turned down never counts as coming before another.
      if (!dismissed.has(next.card_id)) before.push(next.card_id);
    }
  };

  for (const c of coming) if (!c.waiting) approved(c.card_id);
  suggest((c) => !mine.has(c.id) && !putOff.has(c.id));
  for (const c of coming) if (c.waiting) approved(c.card_id);
  suggest(() => true);
  return out;
}

/** A card on its way, counted as held: as if the owner had added it by hand. */
const comingCard = (cardId: string): HeldCardRow => ({
  account_id: null,
  added_id: `coming:${cardId}`,
  type: null,
  name: cardId,
  official_name: null,
  institution_name: null,
  assigned_card_id: cardId,
});

/**
 * Cards that would pay beside the ones held today, but that a card coming first leaves with nothing
 * to add: they go because of that card, not because the data changed.
 */
export function coveredCards(alone: CardReport, planned: PlannedCard[]): Covered[] {
  const listed = new Set(planned.map((p) => p.card_id));
  if (!planned.length) return [];
  return alone.recommendations
    .filter((r) => !listed.has(r.card_id))
    .map((r) => ({
      key: `${CARD_KEY}${r.card_id}`,
      behind: null,
      reason: "The cards that come first leave it little to add.",
    }));
}

export interface Covered {
  key: string;
  behind: null;
  reason: string;
}

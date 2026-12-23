import { describe, expect, it } from "vitest";
import type { Action } from "../src/actions/actions.js";
import { type ProgressEvent, progressFrom } from "../src/actions/progress.js";
import { cardsUnderWay } from "../src/misallocation/cardPlan.js";

const TODAY = "2026-12-23";

function get(card: string, over: Partial<Action> = {}): Action {
  return {
    id: card,
    state: "approved",
    finding_key: `card_wallet:${card}`,
    finding: null,
    starts_on: null,
    decided_at: "2026-12-01T00:00:00Z",
    progress: null,
    ...over,
  } as Action;
}
const progress = (status: string, done: number[]) =>
  ({ status, done }) as unknown as Action["progress"];
const lists = (in_progress: Action[], scheduled: Action[] = [], finished: Action[] = []) => ({
  in_progress,
  scheduled,
  finished,
});

describe("cardsUnderWay", () => {
  it("puts cards in the order the owner will have them", () => {
    const invite = get("invite", {
      decided_at: "2026-11-01T00:00:00Z",
      starts_on: "2026-12-28",
      progress: progress("paused", []),
    });
    const mailed = get("mailed", { starts_on: "2026-12-30", progress: progress("paused", [1]) });
    const ready = get("ready", { decided_at: "2026-12-20T00:00:00Z" });
    const other = get("other", { finding_key: "spare_cash" });
    expect(cardsUnderWay(lists([ready, other], [invite, mailed]), TODAY)).toEqual([
      { card_id: "mailed", waiting: false },
      { card_id: "ready", waiting: false },
      { card_id: "invite", waiting: true },
    ]);
  });

  it("keeps one waiting while its agent looks again, until it applies", () => {
    const waiting = (...events: [string, number?][]) =>
      cardsUnderWay(
        lists([
          get("invite", {
            starts_on: TODAY,
            progress: progressFrom(
              events.map(([event, step]) => ({
                at: `${TODAY}T00:00:00Z`,
                actor: "mcp:agent",
                event: `action.${event}` as ProgressEvent["event"],
                data: step ? { step, until: TODAY } : {},
              })),
            ),
          }),
        ]),
        TODAY,
      )[0]?.waiting;
    expect(waiting(["started"])).toBe(false);
    expect(waiting(["started"], ["paused", 1])).toBe(true);
    expect(waiting(["started"], ["stopped"])).toBe(true);
    // Its day came and it looks: that alone doesn't mean the invite is there.
    expect(waiting(["started"], ["paused", 1], ["started"])).toBe(true);
    expect(waiting(["started"], ["paused", 1], ["started"], ["your_turn", 1])).toBe(false);
    expect(waiting(["started"], ["paused", 1], ["started"], ["step_done", 1])).toBe(false);
  });

  it("leaves out a card already linked and one the owner turned down since", () => {
    const no = get("no", { finding: { state: "dismissed" } as Action["finding"] });
    const linked = get("linked", { state: "confirmed" });
    const got = get("got", { state: "done" });
    expect(cardsUnderWay(lists([no], [], [linked, got]), TODAY)).toEqual([
      { card_id: "got", waiting: false },
    ]);
  });
});

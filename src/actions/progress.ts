// Where an owner's agent has got to on an approved action (decision 0005), derived from the
// audit events it writes through the MCP tools in agentRun.ts.

/**
 * Changes to what a waiting action does (src/actions/ownSuggestion.ts): its agent revised it, or a
 * sale of something no longer held came off. The owner sees the last one on its card.
 */
export const CHANGED_EVENTS = ["suggestion.revised", "suggestion.sale_dropped"] as const;

/** Audit events an agent writes while carrying out an action, oldest first. */
export const AGENT_EVENTS = [
  "action.started",
  "action.step_done",
  "action.your_turn",
  "action.stopped",
  "action.finished",
  "action.paused",
  "action.owner_did",
  "action.step_undone",
  "action.done_as",
] as const;
export type AgentEvent = (typeof AGENT_EVENTS)[number];

/**
 * Who ticks a step, untick it or says it can't be finished on Tidysum's own Actions page: the
 * owner, or an agent that uses their browser instead of MCP. Tidysum can't tell the two apart, so
 * the page's reports are the owner's ("admin", as every other decision made on the page).
 */
export const PAGE_ACTOR = "admin";

/** A step ticked on the page by mistake, unticked there. Only the page writes it. */
export const STEP_UNDONE = "action.step_undone";

/**
 * The owner did the action themselves, outside Tidysum, and said so to their agent: the owner side
 * marks it done (`markAgentFinished`), whether or not it was approved or started.
 */
export const OWNER_DID = "action.owner_did";

/**
 * Written by Tidysum, not an agent: the action's numbers changed before any step was done, and it
 * went back to the owner with the new ones (draftActions). The run so far was for the old numbers,
 * so it no longer counts: the next start begins afresh.
 */
export const RUN_RESET = "action.revised";

/**
 * The agent restated what it did on an action it already finished, when that differs from the
 * action's title (it set another rate, moved another amount): the Done list leads with it.
 */
export const DONE_AS = "action.done_as";

export interface ProgressEvent {
  at: string;
  actor: string;
  event: AgentEvent | typeof RUN_RESET;
  data: {
    step?: number;
    note?: string | null;
    /** For a hand-over: the institution's page where the owner does it. */
    url?: string | null;
    /** For a pause: the day the agent picks it up again, and what it does then. */
    until?: string;
    next?: string;
    /** For a finish, or a restatement after one: what was done, when it isn't the title. */
    done_as?: string | null;
  };
}

/**
 * A run paused part way (decision 0006): a step is started but can only go on later, like a card
 * waitlist that sends an invite some day, or a paycheck that has to land first. The action waits
 * under Scheduled until `until`, then the agent picks it up again at `next`, keeping its done
 * steps.
 */
export interface ActionPause {
  /** The step that waits. */
  step: number;
  /** The day the agent picks it up again. */
  until: string;
  /** What it does then, in a few words: the action's headline while it waits. Agent text. */
  next: string;
  at: string;
}

/** Where an agent has got to on an action, from its reports since it last started it. */
export interface ActionProgress {
  /** The agent carrying it out, e.g. "mcp:claude-code". */
  agent: string;
  started_at: string;
  status: "working" | "your_turn" | "stopped" | "finished" | "paused";
  /** 1-based numbers of the steps reported done. */
  done: number[];
  /**
   * Of those, the steps ticked on Tidysum's page (by the owner, or an agent using their browser):
   * the owner's word, so they stay done when an agent starts or takes over the run.
   */
  ticked: number[];
  /** What the agent needs from the owner, while status is your_turn. */
  your_turn: { step: number; note: string; at: string; url?: string | null } | null;
  /** Why it stopped, its closing note when finished, or where things stand when paused. */
  note: string | null;
  /** While status is paused: when it goes on, and with what. */
  paused: ActionPause | null;
  /**
   * Once finished: what the agent did, in a title's words, when it isn't what the action's title
   * says (owner, 2026-12-14: Done read "contributions to 21%" for a rate set to 28%). Agent text.
   */
  done_as: string | null;
  /**
   * Set on a run that goes on from one paused or stopped before any step was done: its agent is
   * looking again at what it waited for (an invite, say), and may well pause again.
   */
  again?: true;
  updated_at: string;
}

/**
 * Progress from an action's agent events: everything after its latest start. A start after a
 * pause resumes the paused run, so the steps done before the pause stay done; so do the steps
 * ticked on the page. A step ticked on the page with no run under way starts one there.
 */
export function progressFrom(events: ProgressEvent[] | null | undefined): ActionProgress | null {
  if (!events?.length) return null;
  let progress: ActionProgress | null = null;
  // Ticked on the page since the last reset: kept whoever starts the run next.
  const ticked = new Set<number>();
  // Anything besides the page's own ticks and unticks: a start, a stop, a hand-over.
  let sawRun = false;
  const fresh = (agent: string, at: string, done: number[]): ActionProgress => ({
    agent,
    started_at: at,
    status: "working",
    done: [...new Set([...done, ...ticked])],
    ticked: [...ticked],
    your_turn: null,
    note: null,
    paused: null,
    done_as: null,
    updated_at: at,
  });
  for (const e of events) {
    if (e.event === RUN_RESET) {
      progress = null;
      ticked.clear();
      sawRun = false;
      continue;
    }
    if (e.event === "action.started") {
      // A run the page holds (it took over a stopped or paused one) keeps every step done so far.
      const kept = progress?.status === "paused" || progress?.agent === PAGE_ACTOR;
      const again =
        !!progress &&
        !progress.done.length &&
        (progress.again || progress.status === "paused" || progress.status === "stopped");
      progress = fresh(e.actor, e.at, kept && progress ? progress.done : []);
      if (again) progress.again = true;
      sawRun = true;
      continue;
    }
    if (!progress) {
      // The page needs no start: its first tick (or "can't finish") begins the run.
      if (e.actor !== PAGE_ACTOR || e.event === OWNER_DID) continue;
      progress = fresh(PAGE_ACTOR, e.at, []);
    }
    progress.updated_at = e.at;
    const step = e.data.step;
    if (!(e.actor === PAGE_ACTOR && (e.event === "action.step_done" || e.event === STEP_UNDONE))) {
      sawRun = true;
    }
    // The page takes over a run no agent is on (stopped, or paused with its day come), and its
    // "can't finish" is its own: the row never says an agent stopped, or is working, when it isn't.
    if (
      e.actor === PAGE_ACTOR &&
      progress.agent !== PAGE_ACTOR &&
      (e.event === "action.stopped" ||
        progress.status === "stopped" ||
        progress.status === "paused")
    ) {
      progress.agent = PAGE_ACTOR;
      progress.paused = null;
    }
    switch (e.event) {
      case "action.step_done":
        if (step && !progress.done.includes(step)) progress.done.push(step);
        if (step && e.actor === PAGE_ACTOR) ticked.add(step);
        if (progress.your_turn && step && step >= progress.your_turn.step) {
          progress.your_turn = null;
        }
        progress.status = progress.your_turn ? "your_turn" : "working";
        break;
      case STEP_UNDONE:
        progress.done = progress.done.filter((n) => n !== step);
        if (step) ticked.delete(step);
        break;
      case "action.your_turn":
        progress.your_turn = {
          step: step ?? 0,
          note: e.data.note ?? "",
          at: e.at,
          url: e.data.url ?? null,
        };
        progress.status = "your_turn";
        break;
      case "action.stopped":
        progress.status = "stopped";
        progress.your_turn = null;
        progress.note = e.data.note ?? null;
        break;
      case "action.finished":
        progress.status = "finished";
        progress.your_turn = null;
        progress.note = e.data.note ?? null;
        progress.done_as = e.data.done_as ?? null;
        break;
      case DONE_AS:
        if (progress.status === "finished") progress.done_as = e.data.done_as ?? null;
        break;
      case "action.paused":
        progress.status = "paused";
        progress.your_turn = null;
        progress.note = e.data.note ?? null;
        progress.paused = {
          step: step ?? 0,
          until: e.data.until ?? "",
          next: e.data.next ?? "",
          at: e.at,
        };
        break;
    }
  }
  // Ticked and unticked again, with nothing else said: no run at all.
  if (
    !sawRun &&
    progress?.agent === PAGE_ACTOR &&
    progress.status === "working" &&
    !progress.done.length
  ) {
    return null;
  }
  if (progress) {
    progress.done.sort((a, b) => a - b);
    progress.ticked = [...ticked].filter((n) => progress?.done.includes(n)).sort((a, b) => a - b);
  }
  return progress;
}

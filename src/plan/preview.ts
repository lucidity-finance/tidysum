import { listActions } from "../actions/actions.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { CashElsewhere } from "../portfolio/freeToInvest.js";
import type { Comparison } from "../products/compare.js";
import type { Watching } from "../products/watching.js";
import { betterAccounts } from "../screens/better.js";
import { BETTER_LISTS, runChecks, type ScreenProblem } from "../screens/checks.js";
import { readScreenInputs, type ScreenSources } from "../screens/screens.js";
import type { CashPlan } from "./cashPlan.js";

// What a new version of Tidysum would change for an owner, before it reaches them (decision
// 0030): `tidysum preview` captures their findings, actions and screen checks, runs the new
// code's pass over a copy of their data (deploy/preview.sh makes the copy), captures again and
// prints the difference. A new contradiction or other new problem Tidysum itself causes holds
// the deploy; the rest is for a reviewer to read.

export interface PreviewState {
  findings: { key: string; summary: string; annual_cost: string; action: string }[];
  actions: {
    id: string;
    key: string;
    state: string;
    title: string;
    steps: string[];
    value: string | null;
  }[];
  problems: ScreenProblem[];
  /** The Cash page in lines: the plan, what stays, and each account's note. */
  cash?: string[];
}

/** "+$26" or "-$31": the sign read from the decimal string itself. */
const signed = (v: string) => (v.startsWith("-") ? `-${usd(v.slice(1))}` : `+${usd(v)}`);
const usd = (v: string) => `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

/** The Cash page's plan and notes as a reviewer reads them. */
function cashLines(
  cash: (Comparison & { plan?: CashPlan; watching?: Watching }) | null,
  outside?: CashElsewhere | null,
): string[] {
  if (!cash) return [];
  const plan = cash.plan;
  return [
    ...cash.accounts.map((a) => `in the bank ${usd(a.today)}: ${a.account_name}`),
    ...(outside?.places ?? []).map(
      (p) =>
        `outside the bank ${usd(p.amount)}: ${p.name} (${p.kind}${p.to_roth ? ", on its way to a Roth IRA" : ""})`,
    ),
    ...(plan?.moves ?? []).map((m) => `move ${usd(m.amount)}: ${m.from} -> ${m.to} (${m.why})`),
    ...(plan?.stays ?? []).map(
      (x) => `stays ${usd(x.amount)} in ${x.name}${x.keep ? ` (keeps ${usd(x.keep)})` : ""}`,
    ),
    ...cash.accounts.flatMap((a) => {
      const best = a.alternatives[0];
      const lines: string[] = [];
      if (best && Number(best.annual_gain) >= 1)
        lines.push(
          `${a.account_name}: could earn ${best.apy}% at ${best.provider} ${best.name}, +${usd(best.annual_gain)} a year`,
        );
      if (a.to_brokerage)
        lines.push(
          `${a.account_name}: ${usd(a.to_brokerage.amount)} to ${a.to_brokerage.to ?? "brokerage"}`,
        );
      return lines;
    }),
    ...(cash.watching
      ? [
          `watching on ${usd(cash.watching.on_balance)} at ${cash.watching.current_apy}% now (${usd(cash.watching.current_interest)} a year)`,
          ...(cash.watching.catches ?? []).map((c) => `watching catch: ${c}`),
          ...betterAccounts(cash.watching).map(
            (p) =>
              `watching ${p.provider} ${p.name}: ${p.apy}%${p.requires ? ` (${p.base_apy}% without conditions)` : ""}, ${signed(p.annual_gain_without_conditions)} a year${p.requires ? ` (${signed(p.annual_gain)} with conditions)` : ""}${p.catches.length ? `; catches: ${p.catches.join(" ")}` : ""}`,
          ),
        ]
      : []),
  ];
}

export async function capturePreview(
  db: AgentDb,
  sources: ScreenSources,
  today: string,
): Promise<PreviewState> {
  const { rows } = await db.query<PreviewState["findings"][number]>(
    `select key, summary, annual_cost::numeric(19,2)::text as annual_cost, action
     from misallocation where state = 'open' order by key`,
  );
  const q = await listActions(db, today);
  const actions = [...q.queue, ...q.extras, ...q.in_progress, ...q.scheduled].map((a) => ({
    id: a.id,
    key: a.finding_key ?? a.id,
    state: a.state,
    title: a.headline ?? a.title,
    steps: a.steps.map((s) => s.text),
    value: a.expected_annual_value,
  }));
  const inputs = await readScreenInputs(db, sources, today);
  const problems = runChecks(inputs).problems;
  return {
    findings: rows,
    actions: actions.sort((a, b) => a.key.localeCompare(b.key)),
    problems,
    cash: cashLines(
      inputs.cash as (Comparison & { plan?: CashPlan; watching?: Watching }) | null,
      inputs.cash_elsewhere,
    ),
  };
}

export interface PreviewDiff {
  findings: {
    opened: PreviewState["findings"];
    closed: PreviewState["findings"];
    changed: { key: string; before: string; after: string }[];
  };
  actions: {
    added: PreviewState["actions"];
    removed: PreviewState["actions"];
    changed: {
      key: string;
      before: PreviewState["actions"][number];
      after: PreviewState["actions"][number];
    }[];
  };
  problems: { added: ScreenProblem[]; cleared: ScreenProblem[]; open: ScreenProblem[] };
  /** New problems Tidysum's own code causes: a deploy that brings any is held. */
  blocking: ScreenProblem[];
  /** The Cash page before and after, in lines. */
  cash: { before: string[]; after: string[] };
  /** Every open action after the pass, so a reviewer sees the whole list, not only changes. */
  list: PreviewState["actions"];
}

export function diffPreview(before: PreviewState, after: PreviewState): PreviewDiff {
  const fb = new Map(before.findings.map((f) => [f.key, f]));
  const fa = new Map(after.findings.map((f) => [f.key, f]));
  const ab = new Map(before.actions.map((a) => [a.key, a]));
  const aa = new Map(after.actions.map((a) => [a.key, a]));
  const pb = new Set(before.problems.map((p) => p.key));
  const pa = new Set(after.problems.map((p) => p.key));
  const added = after.problems.filter((p) => !pb.has(p.key));
  const same = (x: PreviewState["actions"][number], y: PreviewState["actions"][number]) =>
    x.state === y.state &&
    x.title === y.title &&
    x.value === y.value &&
    JSON.stringify(x.steps) === JSON.stringify(y.steps);
  return {
    findings: {
      opened: after.findings.filter((f) => !fb.has(f.key)),
      closed: before.findings.filter((f) => !fa.has(f.key)),
      changed: after.findings.flatMap((f) => {
        const was = fb.get(f.key);
        if (!was) return [];
        const b = `${was.annual_cost}/yr: ${was.summary}`;
        const a = `${f.annual_cost}/yr: ${f.summary}`;
        return b === a ? [] : [{ key: f.key, before: b, after: a }];
      }),
    },
    actions: {
      added: after.actions.filter((a) => !ab.has(a.key)),
      removed: before.actions.filter((a) => !aa.has(a.key)),
      changed: after.actions.flatMap((a) => {
        const was = ab.get(a.key);
        return was && !same(was, a) ? [{ key: a.key, before: was, after: a }] : [];
      }),
    },
    problems: {
      added,
      cleared: before.problems.filter((p) => !pa.has(p.key)),
      open: after.problems,
    },
    // A list that promises something better and holds something that isn't never ships, whether or
    // not this version brought it: both captures run this version's pages, so it is in both.
    blocking: after.problems.filter(
      (p) => p.fix === "code" && (!pb.has(p.key) || p.check === BETTER_LISTS),
    ),
    cash: { before: before.cash ?? [], after: after.cash ?? [] },
    list: after.actions,
  };
}

/** The difference in words, for the deploy log and a reviewer. */
export function previewText(d: PreviewDiff): string {
  const out: string[] = [];
  const section = (title: string, lines: string[]) => {
    if (lines.length) out.push(`${title}:`, ...lines.map((l) => `  ${l}`), "");
  };
  section(
    "Blocking: problems this version can't ship with",
    d.blocking.map((p) => `[${p.page}] ${p.text} (${p.check})`),
  );
  section(
    "Approved actions sent back for a new yes (check each is a real change)",
    d.actions.changed
      .filter((c) => c.before.state === "approved" && c.after.state !== "approved")
      .map((c) => `${c.before.title}  (now ${c.after.state})`),
  );
  section(
    "New actions",
    d.actions.added.map(
      (a) => `${a.state} ${a.value ?? "-"}/yr  ${a.title}  | ${a.steps.join(" / ")}`,
    ),
  );
  section(
    "Actions gone",
    d.actions.removed.map((a) => `${a.state} ${a.title}`),
  );
  section(
    "Actions changed",
    d.actions.changed.map(
      (c) =>
        `${c.before.state} ${c.before.title}${c.before.title !== c.after.title ? ` -> ${c.after.title}` : ""}` +
        `${c.before.state !== c.after.state ? ` (now ${c.after.state})` : ""}` +
        `${JSON.stringify(c.before.steps) !== JSON.stringify(c.after.steps) ? `\n    steps: ${c.before.steps.join(" / ")}\n    now:   ${c.after.steps.join(" / ")}` : ""}`,
    ),
  );
  section(
    "Findings opened",
    d.findings.opened.map((f) => `${f.annual_cost}/yr  ${f.summary}`),
  );
  section(
    "Findings closed",
    d.findings.closed.map((f) => `${f.annual_cost}/yr  ${f.summary}`),
  );
  section(
    "Findings changed",
    d.findings.changed.map((c) => `${c.key}\n    was: ${c.before}\n    now: ${c.after}`),
  );
  section(
    "Screen problems cleared",
    d.problems.cleared.map((p) => `[${p.page}] ${p.text}`),
  );
  section(
    "Screen problems added (not blocking)",
    d.problems.added.filter((p) => p.fix !== "code").map((p) => `[${p.page}] ${p.text}`),
  );
  if (!out.length) out.push("No change to findings, actions or screen checks.", "");
  const changedCash = JSON.stringify(d.cash.before) !== JSON.stringify(d.cash.after);
  if (changedCash) section("Cash page before", d.cash.before);
  section(changedCash ? "Cash page after" : "Cash page (unchanged)", d.cash.after);
  section(
    "Screen problems still open",
    d.problems.open.map((p) => `[${p.page}] ${p.text} (${p.fix})`),
  );
  section(
    "Your whole action list after this version",
    d.list.map((a) => `${a.state} ${a.value ?? "-"}/yr  ${a.title}  | ${a.steps.join(" / ")}`),
  );
  return out.join("\n");
}

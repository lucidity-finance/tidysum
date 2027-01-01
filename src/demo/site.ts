import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Big from "big.js";
import { BENEFICIARY, RENEWAL } from "./history.js";
import { DEMO_AGE } from "./household.js";

/** The page's GET endpoints, as the page asks for them; each is saved as api/<name>.json. */
export const SNAPSHOT_ENDPOINTS = [
  "items",
  "proposals",
  "actions",
  "misallocations",
  "products",
  "cash-history",
  "cards",
  "spending",
  "allocation",
  "styles",
  "activity",
] as const;

/**
 * What a first-time visitor sees of the household: the few things anyone understands, so how
 * Tidysum works shows through. Everything else the detectors found stays in `tidysum demo`.
 */
const SHOWN = {
  /** Waiting for approval. */
  queue: ["spare_cash", "deposit_rate", "fund_fee", "brokerage_cash"],
  /** Approved, and waiting for its day: a card in the mail, a policy about to renew. */
  scheduled: ["card_wallet:paypal-debit", RENEWAL],
  /** Already done by the agent. */
  finished: ["duplicate_recurring", "price_increase", BENEFICIARY],
};

/** Pages the online demo leaves out; a link to one opens Actions. */
const LEFT_OUT = ["bonuses", "agent", "for-agents"];

/**
 * Hides what the page draws whatever the data: the tabs of the pages left out, the small print on
 * the autopays, the choice of bank, the switch for amounts and removing a card, which a snapshot
 * can't answer, and how the buffer counts toward the investment mix.
 */
const ONLINE_CSS = `
      .tabs [data-nav="bonuses"], .tabs [data-nav="agent"], .action-choice, .rc-filter, .rc-foot,
      .mix-tools, .bank-cash, .buffer-mix, .buffer-standing, .held > .btn-icon { display: none; }
    `;

/** An API answer, as far as trimming reads it. */
// biome-ignore lint/suspicious/noExplicitAny: each endpoint has its own shape, and the page reads it.
type Answer = any;

/** Whether a finding is one of `list`: a detector, or one finding of it. */
const among = (list: string[], key: string | null | undefined) =>
  list.some((k) => key === k || key?.startsWith(`${k}:`));
const sum = (amounts: string[]) => amounts.reduce((t, a) => t.plus(a), new Big(0)).toFixed(2);

/** What an action goes by in SHOWN: its finding, or its title when no finding is behind it. */
const named = (a: Answer): string => a.finding_key ?? a.title;

/**
 * One endpoint's answer cut down for the online demo. The figures left are the household's own,
 * and every page drops the same things, so no page mentions what another doesn't show. Null leaves
 * a part of a page out.
 */
export function trimForVisitors(name: string, body: Answer): Answer {
  const kept = (key: string) => among(Object.values(SHOWN).flat(), key);
  switch (name) {
    case "actions": {
      const only = (list: Answer[], keys: string[]) => list.filter((a) => among(keys, named(a)));
      return {
        ...body,
        queue: only(body.queue, SHOWN.queue).sort(
          (a, b) => Number(b.expected_annual_value) - Number(a.expected_annual_value),
        ),
        extras: [],
        in_progress: [],
        scheduled: only(body.scheduled, SHOWN.scheduled),
        finished: only(body.finished, SHOWN.finished),
      };
    }
    case "proposals":
      return {
        ...body,
        proposals: body.proposals.filter((p: Answer) => kept(named(p))),
      };
    case "misallocations": {
      // Only what still waits: what the agent finished is on Actions, under Done.
      const items = body.items.filter((m: Answer) =>
        among([...SHOWN.queue, ...SHOWN.scheduled], m.key),
      );
      const open = sum(items.map((m: Answer) => m.annual_cost));
      return {
        ...body,
        items,
        annual_cost: open,
        totals: { ...body.totals, open_annual_cost: open },
        held: [],
        warnings: [],
        not_covered: [],
        bonus_plan: null,
      };
    }
    case "products": {
      // Without the IRA cash waiting on a Roth conversion: that suggestion isn't shown.
      const places = (body.elsewhere?.places ?? []).filter((p: Answer) => !p.to_roth);
      return {
        ...body,
        plan: {
          ...body.plan,
          moves: body.plan.moves.filter((m: Answer) => kept(m.finding_key)),
        },
        elsewhere: { ...body.elsewhere, total: sum(places.map((p: Answer) => p.amount)), places },
        watching: null,
        benchmark: null,
        assumptions: [],
      };
    }
    case "spending": {
      // Without the agent's advice to cancel one: that suggestion isn't shown.
      const recurring = body.recurring
        .filter((r: Answer) => r.kind === "subscription")
        .map((r: Answer) => (r.review?.verdict === "cancel" ? { ...r, review: null } : r));
      return {
        ...body,
        recurring,
        recurring_yearly: sum(recurring.map((r: Answer) => r.yearly)),
        payments: [],
        assumptions: [],
      };
    }
    case "allocation":
      return {
        ...body,
        new_money: { ...body.new_money, catch_up: null },
        counted_once: [],
      };
    case "activity":
      return { ...body, events: [] };
    case "cards":
      // The cards held and the ones that would pay more; not credit limits and scores. A card whose
      // rate is one shop's stays out: the page names it by category, which reads as every shop's.
      return {
        ...body,
        recommendations: body.recommendations?.filter(
          (c: Answer) => c.card_id !== "amazon-prime-visa",
        ),
        credit: null,
        warnings: [],
        assumptions: [],
      };
    case "cash-history":
      return null;
    default:
      return body;
  }
}

/**
 * Drops a scheduled action its style has no finding for: one the household approved outlives a
 * style that wouldn't suggest it, such as a card under "no credit cards".
 */
export function onlyFound(actions: Answer, proposals: Answer, found: Answer): void {
  const open = new Set(found.items.map((m: Answer) => m.key));
  const gone = (a: Answer) =>
    a.finding_key && among(SHOWN.scheduled, a.finding_key) && !open.has(a.finding_key);
  actions.scheduled = actions.scheduled.filter((a: Answer) => !gone(a));
  proposals.proposals = proposals.proposals.filter((p: Answer) => !gone(p));
}

const WEB = new URL("../server/web/", import.meta.url);

/** The website, whose visit counting the online demo shares. */
const SITE_PAGE = new URL("../../site/index.html", import.meta.url);

/**
 * The website's `<script id="analytics">` block with the comment above it, for the online demo's
 * head. Empty when this copy of Tidysum has no site/ folder; an error when the page has no block.
 */
export async function siteAnalytics(page: URL = SITE_PAGE): Promise<string> {
  const html = await readFile(page, "utf8").catch(() => null);
  if (html === null) return "";
  const script = html.indexOf('<script id="analytics">');
  const start = script < 0 ? -1 : html.lastIndexOf("<!--", script);
  if (start < 0) throw new Error("site/index.html has no analytics block for the online demo");
  return html.slice(start, html.indexOf("</script>", script) + "</script>".length);
}

/** Where the website and its pictures live: a link preview's picture needs its full address. */
const SITE_URL = "https://lucidity-finance.github.io/tidysum/";

/** What a chat or a social post shows for a link to the online demo. */
const LINK_PREVIEW = `<title>Tidysum: try the live demo</title>
    <meta name="description" content="Look around a made-up person's money, see what Tidysum would do better, and approve it. No sign-up, nothing saved." />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Tidysum" />
    <meta property="og:url" content="${SITE_URL}demo/" />
    <meta property="og:title" content="Try the Tidysum live demo" />
    <meta property="og:description" content="Look around a made-up person's money, see what Tidysum would do better, and approve it. No sign-up, nothing saved." />
    <meta property="og:image" content="${SITE_URL}assets/social-demo.png" />
    <meta property="og:image:width" content="1280" />
    <meta property="og:image:height" content="640" />
    <meta property="og:image:alt" content="Tidysum's Actions page for a made-up person, with changes waiting for approval" />
    <meta name="twitter:card" content="summary_large_image" />`;

/**
 * Loaded before app.js on the online demo: answers the page's API calls from the saved snapshot.
 * Approve, No thanks, Withdraw approval, Mark done and reordering work in the visitor's browser
 * only: they change the page's copy of the actions, so the whole flow can be tried, and a reload
 * starts over. Picking a money style switches to that style's snapshot, keeping what was decided. None of it is saved or sent to anyone's agent; the page only counts visits, with the
 * website's analytics block. Every other change is refused, in plain words. `keepers` are the styles
 * that leave the mix or the cushion as it is, so what they come to depends on the style before.
 */
const staticJs = (
  styles: string[],
  keepers: string[],
) => `// Tidysum's online demo: the real page, reading a saved snapshot of a made-up household.
// What a visitor approves or turns down lives in this tab only; reloading starts over.
(() => {
  // Pages this demo leaves out: old links to them open Actions.
  const home = () => {
    if (${JSON.stringify(LEFT_OUT)}.includes(location.hash.slice(1))) history.replaceState(null, "", "#actions");
  };
  home();
  addEventListener("hashchange", home);
  const realFetch = window.fetch.bind(window);
  // Each money style has its own snapshot, in api/<style>/: the same household under its rules.
  // One that keeps the mix or cushion it finds has one per style before it: api/<before>/<style>/.
  let folder = "api/";
  const saved = new Map();
  const read = (name) => {
    if (!saved.has(name)) {
      saved.set(name, realFetch(folder + name + ".json").then((r) => (r.ok ? r.json() : undefined)));
    }
    return saved.get(name);
  };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const refuse = () =>
    reply(
      { error: "This is a demo, so that can't be changed here. Install Tidysum to use it with your own accounts." },
      403,
    );
  const STYLES = ${JSON.stringify(styles)};
  const KEEPERS = ${JSON.stringify(keepers)};
  const LISTS = ["queue", "extras", "in_progress", "scheduled", "finished"];
  const find = (actions, test) => LISTS.flatMap((list) => actions[list] || []).find(test);
  const take = (actions, id) => {
    for (const list of LISTS) {
      const i = (actions[list] || []).findIndex((a) => a.id === id);
      if (i >= 0) return actions[list].splice(i, 1)[0];
    }
    return null;
  };
  const setProposal = async (id, state, at) => {
    const p = await read("proposals");
    const row = p && (p.proposals || []).find((x) => x.id === id);
    if (row) Object.assign(row, { state, decided_at: at });
  };
  const decide = async (actions, id, what, at) => {
    const a = take(actions, id);
    if (!a) return reply({ error: "No action with that id in that state." }, 404);
    const extra = String(a.finding_key || "").startsWith("welcome_bonus:");
    if (what === "approve") {
      Object.assign(a, { state: "approved", decided_at: at, snoozed_until: null });
      const later = a.timing === "scheduled" || a.timing === "waiting";
      actions[later ? "scheduled" : "in_progress"].unshift(a);
      await setProposal(id, "approved", at);
      return reply({ ok: true, agent_at: null });
    }
    if (what === "unapprove") {
      Object.assign(a, { state: "proposed", decided_at: null, progress: null });
      actions[extra ? "extras" : "queue"].push(a);
      await setProposal(id, "proposed", null);
    } else if (what === "done") {
      Object.assign(a, { state: "done", decided_at: at, done_by: "admin" });
      actions.finished.unshift(a);
      await setProposal(id, "done", at);
    } else {
      // No thanks: it leaves the lists; the reason, if any, would go to the owner's agent.
      await setProposal(id, "dismissed", at);
    }
    return reply({ ok: true });
  };
  // What the visitor decided so far, by finding, to do again on another style's snapshot.
  const decided = [];
  const useStyle = async (style) => {
    const before = folder;
    const now = ((await read("styles")) || {}).current;
    const from = now && now.id !== style && KEEPERS.includes(style) ? now.id + "/" : "";
    folder = "api/" + from + style + "/";
    saved.clear();
    const actions = await read("actions");
    if (!actions) {
      folder = before;
      saved.clear();
      return refuse();
    }
    for (const d of decided) {
      const a = find(actions, (x) => x.finding_key === d.key);
      if (a) await decide(actions, a.id, d.what, d.at);
    }
    return reply({ ok: true, applied: true });
  };
  window.fetch = async (input, init) => {
    const path = typeof input === "string" ? input : "";
    if (!path.startsWith("/api/")) return realFetch(input, init);
    const name = path.slice(5).split("?")[0];
    if (!init || !init.method || init.method === "GET") {
      const body = await read(name);
      return body === undefined ? reply({ error: "Not in this demo." }, 404) : reply(body);
    }
    const body = init.body ? JSON.parse(init.body) : {};
    // (No regular expressions here: this file is a template literal, which eats backslashes.)
    const [what, id, decision] = name.split("/");
    if (what === "proposals" && ["approve", "dismiss", "done", "unapprove"].includes(decision)) {
      const actions = await read("actions");
      if (!actions) return refuse();
      const at = new Date().toISOString();
      const a = find(actions, (x) => x.id === id);
      if (a) decided.push({ key: a.finding_key, what: decision, at });
      return decide(actions, id, decision, at);
    }
    if (name === "policy/style" && STYLES.includes(body.id)) return useStyle(body.id);
    if (name === "actions/order") {
      const actions = await read("actions");
      const ids = Array.isArray(body.ids) ? body.ids : [];
      for (const list of ["queue", "in_progress"]) {
        const rank = (a) => (ids.indexOf(a.id) < 0 ? Infinity : ids.indexOf(a.id));
        actions[list].sort((a, b) => rank(a) - rank(b));
      }
      return reply({ ok: true, placed: ids.length });
    }
    return refuse();
  };
})();
`;

/**
 * Writes the online demo into `outDir`: the app's own page with relative asset paths, the snapshot loader,
 * and one JSON file per endpoint, read from `request` (the demo app, in process): once for the
 * household as it is, and once under each money style, picked the way an owner would. A style that
 * keeps the mix or the cushion it finds is also saved as picked after each other style.
 * `ownRules` puts the household's own rules back, so each style starts from them.
 */
export async function writeDemoSite(
  request: (path: string, init?: RequestInit) => Promise<Response>,
  outDir: string,
  ownRules: () => Promise<unknown>,
): Promise<void> {
  const answer = async (path: string, init?: RequestInit): Promise<Answer> => {
    const res = await request(path, init);
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  };
  const snapshot = async (folder: string) => {
    await mkdir(folder, { recursive: true });
    const bodies = new Map<string, Answer>();
    for (const name of SNAPSHOT_ENDPOINTS) {
      const query = name === "styles" ? `?age=${DEMO_AGE}` : "";
      bodies.set(name, trimForVisitors(name, await answer(`/api/${name}${query}`)));
    }
    // The page tells visitors this copy can't be changed.
    bodies.get("items").demo = "online";
    onlyFound(bodies.get("actions"), bodies.get("proposals"), bodies.get("misallocations"));
    for (const [name, body] of bodies) {
      await writeFile(join(folder, `${name}.json`), JSON.stringify(body));
    }
  };
  await snapshot(join(outDir, "api"));
  const listed: Answer[] = (await answer("/api/styles")).styles;
  const styles: string[] = listed.map((s) => s.id);
  const keepers: string[] = listed
    .filter((s) => s.keeps?.includes("allocation") || s.keeps?.includes("cash"))
    .map((s) => s.id);
  const pick = (id: string) =>
    answer("/api/policy/style", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, age: DEMO_AGE }),
    });
  for (const id of styles) {
    await ownRules();
    await pick(id);
    await snapshot(join(outDir, "api", id));
    for (const next of keepers) {
      if (next === id) continue;
      await ownRules();
      await pick(id);
      await pick(next);
      await snapshot(join(outDir, "api", id, next));
    }
  }
  const html = (await readFile(new URL("index.html", WEB), "utf8"))
    .replaceAll('href="/favicon.svg"', 'href="favicon.svg"')
    .replaceAll('src="/favicon.svg"', 'src="favicon.svg"')
    .replace("<title>Tidysum</title>", () => LINK_PREVIEW)
    .replace('href="/icon-180.png"', 'href="icon-180.png"')
    // The manifest is for the app people run: installed from here, it would open a page that isn't there.
    .replace('<link rel="manifest" href="/manifest.webmanifest" />', "")
    .replace(
      '<link rel="stylesheet" href="/app.css" />',
      () => `<link rel="stylesheet" href="app.css" />\n    <style>${ONLINE_CSS}</style>`,
    )
    .replace(
      '<script src="/app.js"></script>',
      '<script src="static.js"></script>\n    <script src="app.js"></script>',
    );
  if (!html.includes('src="static.js"')) throw new Error("index.html changed: can't add static.js");
  if (!html.includes("og:image")) throw new Error("index.html changed: can't add the link preview");
  const analytics = await siteAnalytics();
  await writeFile(
    join(outDir, "index.html"),
    analytics ? html.replace("</head>", `${analytics}\n  </head>`) : html,
  );
  await writeFile(join(outDir, "static.js"), staticJs(styles, keepers));
  for (const f of ["app.js", "app.css", "favicon.svg", "icon-180.png", "source-serif-4.woff2"]) {
    await copyFile(new URL(f, WEB), join(outDir, f));
  }
}

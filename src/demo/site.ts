import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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
  "research",
  "instructions",
  "styles",
  "activity",
  "notes",
  "tools",
  "agent/log",
] as const;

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

/**
 * The made-up person's age, for the money styles whose mix follows it: a static page can't ask.
 * Their 401(k) is in a 2055 target-date fund, which fits someone born around 1990.
 */
const DEMO_AGE = 36;

/**
 * Loaded before app.js on the online demo: answers the page's API calls from the saved snapshot.
 * Approve, No thanks, Withdraw approval, Mark done and reordering work in the visitor's browser
 * only: they change the page's copy of the actions, so the whole flow can be tried, and a reload
 * starts over. None of it is saved or sent to anyone's agent; the page only counts visits, with the
 * website's analytics block. Every other change is refused, in plain words.
 */
const STATIC_JS = `// Tidysum's online demo: the real page, reading a saved snapshot of a made-up household.
// What a visitor approves or turns down lives in this tab only; reloading starts over.
(() => {
  const realFetch = window.fetch.bind(window);
  const saved = new Map();
  const read = (name) => {
    if (!saved.has(name)) {
      saved.set(name, realFetch("api/" + name + ".json").then((r) => (r.ok ? r.json() : null)));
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
  const LISTS = ["queue", "extras", "in_progress", "scheduled", "finished"];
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
  const decide = async (id, what, body) => {
    const actions = await read("actions");
    if (!actions) return refuse();
    const at = new Date().toISOString();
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
      void body;
    }
    return reply({ ok: true });
  };
  window.fetch = async (input, init) => {
    const path = typeof input === "string" ? input : "";
    if (!path.startsWith("/api/")) return realFetch(input, init);
    const name = path.slice(5).split("?")[0];
    if (!init || !init.method || init.method === "GET") {
      const body = await read(name);
      return body ? reply(body) : reply({ error: "Not in this demo." }, 404);
    }
    const body = init.body ? JSON.parse(init.body) : {};
    // (No regular expressions here: this file is a template literal, which eats backslashes.)
    const [what, id, decision] = name.split("/");
    if (what === "proposals" && ["approve", "dismiss", "done", "unapprove"].includes(decision)) {
      return decide(id, decision, body);
    }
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
 * Writes the online demo into `outDir`: the page with relative asset paths, the snapshot loader,
 * and one JSON file per endpoint, read from `request` (the demo app, in process).
 */
export async function writeDemoSite(
  request: (path: string) => Promise<Response>,
  outDir: string,
): Promise<void> {
  await mkdir(join(outDir, "api"), { recursive: true });
  for (const name of SNAPSHOT_ENDPOINTS) {
    const query = { styles: `?age=${DEMO_AGE}`, "agent/log": "?all=1" }[name as string] ?? "";
    const res = await request(`/api/${name}${query}`);
    if (!res.ok) throw new Error(`/api/${name}: ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    // The page tells visitors this copy can't be changed.
    if (name === "items") body.demo = "online";
    await mkdir(dirname(join(outDir, "api", `${name}.json`)), { recursive: true });
    await writeFile(join(outDir, "api", `${name}.json`), JSON.stringify(body));
  }
  const html = (await readFile(new URL("index.html", WEB), "utf8"))
    .replaceAll('href="/favicon.svg"', 'href="favicon.svg"')
    .replaceAll('src="/favicon.svg"', 'src="favicon.svg"')
    .replace('href="/app.css"', 'href="app.css"')
    .replace(
      '<script src="/app.js"></script>',
      '<script src="static.js"></script>\n    <script src="app.js"></script>',
    );
  if (!html.includes('src="static.js"')) throw new Error("index.html changed: can't add static.js");
  const analytics = await siteAnalytics();
  await writeFile(
    join(outDir, "index.html"),
    analytics ? html.replace("</head>", `${analytics}\n  </head>`) : html,
  );
  await writeFile(join(outDir, "static.js"), STATIC_JS);
  for (const f of ["app.js", "app.css", "favicon.svg", "source-serif-4.woff2"]) {
    await copyFile(new URL(f, WEB), join(outDir, f));
  }
}

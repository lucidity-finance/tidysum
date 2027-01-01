import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { onlyFound, siteAnalytics, trimForVisitors, writeDemoSite } from "../src/demo/site.js";
import { INDEX_HTML } from "../src/server/page.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** Every endpoint's lists, empty, so the page can be written without a household. */
const EMPTY = {
  queue: [],
  in_progress: [],
  scheduled: [],
  finished: [],
  styles: [],
  proposals: [],
  items: [],
  plan: { moves: [] },
  recurring: [],
};

describe("what the online demo leaves out", () => {
  it("drops an approved action the picked style has no finding for", () => {
    const card = { finding_key: "card_wallet:paypal-debit" };
    const rate = { finding_key: "deposit_rate:r" };
    const renewal = { finding_key: null };
    const actions = { scheduled: [card, renewal] };
    const spotify = { finding_key: "recurring_duplicate:spotify" };
    const proposals = { proposals: [card, rate, renewal, spotify] };
    onlyFound(actions, proposals, { items: [{ key: "deposit_rate:r" }] });
    expect(actions.scheduled).toEqual([renewal]);
    expect(proposals.proposals).toEqual([rate, renewal, spotify]);
  });

  it("drops the same findings everywhere, and sums only what's left", () => {
    const actions = trimForVisitors("actions", {
      queue: [
        { finding_key: "spare_cash", expected_annual_value: "932.89" },
        { finding_key: "recurring_cancel:gym", expected_annual_value: "539.88" },
        { finding_key: "deposit_rate:r", expected_annual_value: "166.00" },
        { finding_key: "card_wallet:x-card", expected_annual_value: "119.63" },
      ],
      extras: [{ finding_key: "welcome_bonus:a" }],
      in_progress: [{ finding_key: "new_money" }],
      scheduled: [
        { finding_key: "retirement_rate:a" },
        {
          finding_key: "card_wallet:paypal-debit",
          state: "approved",
        },
      ],
      finished: [{ finding_key: "duplicate_recurring:spotify" }, { finding_key: null }],
    });
    // Biggest first.
    expect(actions.queue.map((a: { finding_key: string }) => a.finding_key)).toEqual([
      "spare_cash",
      "deposit_rate:r",
    ]);
    expect(actions).toMatchObject({
      extras: [],
      in_progress: [],
      scheduled: [{ finding_key: "card_wallet:paypal-debit", state: "approved" }],
      finished: [{ finding_key: "duplicate_recurring:spotify" }],
    });
    const mis = trimForVisitors("misallocations", {
      items: [
        { key: "spare_cash", annual_cost: "932.89" },
        { key: "recurring_cancel:gym", annual_cost: "539.88" },
        { key: "deposit_rate:a", annual_cost: "420.00" },
      ],
      totals: {},
    });
    expect(mis.items).toHaveLength(2);
    expect(mis.annual_cost).toBe("1352.89");
    const products = trimForVisitors("products", {
      plan: { moves: [{ finding_key: "deposit_rate:a" }, { finding_key: "roth_ira:2026" }] },
      elsewhere: {
        total: "11435.42",
        places: [
          { account_id: "r", amount: "3860.42", to_roth: false },
          { account_id: "ira", amount: "7575.00", to_roth: true },
        ],
      },
    });
    expect(products.elsewhere).toEqual({
      total: "3860.42",
      places: [{ account_id: "r", amount: "3860.42", to_roth: false }],
    });
  });

  it("saves the household under each money style, each from its own rules", async () => {
    const out = await mkdtemp(join(tmpdir(), "tidysum-demo-site-"));
    dirs.push(out);
    let rules = "own";
    await writeDemoSite(
      (_path, init) => {
        if (init?.method === "POST") rules += `>${JSON.parse(String(init.body)).id}`;
        return Promise.resolve(
          Response.json({
            ...EMPTY,
            styles: [
              { id: "calm", keeps: ["allocation"] },
              { id: "bold", keeps: [] },
            ],
            rules,
          }),
        );
      },
      out,
      async () => {
        rules = "own";
      },
    );
    const saved = async (folder: string) =>
      JSON.parse(await readFile(join(out, "api", folder, "allocation.json"), "utf8")).rules;
    expect(await saved(".")).toBe("own");
    expect(await saved("calm")).toBe("own>calm");
    expect(await saved("bold")).toBe("own>bold");
    // Calm keeps the mix it finds, so after bold it keeps bold's.
    expect(await saved("bold/calm")).toBe("own>bold>calm");
    await expect(saved("calm/bold")).rejects.toThrow(/ENOENT/);

    // The page's loader goes to the same place: calm picked after bold is bold's calm.
    const asked: string[] = [];
    const window = {
      fetch: async (path: string) => {
        asked.push(path);
        const id = path.split("/").at(-2);
        return Response.json({ ...EMPTY, current: id === "api" ? null : { id } });
      },
    };
    const browser = { location: { hash: "" }, history: {}, addEventListener: () => {} };
    new Function("window", ...Object.keys(browser), await readFile(join(out, "static.js"), "utf8"))(
      window,
      ...Object.values(browser),
    );
    const call = window.fetch as (path: string, init?: RequestInit) => Promise<Response>;
    const went = async (id: string) => {
      await call("/api/policy/style", { method: "POST", body: JSON.stringify({ id }) });
      await call("/api/allocation");
      return asked.at(-1);
    };
    expect(await went("calm")).toBe("api/calm/allocation.json");
    expect(await went("bold")).toBe("api/bold/allocation.json");
    expect(await went("calm")).toBe("api/bold/calm/allocation.json");
    expect(await readFile(join(out, "static.js"), "utf8")).toContain('["calm","bold"]');

    // A link to the demo shows a title and a picture, and every file the page names is there.
    const page = await readFile(join(out, "index.html"), "utf8");
    expect(page).toContain('property="og:title" content="Try the Tidysum live demo"');
    const picture = page.match(/property="og:image" content="https:[^"]*[/]assets[/]([^"]+)"/)?.[1];
    await readFile(new URL(`../docs/assets/${picture}`, import.meta.url));
    await readFile(join(out, "icon-180.png"));
    expect(page).not.toMatch(/(href|src)="[/]/);
  });
});

describe("visit counting on the website", () => {
  it("keeps nothing in the browser and records nothing for visitors in Europe", async () => {
    const block = await siteAnalytics();
    expect(block).toMatch(/^<!--/);
    expect(block).toMatch(/<\/script>$/);
    expect(block).toContain('persistence: europe ? "memory" : "localStorage+cookie"');
    expect(block).toContain("disable_session_recording: europe");
    expect(block).toContain("maskAllInputs: true");
  });

  it("goes into the online demo's head, but never into the app people run with real accounts", async () => {
    const out = await mkdtemp(join(tmpdir(), "tidysum-demo-site-"));
    dirs.push(out);
    await writeDemoSite(
      () => Promise.resolve(Response.json(EMPTY)),
      out,
      async () => {},
    );
    const html = await readFile(join(out, "index.html"), "utf8");
    const head = html.slice(0, html.indexOf("</head>"));
    expect(head).toContain(await siteAnalytics());
    expect(INDEX_HTML).not.toMatch(/posthog|analytics/i);
  });

  it("is left out when this copy has no website, and missing it on the website is an error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tidysum-site-"));
    dirs.push(dir);
    expect(await siteAnalytics(new URL(`file://${join(dir, "nope.html")}`))).toBe("");
    const page = join(dir, "index.html");
    await writeFile(page, "<html><head></head></html>");
    await expect(siteAnalytics(new URL(`file://${page}`))).rejects.toThrow(/no analytics block/);
  });
});

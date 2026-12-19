import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { siteAnalytics, writeDemoSite } from "../src/demo/site.js";
import { INDEX_HTML } from "../src/server/page.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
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
    await writeDemoSite(() => Promise.resolve(Response.json({})), out);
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

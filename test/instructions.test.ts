import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import { financialPlan } from "../src/db/schema.js";
import {
  addDecision,
  clearInstructions,
  hasInstructions,
  instructionsForPage,
  readInstructions,
  setInstructions,
} from "../src/instructions/instructions.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import { ownerUserId } from "./users.js";

const owner = connect(inject("databaseUrl"));
const userId = await ownerUserId(owner.db);
const agentDb = connectAgent(inject("databaseUrl"), userId);

describe("instructions storage", () => {
  afterEach(async () => {
    await owner.db.delete(financialPlan).where(eq(financialPlan.userId, userId));
  });
  afterAll(async () => {
    await agentDb.end();
    await owner.close();
  });

  it("is 'none' until the owner sets one", async () => {
    expect(await readInstructions(agentDb)).toEqual({ state: "none" });
    expect(instructionsForPage(await readInstructions(agentDb))).toEqual({ state: "none" });
  });

  it("stores one plan per user, replaced whole, readable but not writable by agents", async () => {
    await setInstructions(owner.db, userId, "# Plan\r\n\r\nFirst.\r\n");
    await setInstructions(owner.db, userId, "# Plan\n\nSecond.\n");
    const r = await readInstructions(agentDb);
    expect(r).toMatchObject({ state: "ready", markdown: "# Plan\n\nSecond." });
    expect(instructionsForPage(r)).toMatchObject({
      state: "ready",
      markdown: "# Plan\n\nSecond.",
    });
    await expect(agentDb.query("update financial_plan set markdown = 'x'")).rejects.toThrow(
      /read-only transaction|permission denied/,
    );
  });

  it("refuses empty instructions; clearing removes them", async () => {
    await expect(setInstructions(owner.db, userId, "  \n ")).rejects.toThrow(/empty/);
    await setInstructions(owner.db, userId, "Keep $5,000 in checking.");
    expect(await hasInstructions(owner.db, userId)).toBe(true);
    await clearInstructions(owner.db, userId);
    expect(await hasInstructions(owner.db, userId)).toBe(false);
    expect(await readInstructions(agentDb)).toEqual({ state: "none" });
  });

  it("adds each decision the owner made elsewhere once, under What I decided", async () => {
    await setInstructions(
      owner.db,
      userId,
      "# Plan\n\nKeep bills money in savings.\n\n## Notes\n\nNone.",
    );
    const by = "claude";
    expect(
      await addDecision(owner.db, userId, {
        text: "No minimum in checking.",
        on: "2026-12-04",
        by,
      }),
    ).toBe(true);
    expect(
      await addDecision(owner.db, userId, {
        text: "No  minimum in checking. ",
        on: "2026-12-05",
        by,
      }),
    ).toBe(false);
    expect(
      await addDecision(owner.db, userId, {
        text: "Spare cash goes to the brokerage.",
        on: "2026-12-05",
        by,
      }),
    ).toBe(true);
    const r = await readInstructions(agentDb);
    expect(r).toMatchObject({
      markdown:
        "# Plan\n\nKeep bills money in savings.\n\n## Notes\n\nNone.\n\n## What I decided\n\n" +
        "- 2026-12-04: No minimum in checking.\n- 2026-12-05: Spare cash goes to the brokerage.",
    });
    // Said again after something else: it moves to the end with the new date, so the newest line
    // is what the owner wants now.
    expect(
      await addDecision(owner.db, userId, {
        text: "No minimum in checking.",
        on: "2026-12-07",
        by,
      }),
    ).toBe(true);
    expect(await readInstructions(agentDb)).toMatchObject({
      markdown:
        "# Plan\n\nKeep bills money in savings.\n\n## Notes\n\nNone.\n\n## What I decided\n\n" +
        "- 2026-12-05: Spare cash goes to the brokerage.\n- 2026-12-07: No minimum in checking.",
    });
    // A section in the middle keeps the headings after it.
    await setInstructions(
      owner.db,
      userId,
      "## What I decided\n\n- 2026-12-01: A.\n\n## Later\n\nB.",
    );
    await addDecision(owner.db, userId, { text: "C.", on: "2026-12-02", by });
    expect(await readInstructions(agentDb)).toMatchObject({
      markdown: "## What I decided\n\n- 2026-12-01: A.\n- 2026-12-02: C.\n\n## Later\n\nB.",
    });
    await clearInstructions(owner.db, userId);
    await addDecision(owner.db, userId, { text: "Only index funds.", on: "2026-12-06", by });
    expect(await readInstructions(agentDb)).toMatchObject({
      markdown: "## What I decided\n\n- 2026-12-06: Only index funds.",
    });
  });
});

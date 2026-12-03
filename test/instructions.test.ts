import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import { financialPlan } from "../src/db/schema.js";
import {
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
});

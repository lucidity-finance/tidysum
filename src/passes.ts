import { draftActions } from "./actions/actions.js";
import { dropSoldSales } from "./actions/ownSuggestion.js";
import { securitiesPath } from "./config.js";
import type { Db } from "./db/client.js";
import { loggable } from "./db/loggable.js";
import { readIdeas, restepIdeaActions } from "./ideas/ideas.js";
import type { AgentDb } from "./mcp/agentDb.js";
import type { ProductTools } from "./mcp/server.js";
import { loadCatalogs } from "./misallocation/detect.js";
import { refreshMisallocations } from "./misallocation/ledger.js";
import { readAllocation } from "./portfolio/allocation.js";
import { loadSecurityCatalogFile } from "./portfolio/securityCatalog.js";
import { readWorkplacePlans } from "./retirement/workplace.js";
import { recordScreenChecks } from "./screens/screens.js";
import { settleAutopaySwitches } from "./spending/autopays.js";

/** One person's accounts, and what the passes over them need. */
export interface Reassess {
  db: Db;
  agentDb: AgentDb;
  userId: string;
  products: ProductTools;
  today: () => string;
  /** Gives a broker just linked to the owner's agents (decision 0039), on their own computer. */
  addBrokers?: () => Promise<void>;
}

/**
 * What a server does after each sync and every hour, for one person: records what the data shows
 * is in the wrong place, then turns what's open into actions. A step that fails is logged and the
 * rest still run.
 */
export async function reassessUser({
  db,
  agentDb,
  userId,
  products,
  today,
  addBrokers,
}: Reassess): Promise<void> {
  await refreshMisallocations(db, agentDb, userId, await loadCatalogs(products), today())
    .then((r) => {
      if (r.found + r.changed + r.reopened + r.resolved + r.withdrawn > 0) {
        console.log(
          `misallocations: ${r.found} found, ${r.changed} changed, ${r.reopened} reopened, ` +
            `${r.resolved} resolved, ${r.withdrawn} withdrawn`,
        );
      }
    })
    .catch((err) => console.error("misallocation pass failed:", loggable(err)));
  // Then turn what's open into actions for the owner to decide, one at a time.
  await draftActions(
    db,
    userId,
    new Date(),
    await allocationNow(agentDb, today()),
    await readWorkplacePlans(agentDb),
  )
    .then((r) => {
      if (r.drafted + r.updated + r.superseded + r.confirmed + r.withdrawn > 0) {
        console.log(
          `actions: ${r.drafted} drafted, ${r.updated} updated, ${r.superseded} superseded, ` +
            `${r.confirmed} confirmed, ${r.withdrawn} withdrawn`,
        );
      }
    })
    .catch((err) => console.error("action pass failed:", loggable(err)));
  // Something an agent's waiting action would sell that the owner no longer holds.
  await dropSoldSales(db, agentDb, userId, today())
    .then((n) => n && console.log(`actions: ${n} without a sale of something no longer held`))
    .catch((err) => console.error("sold positions pass failed:", loggable(err)));
  // Suggested ideas still waiting for the owner take their idea's steps as they are now.
  await loadCatalogs(products)
    .then((all) => readIdeas(agentDb, all, today()))
    .then((ideas) => restepIdeaActions(db, userId, ideas))
    .then((n) => n && console.log(`ideas: ${n} waiting action(s) brought up to date`))
    .catch((err) => console.error("idea pass failed:", loggable(err)));
  // Autopays the owner moved: confirmed once a charge comes from the new account.
  await settleAutopaySwitches(db, agentDb, userId, today())
    .then((n) => n && console.log(`autopays: ${n} move${n === 1 ? "" : "s"} confirmed`))
    .catch((err) => console.error("autopay pass failed:", loggable(err)));
  await addBrokers?.().catch((err) => console.error("broker servers pass failed:", loggable(err)));
  // Last, with everything above settled: what any page now gets wrong (decision 0026).
  await recordScreenChecks(db, agentDb, userId, products, today())
    .then((r) => {
      if (r.found + r.cleared > 0) {
        console.log(
          `screens: ${r.found} problem(s) found, ${r.cleared} cleared, ${r.failing} open`,
        );
      }
    })
    .catch((err) => console.error("screen checks failed:", loggable(err)));
}

/** The allocation for the investing action; undefined (leave it alone) if it can't be read. */
export async function allocationNow(db: AgentDb, day: string) {
  try {
    return await readAllocation(db, await loadSecurityCatalogFile(securitiesPath()), day);
  } catch (err) {
    console.error("allocation read failed:", loggable(err));
    return undefined;
  }
}

import type { AgentDb } from "../mcp/agentDb.js";
import { readPreferences } from "../policy/store.js";
import type { SecurityCatalog } from "../portfolio/securityCatalog.js";
import { type CardCatalog, withoutCryptoRewards } from "../products/cardCatalog.js";
import type { Catalog } from "../products/catalog.js";
import { readAgentRegion } from "../users.js";
import { checkedCards, checkedDeposits, readFactChecks } from "./checks.js";
import { readFundFees } from "./read.js";

interface Loaders {
  loadCatalog: () => Promise<Catalog>;
  loadCardCatalog?: () => Promise<CardCatalog>;
  loadSecurityCatalog?: () => Promise<SecurityCatalog>;
}

/** Fills each catalog fund's missing expense ratio from the SEC's data; stated ones stay. */
export async function withSecFees(catalog: SecurityCatalog, db: AgentDb): Promise<SecurityCatalog> {
  // The SEC's data covers US funds; a Canadian ticker could name some other US fund.
  const missing = catalog.securities
    .filter((s) => !s.expense_ratio && (s.country ?? "US") === "US")
    .map((s) => s.ticker);
  const fees = await readFundFees(db, missing);
  if (fees.size === 0) return catalog;
  return {
    ...catalog,
    securities: catalog.securities.map((s) => {
      const fee = s.expense_ratio ? undefined : fees.get(s.ticker);
      return fee ? { ...s, expense_ratio: fee.expense_ratio } : s;
    }),
  };
}

/**
 * The catalogs as Tidysum uses them: the checked-in files, with agents' fact checks laid over the
 * deposit and card catalogs and the SEC's fees filling funds' missing expense ratios.
 */
export function withPublicFacts<T extends Loaders>(loaders: T, db: AgentDb): T {
  const { loadCatalog, loadCardCatalog, loadSecurityCatalog } = loaders;
  return {
    ...loaders,
    loadCatalog: async () => checkedDeposits(await loadCatalog(), await readFactChecks(db)),
    ...(loadCardCatalog
      ? {
          loadCardCatalog: async () =>
            checkedCards(await loadCardCatalog(), await readFactChecks(db)),
        }
      : {}),
    ...(loadSecurityCatalog
      ? { loadSecurityCatalog: async () => withSecFees(await loadSecurityCatalog(), db) }
      : {}),
  };
}

/**
 * The deposit and card catalogs cut down to the session user's country (src/region.ts): someone
 * in Canada is never offered a US bank account or card they couldn't open. Funds stay whole:
 * what a fund holds is a fact wherever the reader lives.
 */
export function forUserRegion<T extends Loaders>(loaders: T, db: AgentDb): T {
  const { loadCatalog, loadCardCatalog } = loaders;
  return {
    ...loaders,
    loadCatalog: async () => {
      const [catalog, { country }] = await Promise.all([loadCatalog(), readAgentRegion(db)]);
      return { ...catalog, products: catalog.products.filter((p) => p.country === country) };
    },
    ...(loadCardCatalog
      ? {
          loadCardCatalog: async () => {
            const [catalog, { country }] = await Promise.all([
              loadCardCatalog(),
              readAgentRegion(db),
            ]);
            return { ...catalog, cards: catalog.cards.filter((c) => c.country === country) };
          },
        }
      : {}),
  };
}

/**
 * The card catalog as the session user's own rules allow (policy `preferences`): with crypto left
 * out, cards paying rewards in crypto earn nothing (withoutCryptoRewards), so the Spending page, the
 * agent's card tools and the findings all agree.
 */
export function forOwnerPreferences<T extends Loaders>(loaders: T, db: AgentDb): T {
  const { loadCardCatalog } = loaders;
  if (!loadCardCatalog) return loaders;
  return {
    ...loaders,
    loadCardCatalog: async () => {
      const [catalog, prefs] = await Promise.all([loadCardCatalog(), readPreferences(db)]);
      return prefs.no_crypto ? withoutCryptoRewards(catalog) : catalog;
    },
  };
}

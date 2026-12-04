import { readFile } from "node:fs/promises";
import Big from "big.js";
import { z } from "zod";

// Welcome bonuses (decision 0029): what a bank, brokerage or card issuer pays a new customer for
// opening an account and doing something with it. A checked-in file like the other catalogs:
// every number comes from the provider's own offer page (source_url, verified_on). What forums
// report (what counts as a direct deposit, who got denied) lives apart, in `community`, with its
// source, and never changes a number. No offer here pays Tidysum anything (decision 0002).

const amount = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/, "must be a decimal string like 400.00");
const isoDate = z.iso.date();
const https = z.url().refine((u) => u.startsWith("https://"), "must be https");

export const bonusKinds = ["bank", "brokerage", "card"] as const;
export type BonusKind = (typeof bonusKinds)[number];

/**
 * What earns the bonus. direct_deposit: paychecks (or other payroll-style deposits) adding up to a
 * tier's `needs` within the window; deposit: new money or securities moved in within the window;
 * card_spend: purchases on the new card within the window.
 */
const Requirement = z
  .object({
    type: z.enum(["direct_deposit", "deposit", "card_spend"]),
    within_days: z.number().int().min(1).max(400),
    /** Whether the window runs from opening the account, or from the first direct deposit. */
    starts: z.enum(["opening", "first_deposit"]).default("opening"),
    /** Direct deposits: how many separate deposits it takes, at least. */
    count: z.number().int().min(1).max(12).optional(),
    /** Direct deposits: each of those deposits must be at least this. */
    each_at_least: amount.optional(),
    /** The provider's own wording, shortened. */
    text: z.string().min(1).max(300),
  })
  .strict();

/** Bonus tiers, lowest first: reaching `needs` earns `amount` (dollars, or points' cash value). */
const Tiers = z
  .array(
    z
      .object({
        needs: amount,
        amount,
        /** A bonus paid in points: how many. `amount` is then their cash value. */
        points: z.number().int().min(1).optional(),
      })
      .strict(),
  )
  .min(1)
  .refine(
    (t) => t.every((tier, i) => i === 0 || new Big(tier.needs).gt(t[i - 1]?.needs ?? 0)),
    "tiers must be in increasing order of what they need",
  );

const Community = z
  .object({
    note: z.string().min(1).max(300),
    source_url: https,
    seen_on: isoDate,
  })
  .strict();

const Offer = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,60}$/),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .default("US"),
    kind: z.enum(bonusKinds),
    provider: z.string().min(1).max(100),
    /** Lowercase fragments of the institution name a data source reports for this provider. */
    institutions: z.array(z.string().regex(/^[a-z0-9 .&'*-]{3,60}$/)).min(1),
    name: z.string().min(1).max(100),
    /** Cards: the card in catalog/credit-cards.json, so its rewards and fee are known. */
    card_id: z
      .string()
      .regex(/^[a-z0-9-]{1,60}$/)
      .optional(),
    bonus: Tiers,
    requirement: Requirement,
    /** Days from opening by which the bonus has been paid, at the latest, per the terms. */
    paid_by_day: z.number().int().min(1).max(500),
    /** The account must stay open this many days from opening (or the bonus can be taken back). */
    keep_open_days: z.number().int().min(1).max(2000).optional(),
    /** A fee for closing the account early, and before which day from opening it applies. */
    early_close: z
      .object({ fee: amount, within_days: z.number().int().min(1).max(2000) })
      .strict()
      .optional(),
    /** Deposits: the money has to stay this many days. */
    hold_days: z.number().int().min(1).max(2000).optional(),
    /** Bank accounts: the monthly fee, when the provider's page states it. */
    monthly_fee: amount.optional(),
    fee_waiver: z.string().min(1).max(200).optional(),
    /** Whether meeting the requirement (the paychecks) also waives the monthly fee. */
    fee_waived_by_requirement: z.boolean().default(false),
    /** Cards: the yearly fee, charged from the first year unless `first_year_free`. */
    annual_fee: amount.optional(),
    first_year_free: z.boolean().default(false),
    /** Whether the bonus is taxed as income (bank and brokerage bonuses are; card bonuses for spending usually aren't). */
    taxed: z.boolean(),
    tax_form: z.string().min(1).max(20).optional(),
    /**
     * Who counts as new: checking (no checking account there now), provider (no account there at
     * all), card (doesn't hold this card), direct_deposit (never sent a paycheck there).
     */
    new_to: z.enum(["checking", "provider", "card", "direct_deposit"]),
    /** How far back an earlier account or bonus there rules you out, in months. */
    lookback_months: z.number().int().min(1).max(120).optional(),
    eligibility: z.string().min(1).max(400),
    /** US states it's open to; absent means everywhere in the country. */
    states: z
      .array(z.string().regex(/^[A-Z]{2}$/))
      .min(1)
      .optional(),
    /** The check opening it runs: a ChexSystems report (banks), a hard credit pull (cards), or none. */
    inquiry: z.enum(["chexsystems", "hard_credit", "none"]),
    /** How to sign up, in a sentence. */
    how: z.string().min(1).max(300),
    promo_code: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,40}$/)
      .optional(),
    /** The last day to open the account (or to start the requirement) under this offer. */
    open_by: isoDate.optional(),
    /** Downsides specific to this offer, beyond the ones every offer of its kind has. */
    downsides: z.array(z.string().min(1).max(300)).max(10).default([]),
    /** What people report on forums: shown as theirs, with the link, never as the provider's terms. */
    community: z.array(Community).max(10).default([]),
    /** The provider's own offer page. */
    source_url: https,
    verified_on: isoDate,
  })
  .strict()
  .refine(
    (o) => o.kind !== "card" || (!!o.card_id && o.requirement.type === "card_spend"),
    "a card offer needs card_id and a card_spend requirement",
  )
  .refine(
    (o) => o.kind === "card" || o.requirement.type !== "card_spend",
    "only cards have a card_spend requirement",
  );

export const BonusCatalogSchema = z
  .object({ version: z.literal(1), offers: z.array(Offer) })
  .strict()
  .refine(
    (c) => new Set(c.offers.map((o) => o.id)).size === c.offers.length,
    "offer ids must be unique",
  );

export type BonusCatalog = z.infer<typeof BonusCatalogSchema>;
export type BonusOffer = z.infer<typeof Offer>;

export function parseBonusCatalog(json: unknown): BonusCatalog {
  const result = BonusCatalogSchema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid welcome bonus catalog:\n  ${issues.join("\n  ")}`);
  }
  return result.data;
}

export async function loadBonusCatalogFile(path: string): Promise<BonusCatalog> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(`can't read welcome bonus catalog ${path}: ${(err as Error).message}`);
  }
  try {
    return parseBonusCatalog(JSON.parse(text));
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`welcome bonus catalog ${path} is not valid JSON: ${err.message}`);
    }
    throw err;
  }
}

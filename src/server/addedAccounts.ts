import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  AddedAccountError,
  addAccount,
  importInto,
  kindsIn,
  previewImport,
  readAddedAccounts,
  updateAccount,
  type Where,
} from "../addedAccounts.js";
import type { Db } from "../db/client.js";
import { removeAddedAccount } from "../exits.js";
import type { SecurityCatalog } from "../portfolio/securityCatalog.js";
import { readRegion } from "../users.js";

// The Accounts page's side of accounts the owner adds themselves, and of files of transactions
// (decision 0048). What they typed comes back with a sentence about what to change.

/** The largest file of transactions, with the rest of the form around it. */
export const MAX_FILE_BODY = 4 * 1024 * 1024;

const text = (max: number) => z.string().max(max);
const File = z
  .object({
    text: text(MAX_FILE_BODY),
    swap: z.boolean().optional(),
    unmatched: z.boolean().optional(),
  })
  .strict();
const Fields = {
  name: text(200).nullish(),
  balance: text(40),
  as_of: text(20),
  terms: z
    .object({
      apr: text(20).nullish(),
      minimum_payment: text(40).nullish(),
      due_on: text(20).nullish(),
    })
    .strict()
    .optional(),
  holdings: z
    .array(z.object({ name: text(200), asset_class: text(40).nullish(), value: text(40) }).strict())
    .max(100)
    .optional(),
  file: File.optional(),
};
const AddBody = z.object({ kind: text(40), institution: text(200).nullish(), ...Fields }).strict();
const ChangeBody = z.object(Fields).partial().strict();
const PreviewBody = z.union([
  z.object({ account_id: z.uuid(), file: File }).strict(),
  z.object({ kind: text(40), file: File }).strict(),
]);

export function addedAccountRoutes(
  app: Hono,
  deps: {
    db: Db;
    userId: string;
    today: () => string;
    loadSecurityCatalog?: (() => Promise<SecurityCatalog>) | undefined;
    /** Findings and actions follow what changed at once. */
    changed: () => Promise<void>;
  },
) {
  const where = async (): Promise<Where> => {
    const { country, currency } = await readRegion(deps.db, deps.userId);
    const catalog = await deps.loadSecurityCatalog?.();
    return { userId: deps.userId, country, currency, catalog, today: deps.today() };
  };
  const body = async <T>(c: Context, schema: z.ZodType<T>) =>
    schema.safeParse(await c.req.json().catch(() => null));
  const invalid = (c: Context) => c.json({ error: "Something in the form isn't filled in." }, 400);
  /** Runs `work`, and answers with what the owner should change when it says so. */
  const answer = async (c: Context, work: () => Promise<object>) => {
    try {
      return c.json(await work());
    } catch (err) {
      if (err instanceof AddedAccountError) return c.json({ error: err.message }, 400);
      throw err;
    }
  };

  // What the form offers: the kinds of account, what a holding can be, and the funds it knows.
  app.get("/api/account-kinds", async (c) => {
    const catalog = await deps.loadSecurityCatalog?.();
    const { country } = await readRegion(deps.db, deps.userId);
    return c.json({
      kinds: kindsIn(country).map(({ liability: _, countries: __, ...k }) => k),
      classes: Object.entries(catalog?.classes ?? {}).map(([id, label]) => ({ id, label })),
      funds: (catalog?.securities ?? []).map(({ ticker, name }) => ({ ticker, name })),
    });
  });

  app.post("/api/accounts", async (c) => {
    const b = await body(c, AddBody);
    if (!b.success) return invalid(c);
    return answer(c, async () => {
      const made = await addAccount(deps.db, b.data, await where());
      await deps.changed();
      return made;
    });
  });

  // Reads a file and says what it would add, before anything is saved.
  app.post("/api/accounts/preview", async (c) => {
    const b = await body(c, PreviewBody);
    if (!b.success) return invalid(c);
    return answer(c, async () => previewImport(deps.db, b.data, b.data.file, await where()));
  });

  app.get("/api/accounts/:id/entered", async (c) => {
    const entered = (await readAddedAccounts(deps.db, deps.userId)).get(c.req.param("id"));
    return entered ? c.json(entered) : c.json({ error: "No such account." }, 404);
  });

  app.post("/api/accounts/:id/update", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const b = await body(c, ChangeBody);
    if (!id.success || !b.success) return invalid(c);
    return answer(c, async () => {
      const done = await updateAccount(deps.db, id.data, b.data, await where());
      await deps.changed();
      return done;
    });
  });

  app.post("/api/accounts/:id/import", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const b = await body(c, File);
    if (!id.success || !b.success) return invalid(c);
    return answer(c, async () => {
      const done = await importInto(deps.db, id.data, b.data, await where());
      await deps.changed();
      return done;
    });
  });

  app.post("/api/accounts/:id/remove", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return invalid(c);
    const gone = await removeAddedAccount(deps.db, deps.userId, id.data, "admin");
    if (!gone) return c.json({ error: "No such account." }, 404);
    await deps.changed();
    return c.json({ ok: true });
  });
}

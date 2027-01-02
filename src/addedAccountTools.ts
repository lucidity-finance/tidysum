import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ACCOUNT_KINDS,
  type AccountChange,
  addAccount,
  removeAccount,
  updateAccount,
  type Where,
} from "./addedAccounts.js";
import { onPool } from "./db/client.js";
import { registerImportTools } from "./importTools.js";
import type { AgentDb } from "./mcp/agentDb.js";
import { clientActor } from "./mcp/callLog.js";
import type { SecurityCatalog } from "./portfolio/securityCatalog.js";
import { readAgentRegion } from "./users.js";

// The owner tells their agent about an account no link shows, and it's in Tidysum: there is no form
// (decision 0051). The database keeps these tools to accounts with no link behind them.

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

const KIND_IDS = ACCOUNT_KINDS.map((k) => k.id) as [string, ...string[]];
const KIND_LIST = ACCOUNT_KINDS.map(
  (k) =>
    `${k.id} (${[
      k.label,
      k.countries?.join("/"),
      k.hint && `balance: ${k.hint}`,
      k.needs_name && "needs a name",
    ]
      .filter(Boolean)
      .join("; ")})`,
).join(", ");

const text = (max: number) => z.string().min(1).max(max);
const amount = z.string().regex(/^-?\d{1,13}(\.\d{1,4})?$/, "a decimal string like 1250.50");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a day like 2026-05-31");

const facts = {
  as_of: day
    .optional()
    .describe("the day the balance is from, if not today: a statement's own date, say"),
  interest_rate: z
    .string()
    .regex(/^(\d{1,2}(\.\d{1,4})?)?$/, "a percent like 6.25")
    .optional()
    .describe('percent a year: what a debt charges, or what a bank account pays; "" clears it'),
  minimum_payment: amount
    .or(z.literal(""))
    .optional()
    .describe(
      'a loan\'s monthly payment, or the least a card asks for on its statement; "" clears it',
    ),
  next_due: day
    .or(z.literal(""))
    .optional()
    .describe('a day a debt\'s payment is due; it comes round monthly; "" clears it'),
  holdings: z
    .array(
      z.object({
        name: text(100).describe("the ticker, or the fund's name as its plan writes it"),
        asset_class: text(40)
          .optional()
          .describe("us_stocks, intl_stocks, bonds, cash or commodities, when neither says it"),
        value: amount,
      }),
    )
    .max(100)
    .optional()
    .describe("what an investment account holds, adding up to its balance; replaces what's there"),
};
type Facts = { [K in keyof typeof facts]: z.infer<(typeof facts)[K]> };

const change = (a: Facts): AccountChange => ({
  ...(a.as_of ? { as_of: a.as_of } : {}),
  ...([a.interest_rate, a.minimum_payment, a.next_due].some((x) => x !== undefined)
    ? {
        terms: {
          apr: a.interest_rate,
          minimum_payment: a.minimum_payment,
          due_on: a.next_due,
        },
      }
    : {}),
  ...(a.holdings ? { holdings: a.holdings } : {}),
});

const ONLY_SAID =
  "Use only figures the owner gave you or you read on the account's own site or statement; never " +
  "guess one, and leave out what you don't know. ";
const LATER = "The pages show it at once; findings catch up on Tidysum's next refresh.";

export function registerAddedAccountTools(
  server: McpServer,
  proposer: AgentDb,
  today: () => string,
  opts: {
    loadCatalog?: (() => Promise<SecurityCatalog>) | undefined;
    /** Whether this runs on the owner's computer, where their files are. */
    sameComputer: boolean;
  },
) {
  const db = onPool(proposer);
  const where = async (): Promise<Where> => {
    const { rows } = await proposer.query<{ id: string }>("select tidysum_session_user() as id");
    const userId = rows[0]?.id;
    if (!userId) throw new Error("no user for this connection");
    const { country, currency } = await readAgentRegion(proposer);
    const catalog = await opts.loadCatalog?.();
    return { userId, country, currency, catalog, today: today(), agent: clientActor(server) };
  };
  const annotations = (replaces: boolean) => ({
    readOnlyHint: false,
    destructiveHint: replaces,
    idempotentHint: false,
    openWorldHint: false,
  });

  server.registerTool(
    "add_account",
    {
      title: "Add an account the owner told you about",
      description:
        "Adds an account no link shows: a credit union, a workplace plan, a loan, a house, crypto, " +
        "money a friend owes them. Nothing syncs it: its balance stays what you enter until you or " +
        "the owner change it. Check list_accounts first, since one already there, linked or not, " +
        "would count twice. " +
        ONLY_SAID +
        "Ask only for what's missing: what it is, where it is and its balance are enough, and " +
        "the rest can come later. A file of its transactions goes in with import_transactions. " +
        "For a card you only want counted in card advice, add_card is enough. " +
        `kind is one of: ${KIND_LIST}. ${LATER}`,
      inputSchema: {
        kind: z.enum(KIND_IDS),
        where: text(100)
          .optional()
          .describe(
            "the bank, company or person it's with; only needed for bank accounts, investments and debts",
          ),
        name: text(100)
          .optional()
          .describe("what to call it, when the kind and where don't say enough"),
        balance: amount.describe(
          "what's in it or what it's worth; for a card or debt, what's owed",
        ),
        ...facts,
      },
      annotations: annotations(false),
    },
    async (a) => {
      const at = await where();
      const made = await addAccount(
        db,
        {
          ...change(a),
          kind: a.kind,
          institution: a.where,
          name: a.name,
          balance: a.balance,
          as_of: a.as_of ?? at.today,
        },
        at,
      );
      return json({ added: true, account_id: made.account_id });
    },
  );

  server.registerTool(
    "update_account",
    {
      title: "Bring an account the owner added up to date",
      description:
        "Saves a newer balance, rate, payment, name or holdings for an account with source 'csv' in " +
        "list_accounts. What you leave out stays; with a new balance and no holdings, what it " +
        "holds moves with it in proportion. Refused for a linked account, whose bank reports it, " +
        "and for a balance older than the one there, unless that one was wrong (replaces). as_of " +
        "goes with a new balance only. " +
        ONLY_SAID +
        LATER,
      inputSchema: {
        account_id: z.uuid().describe("the account's id from list_accounts"),
        balance: amount.optional(),
        name: text(100).optional().describe("a new name for it"),
        replaces: z
          .boolean()
          .optional()
          .describe(
            "true when the newest balance there was entered wrong, its amount or its day: this one " +
              "takes its place",
          ),
        ...facts,
      },
      // It writes over the terms and holdings there; the log keeps what they were.
      annotations: annotations(true),
    },
    async (a) => {
      const at = await where();
      if (a.as_of && a.balance === undefined) {
        throw new Error(
          "as_of is the day a balance is from: give the balance too, or leave as_of out.",
        );
      }
      const fresh = a.balance === undefined ? {} : { balance: a.balance, as_of: at.today };
      await updateAccount(
        db,
        a.account_id,
        {
          ...fresh,
          ...change(a),
          ...(a.name ? { name: a.name } : {}),
          ...(a.replaces ? { replaces: true } : {}),
        },
        at,
      );
      return json({ updated: true, account_id: a.account_id });
    },
  );

  server.registerTool(
    "remove_account",
    {
      title: "Remove an account the owner added",
      description:
        "Deletes an account with source 'csv', with its balances and transactions: one added by " +
        "mistake, or that they now link. It can't be undone, so only when the owner asked for it. " +
        "For one that closed, save a balance of 0 instead, which keeps its history. A linked " +
        "account goes with its bank, which the owner removes on the Accounts page.",
      inputSchema: {
        account_id: z.uuid().describe("the account's id from list_accounts"),
      },
      annotations: annotations(true),
    },
    async (a) => json({ removed: true, ...(await removeAccount(db, a.account_id, await where())) }),
  );

  registerImportTools(server, db, where, opts.sameComputer);
}

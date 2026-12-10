import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { creditBureau, tradelineKind, tradelineStatus } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { clientActor } from "../mcp/callLog.js";
import type { CardCatalog } from "../products/cardCatalog.js";
import {
  agentCredit,
  creditReportWaiting,
  readCreditPicture,
  recordCreditReport,
} from "./credit.js";

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
const write = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const day = z.iso.date();
const amount = z.string().regex(/^\d{1,13}(\.\d{1,2})?$/, "a decimal string like 5000.00");

/** What a report is recorded as, by the agent (MCP) and the owner (CLI). */
export const reportShape = {
  bureau: z.enum(creditBureau),
  pulled_on: day.describe("the report's date"),
  source: z.string().min(1).max(200).describe("where you read it, in a few words"),
  score: z.number().int().min(250).max(900).optional(),
  score_model: z.string().max(40).optional().describe("FICO 8, VantageScore 3.0, ..."),
  tradelines: z
    .array(
      z
        .object({
          creditor: z.string().min(1).max(100),
          kind: z.enum(tradelineKind).describe("card: any credit or charge card"),
          status: z.enum(tradelineStatus),
          opened_on: day.optional(),
          closed_on: day.optional(),
          credit_limit: amount.optional(),
          balance: amount.optional(),
          account_mask: z
            .string()
            .max(30)
            .optional()
            .describe("the last digits the report shows, like XXXX1234; leave out leading digits"),
          account_id: z.uuid().optional(),
          not_linked: z
            .boolean()
            .optional()
            .describe("true: an open card that isn't any of the linked cards"),
          no_limit: z
            .boolean()
            .optional()
            .describe("true: a charge card, which has no limit (not just one the report hides)"),
          late_payments: z.number().int().min(0).max(999).optional(),
        })
        .strict(),
    )
    .max(200),
  inquiries: z
    .array(z.object({ creditor: z.string().min(1).max(100), on: day }).strict())
    .max(100)
    .optional(),
};

/** Where an agent reads the owner's report, and what it never does there. */
export const HOW_TO_READ =
  "Read the owner's own free report in their browser, from a site they're already signed in " +
  "to: the bureau's free account (experian.com gives the Experian report with a FICO 8 score), " +
  "annualcreditreport.com (all three bureaus, free every week, no score), or a card issuer's " +
  "free credit page. Never pay, start a trial or sign them up for anything. Sign-ins and " +
  "identity questions are the owner's: if a site asks for one, leave it for them and say so. " +
  "Record only what the tool takes: never an SSN, an address or a full account number. If " +
  "reading it needs the owner, say what with credit_report_waiting.";

/**
 * The owner's credit for agents (decision 0034): the picture, and, with the proposer pool,
 * recording a report the agent read.
 */
export function registerCreditTools(
  server: McpServer,
  db: AgentDb,
  today: () => string,
  loadCards?: () => Promise<CardCatalog>,
  proposer?: AgentDb,
) {
  server.registerTool(
    "get_credit",
    {
      title: "Get the owner's credit",
      description:
        "How much of their credit the owner uses and what's on their credit report. cards: " +
        "every open card with a limit (linked ones from the bank's own numbers, plus cards only " +
        "the report shows), each with its limit, balance (the last statement's where the bank " +
        "reports one: that's what bureaus see), used_percent, opened_on, and if_closed_percent: " +
        "the share of all limits used if that card were closed. utilization is the total; it " +
        "waits (null) while limits_missing names cards whose bank sends no limit, until a " +
        "report gives them. " +
        "history (from the newest report): oldest account, average age of accounts, cards opened " +
        "in the last 24 months (some issuers refuse past 5), hard inquiries in the last 12 " +
        "months, late payments. scores: the newest from each bureau with its model; scores from " +
        "different models aren't comparable. due says a fresh report is needed now; not while " +
        "action, an open action for the report, or a waiting notice for a later day holds it. Use it " +
        "before advising on opening or closing a card: closing one loses its limit at once, " +
        "while a card closed in good standing stays on the report for about 10 years, so the " +
        "age of accounts drops only later. Utilization above 30% (and to a lesser degree 10%) " +
        "costs score points until the next statements report lower.",
      annotations: readOnly,
    },
    async () => json(await readCreditPicture(db, today(), await loadCards?.())),
  );

  if (!proposer) return;
  server.registerTool(
    "record_credit_report",
    {
      title: "Record a credit report",
      description:
        `Records one bureau's report as the owner's own credit report shows it. ${HOW_TO_READ} ` +
        "Give every account on the report, open and closed (cards, loans, mortgage), with " +
        "opened_on, closed_on, credit_limit and balance as it shows them, the last digits of the " +
        "account number it shows (account_mask), and account_id when you know which linked " +
        "account it is (list_accounts); Tidysum ties the rest by those digits or the bank. While " +
        "any linked card is left unmatched, every other open card needs account_id or " +
        "not_linked: true, so no card counts twice. A card with no limit on the report is " +
        "taken as limit unknown unless no_limit: true says it's a charge card. " +
        "Inquiries are the hard ones only. A report recorded again for the same bureau and day " +
        "replaces the earlier one.",
      inputSchema: reportShape,
      annotations: write,
    },
    async (a) =>
      json(await recordCreditReport(await agentCredit(proposer, clientActor(server)), a, today())),
  );

  server.registerTool(
    "credit_report_waiting",
    {
      title: "Say the credit report waits on the owner",
      description:
        "When you can't read the owner's credit report without them (a sign-in, identity " +
        "questions, a site they haven't set up), say what they need to do in one sentence " +
        '("Sign in to experian.com in Chrome"). It shows on their Actions page under Your turn ' +
        "until a report is recorded, and todays_work asks you again after a few days. If it can " +
        "only be done from a later day (a free report used up for the week), give that day as " +
        "from (at most 60 days ahead) " +
        "and leave the date out of needs: it shows from that day, and todays_work asks you " +
        "again then. Not while an action for the credit report is open (get_credit action): " +
        "hand its step over with report_step, or pause_action until the day, instead.",
      inputSchema: { needs: z.string().min(1).max(200), from: day.optional() },
      annotations: write,
    },
    async (a) =>
      json(
        await creditReportWaiting(
          await agentCredit(proposer, clientActor(server)),
          a.needs,
          today(),
          a.from,
        ),
      ),
  );
}

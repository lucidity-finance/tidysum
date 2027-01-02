import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

// Money is Postgres numeric and travels through the app as a decimal string. Never a JS float.
const money = (name: string) => numeric(name, { precision: 19, scale: 4 });
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * One person whose money Tidysum manages. Every table of personal data carries `user_id`, and the
 * agent roles see only rows whose user_id matches their session's `tidysum.user_id` (row-level
 * security). Child tables reference their parent by (id, user_id), so a row can't point at
 * another user's data.
 */
export const appUser = pgTable("app_user", {
  id: uuid("id").primaryKey().defaultRandom(),
  displayName: text("display_name").notNull(),
  /**
   * Allocation checks and securities proposals. Only for someone managing their own money:
   * giving investment advice to anyone else needs SEC internet adviser registration first
   * (docs/decisions/0002-product-principles.md, principle 8).
   */
  investingEnabled: boolean("investing_enabled").notNull().default(false),
  /**
   * Plaid's id for this person (/user/create). Lets one Link session add several institutions,
   * so the phone code is entered once per session instead of once per bank.
   */
  plaidUserId: text("plaid_user_id").unique(),
  /**
   * E.164 phone number Plaid Link pre-fills, so a returning user only types the code Plaid
   * texts. Not readable by tidysum_agent (drizzle/0016).
   */
  phoneNumber: text("phone_number"),
  /**
   * Where this person lives, as an ISO 3166-1 alpha-2 code (src/region.ts): their home currency,
   * which banks Plaid offers, and whether US-only advice (401(k), IRA, US catalogs) applies.
   */
  country: text("country").notNull().default("US"),
  /**
   * Whether the Investments page (and the agent's allocation report) shows money amounts. Off by
   * default: Tidysum is calm by design and shows only shares of the mix, for people who'd rather
   * not watch their balance move. Some people want the numbers, so they can turn them on.
   */
  showInvestmentAmounts: boolean("show_investment_amounts").notNull().default(false),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

const userId = () =>
  uuid("user_id")
    .notNull()
    .references(() => appUser.id, { onDelete: "cascade" });

export const itemSource = ["plaid", "csv", "enable_banking", "simplefin"] as const;
export const itemStatus = ["active", "relink_required", "error", "disconnected"] as const;

/**
 * One login at one institution. Plaid's Trial plan allows 10 of these. Source `csv` has no login:
 * the owner added it themselves (decision 0048), by typing balances in or from a bank's files, and
 * last_synced_at is how recent what they entered is.
 */
export const item = pgTable(
  "item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    source: text("source", { enum: itemSource }).notNull(),
    plaidItemId: text("plaid_item_id").unique(),
    institutionId: text("institution_id"),
    institutionName: text("institution_name"),
    status: text("status", { enum: itemStatus }).notNull().default("active"),
    statusDetail: text("status_detail"),
    transactionsCursor: text("transactions_cursor"),
    lastSyncedAt: tstz("last_synced_at"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [unique("item_id_user_unique").on(t.id, t.userId)],
);

/**
 * Plaid access tokens, AES-256-GCM encrypted. Kept apart from `item` so the agent role
 * can read items without ever being granted this table.
 */
export const itemSecret = pgTable("item_secret", {
  itemId: uuid("item_id")
    .primaryKey()
    .references(() => item.id, { onDelete: "cascade" }),
  accessTokenCiphertext: bytea("access_token_ciphertext").notNull(),
  keyVersion: integer("key_version").notNull(),
});

export const account = pgTable(
  "account",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    itemId: uuid("item_id").notNull(),
    plaidAccountId: text("plaid_account_id").unique(),
    name: text("name").notNull(),
    officialName: text("official_name"),
    type: text("type").notNull(),
    subtype: text("subtype"),
    mask: text("mask"),
    currency: text("currency"),
    /**
     * What the account is for, in one line ("Paycheck lands here; bills"). The owner's agent fills
     * it in from the account's data and the owner's instructions; the owner can rewrite it.
     */
    job: text("job"),
    /** Who wrote job: 'agent' or 'owner'. An agent never overwrites the owner's (a database rule). */
    jobBy: text("job_by"),
    /**
     * Money to leave in this account, set with its job by whoever wrote the job: an everyday
     * account kept open on purpose keeps what its bank needs to waive the monthly fee, or what the
     * bills drawn from it need. Tidysum suggests moving only what is above it. null: no floor.
     */
    keep: money("keep"),
    /**
     * What the owner said this account pays, in percent a year, when they added it themselves
     * (decision 0048). null: worked out from its interest, like any other.
     */
    apy: numeric("apy", { precision: 7, scale: 4 }),
    createdAt: tstz("created_at").notNull().defaultNow(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("account_id_user_unique").on(t.id, t.userId),
    foreignKey({
      name: "account_item_fk",
      columns: [t.itemId, t.userId],
      foreignColumns: [item.id, item.userId],
    }).onDelete("cascade"),
  ],
);

export const balanceSnapshot = pgTable(
  "balance_snapshot",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: userId(),
    accountId: uuid("account_id").notNull(),
    current: money("current"),
    available: money("available"),
    creditLimit: money("credit_limit"),
    currency: text("currency"),
    asOf: tstz("as_of").notNull(),
    /** The import of a bank's file this came from, so taking that back takes this too. */
    importId: uuid("import_id"),
  },
  (t) => [
    unique().on(t.accountId, t.asOf),
    foreignKey({
      name: "balance_snapshot_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * Amount follows Plaid's sign convention: positive = money out of the account,
 * negative = money in. `removed_at` is set when Plaid reports the transaction removed
 * (usually a pending transaction replaced by its posted version); rows are never deleted.
 * name and merchant_name are untrusted text from the institution.
 */
export const transaction = pgTable(
  "transaction",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    accountId: uuid("account_id").notNull(),
    plaidTransactionId: text("plaid_transaction_id").unique(),
    /** From a bank's file only: stable hash of the row, so re-importing an overlapping one is a no-op. */
    csvFingerprint: text("csv_fingerprint").unique(),
    /** Which import of a file it came in with, so that one can be taken back (decision 0051). */
    importId: uuid("import_id"),
    date: date("date", { mode: "string" }).notNull(),
    authorizedDate: date("authorized_date", { mode: "string" }),
    amount: money("amount").notNull(),
    currency: text("currency"),
    name: text("name"),
    merchantName: text("merchant_name"),
    /**
     * Where an in-person purchase happened, as the institution reports it (for US, the state's
     * two-letter code). Untrusted; used only to guess the owner's home state.
     */
    region: text("region"),
    categoryPrimary: text("category_primary"),
    categoryDetailed: text("category_detailed"),
    pending: boolean("pending").notNull(),
    pendingTransactionId: text("pending_transaction_id"),
    removedAt: tstz("removed_at"),
    createdAt: tstz("created_at").notNull().defaultNow(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("transaction_account_date_idx").on(t.accountId, t.date),
    index("transaction_import_idx").on(t.importId).where(sql`${t.importId} is not null`),
    foreignKey({
      name: "transaction_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/** Market data, shared by everyone: no user_id. */
export const security = pgTable("security", {
  id: text("id").primaryKey(), // Plaid security_id
  name: text("name"),
  tickerSymbol: text("ticker_symbol"),
  type: text("type"),
  isCashEquivalent: boolean("is_cash_equivalent"),
  closePrice: numeric("close_price", { precision: 28, scale: 10 }),
  closePriceAsOf: date("close_price_as_of", { mode: "string" }),
  currency: text("currency"),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

/** Latest known position per account and security. Replaced wholesale on each sync. */
export const holding = pgTable(
  "holding",
  {
    userId: userId(),
    accountId: uuid("account_id").notNull(),
    securityId: text("security_id")
      .notNull()
      .references(() => security.id),
    quantity: numeric("quantity", { precision: 28, scale: 10 }).notNull(),
    institutionPrice: numeric("institution_price", { precision: 28, scale: 10 }).notNull(),
    institutionValue: money("institution_value").notNull(),
    costBasis: money("cost_basis"),
    currency: text("currency"),
    asOf: tstz("as_of").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.securityId] }),
    foreignKey({
      name: "holding_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/** `loan` is any other loan (a car, a personal loan), entered by the owner: no source reports one. */
export const liabilityKind = ["credit", "mortgage", "student", "loan"] as const;

/**
 * Key payoff fields only. Account numbers from Plaid are deliberately not stored. On an account
 * the owner added, they typed these in, and next_payment_due_date repeats monthly from there.
 */
export const liability = pgTable(
  "liability",
  {
    accountId: uuid("account_id").primaryKey(),
    userId: userId(),
    kind: text("kind", { enum: liabilityKind }).notNull(),
    aprPercentage: numeric("apr_percentage", { precision: 9, scale: 4 }),
    lastStatementBalance: money("last_statement_balance"),
    minimumPayment: money("minimum_payment"),
    nextPaymentDueDate: date("next_payment_due_date", { mode: "string" }),
    isOverdue: boolean("is_overdue"),
    lastStatementIssueDate: date("last_statement_issue_date", { mode: "string" }),
    lastPaymentDate: date("last_payment_date", { mode: "string" }),
    lastPaymentAmount: money("last_payment_amount"),
    asOf: tstz("as_of").notNull(),
  },
  (t) => [
    foreignKey({
      name: "liability_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

export const cardSetBy = ["owner", "agent"] as const;
export const autopaySourceBy = ["owner", "agent", "tidysum"] as const;

/**
 * Which catalog card (catalog/credit-cards.json) a linked card account is, when its reported name
 * doesn't say. Banks often report a generic name ("Ultimate Rewards"), so this is how the card
 * comparison knows what a card earns. The owner's agent works it out (identify_card); the owner
 * can set it with the CLI.
 */
export const cardAssignment = pgTable(
  "card_assignment",
  {
    accountId: uuid("account_id").primaryKey(),
    userId: userId(),
    cardId: text("card_id").notNull(),
    setAt: tstz("set_at").notNull().defaultNow(),
    setBy: text("set_by", { enum: cardSetBy }).notNull().default("owner"),
  },
  (t) => [
    foreignKey({
      name: "card_assignment_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * A card the owner has that no linked account shows (a card at a bank they haven't linked), from
 * catalog/credit-cards.json. It counts in the card comparison like a linked card, for which card
 * to use and which new cards would pay for themselves; no transactions come with it. Added and
 * removed on the Spending page, by the CLI or by the owner's agent.
 */
export const addedCard = pgTable(
  "added_card",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    cardId: text("card_id").notNull(),
    addedBy: text("added_by", { enum: cardSetBy }).notNull(),
    addedAt: tstz("added_at").notNull().defaultNow(),
  },
  (t) => [unique("added_card_user_card_unique").on(t.userId, t.cardId)],
);

/**
 * A linked card account the owner removed from their cards: it no longer counts as a card they
 * hold, though the bank stays linked and its transactions still count as spending. Adding the
 * same card back brings it back.
 */
export const removedCard = pgTable(
  "removed_card",
  {
    accountId: uuid("account_id").primaryKey(),
    userId: userId(),
    removedBy: text("removed_by", { enum: cardSetBy }).notNull(),
    removedAt: tstz("removed_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "removed_card_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

export const reviewVerdict = ["keep", "cancel", "cheaper"] as const;

/**
 * What the owner's agent made of a repeating charge (decision 0018), by its payee key from
 * src/spending/spending.ts: keep it, cancel it, or get it cheaper (with what that would save a
 * year). Cancel and cheaper become findings and so actions the owner approves. Written in the
 * agent's daily check-in; `amount` is the charge it reviewed, so a new price asks again.
 */
export const recurringReview = pgTable(
  "recurring_review",
  {
    userId: userId(),
    merchant: text("merchant").notNull(),
    verdict: text("verdict", { enum: reviewVerdict }).notNull(),
    reason: text("reason").notNull(),
    annualSaving: money("annual_saving"),
    amount: money("amount"),
    reviewedBy: text("reviewed_by", { enum: cardSetBy }).notNull(),
    reviewedAt: tstz("reviewed_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.merchant] })],
);

/**
 * Where an autopay is paid from since `set_at`, when the transactions can't show it (decision
 * 0024): the owner's agent moved it to a bank that shares no transactions as part of a bigger
 * action, or the owner pays it by hand now. Tidysum writes one when a move to another account is
 * confirmed. A newer charge from another account wins over it.
 */
export const autopaySource = pgTable(
  "autopay_source",
  {
    userId: userId(),
    /** The autopay's payee key from src/spending/spending.ts. */
    merchant: text("merchant").notNull(),
    /** The account it's paid from; null when it's paid by hand and the account isn't known. */
    accountId: uuid("account_id").references(() => account.id, { onDelete: "cascade" }),
    /** Paid by hand each time, not set up as an autopay. */
    byHand: boolean("by_hand").notNull().default(false),
    setBy: text("set_by", { enum: autopaySourceBy }).notNull(),
    setAt: tstz("set_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.merchant] })],
);

/**
 * Where a payee belongs on the Spending page, when the bank files it wrong or as moving money
 * (decision 0047): one of the page's categories, or not_spending. It applies to every transaction
 * with that payee, past and coming, so no sync undoes it. The owner picks it on the page; their
 * agent may file one too, never over the owner's.
 */
export const payeeCategory = pgTable(
  "payee_category",
  {
    userId: userId(),
    /** What the payee is known by: payeeKey in src/spending/counts.ts. */
    payeeKey: text("payee_key").notNull(),
    /** The payee as the page named it when it was filed. */
    payee: text("payee").notNull(),
    category: text("category").notNull(),
    setBy: text("set_by", { enum: cardSetBy }).notNull(),
    setAt: tstz("set_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.payeeKey] })],
);

/**
 * One payment filed by itself (decision 0050), where its payee covers different things: everything
 * paid through Venmo can come as "Venmo". It wins over what its payee is filed under.
 */
export const paymentCategory = pgTable(
  "payment_category",
  {
    userId: userId(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transaction.id, { onDelete: "cascade" }),
    category: text("category").notNull(),
    /** Who it went to, where the bank names only the app. */
    paidTo: text("paid_to"),
    setBy: text("set_by", { enum: cardSetBy }).notNull(),
    setAt: tstz("set_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.transactionId] }),
    // For removing a transaction, which takes its filing along.
    index("payment_category_transaction_idx").on(t.transactionId),
  ],
);

export const plannedMoneyBy = ["owner", "agent"] as const;
export const plannedMoneyDirection = ["in", "out"] as const;

/**
 * Money expected on a day that no schedule shows (decision 0040): a trip, a tax payment, a bonus,
 * a gift. The owner or their agent writes it; the upcoming-money ledger lists it beside the
 * paychecks, autopays and card statements, and the cash buffer holds money going out of the bank
 * by the next paycheck. Removed entries keep their row (removed_at) for the record.
 */
export const plannedMoney = pgTable("planned_money", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: userId(),
  date: date("date", { mode: "string" }).notNull(),
  amount: money("amount").notNull(),
  direction: text("direction", { enum: plannedMoneyDirection }).notNull(),
  /** The account it leaves or lands in; null when it isn't known (counted as the bank's). */
  accountId: uuid("account_id").references(() => account.id, { onDelete: "set null" }),
  label: text("label").notNull(),
  addedBy: text("added_by", { enum: plannedMoneyBy }).notNull(),
  addedAt: tstz("added_at").notNull().defaultNow(),
  removedAt: tstz("removed_at"),
});

/**
 * Where the owner wants a cash account's spare money to go: a deposit product from
 * catalog/deposit-products.json, when they've picked one over the highest-paying option (SoFi
 * because it takes their paycheck, say). The deposit finding and its action follow this pick.
 * Set from the admin page; agents only read it.
 */
export const depositChoice = pgTable(
  "deposit_choice",
  {
    accountId: uuid("account_id").primaryKey(),
    userId: userId(),
    productId: text("product_id").notNull(),
    setAt: tstz("set_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "deposit_choice_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * Investments no data source can reach, entered by the owner: one value per holding, as of a date.
 * With an account, it is what an account they added holds (decision 0048), told by its ticker, its
 * asset class from catalog/securities.json, or its name (a target-date fund). Without one, it
 * stands on its own in one asset class (`tidysum manual set`).
 */
export const manualHolding = pgTable(
  "manual_holding",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    accountId: uuid("account_id"),
    name: text("name").notNull(),
    ticker: text("ticker"),
    assetClass: text("asset_class"),
    value: money("value").notNull(),
    asOf: date("as_of", { mode: "string" }).notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("manual_holding_account_name_unique")
      .on(t.userId, t.accountId, t.name)
      .nullsNotDistinct(),
    foreignKey({
      name: "manual_holding_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * What a workplace retirement plan (a 401(k)) looks like from the inside, where no data source
 * reaches: contribution elections, year-to-date contributions, the match, where each paycheck is
 * invested and the plan's fund lineup with fees. One per plan account, replaced whole, as of a
 * date; the owner's agent reads it off the plan's site. Shape: src/retirement/workplace.ts.
 */
export const workplacePlan = pgTable(
  "workplace_plan",
  {
    accountId: uuid("account_id").primaryKey(),
    userId: userId(),
    facts: jsonb("facts").notNull(),
    asOf: date("as_of", { mode: "string" }).notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "workplace_plan_account_fk",
      columns: [t.accountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * What went into the user's IRAs for one tax year, where no data source reaches: Plaid shows IRA
 * balances but not which tax year a contribution counts for. Recorded when the owner's agent
 * finishes an IRA action, or by the owner (`tidysum ira set`). Shape: src/retirement/ira.ts.
 */
export const iraYear = pgTable(
  "ira_year",
  {
    userId: userId(),
    taxYear: integer("tax_year").notNull(),
    facts: jsonb("facts").notNull(),
    asOf: date("as_of", { mode: "string" }).notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.taxYear] })],
);

export const syncRunStatus = ["running", "succeeded", "failed"] as const;

/**
 * The owner's written plan for their money: goals, target mix, where each dollar goes, rules.
 * Markdown the owner writes; one per user, replaced whole. Agents read it so
 * their advice follows it, and the admin page shows it.
 */
/** The owner's instructions for their agent (src/instructions), named for their first form, a plan. */
export const financialPlan = pgTable("financial_plan", {
  userId: userId().primaryKey(),
  markdown: text("markdown").notNull(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

export const syncRun = pgTable(
  "sync_run",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: userId(),
    itemId: uuid("item_id").notNull(),
    startedAt: tstz("started_at").notNull().defaultNow(),
    finishedAt: tstz("finished_at"),
    status: text("status", { enum: syncRunStatus }).notNull().default("running"),
    added: integer("added").notNull().default(0),
    modified: integer("modified").notNull().default(0),
    removed: integer("removed").notNull().default(0),
    error: text("error"),
  },
  (t) => [
    foreignKey({
      name: "sync_run_item_fk",
      columns: [t.itemId, t.userId],
      foreignColumns: [item.id, item.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * A user's policies, keyed by the sha256 of the canonical JSON. The active one is the most
 * recently activated; older versions stay because proposals record which one they were checked
 * against.
 */
export const policyVersion = pgTable(
  "policy_version",
  {
    userId: userId(),
    id: text("id").notNull(),
    content: jsonb("content").notNull(),
    loadedAt: tstz("loaded_at").notNull().defaultNow(),
    activatedAt: tstz("activated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);

/**
 * proposed -> approved | dismissed; blocked -> dismissed; approved -> done | dismissed; any of
 * proposed, approved, done -> confirmed. `approved` records the owner's yes, re-checked against the
 * policy and data at that moment. `done` is the owner saying the steps are carried out;
 * `confirmed` is a later sync showing the finding it fixes went away because it was acted on.
 * Nothing executes yet (Phase 4).
 */
export const proposalState = [
  "proposed",
  "blocked",
  "approved",
  "done",
  "confirmed",
  "dismissed",
] as const;

/**
 * One step of an action, in the order to do it. `by` says who carries it out (decision 0005):
 * "agent" steps are for the owner's own agent, working the approved action over MCP, which stops
 * for `needs_you` (an identity check, a code, a signature); "you" steps stay with the owner, who
 * can also do every step themselves.
 */
export interface ActionStep {
  text: string;
  by: "agent" | "you";
  needs_you?: string | undefined;
  /** The money the step moves or sells, as a decimal, when it comes from a structured action. */
  amount?: string | undefined;
}
/** Conditions an action can wait for besides its days (decision 0008). */
export const proposalWaitFor = ["calm_markets"] as const;

/** What a proposal is about. "securities" is investment advice and is regulated as such. */
export const proposalCategory = ["cash", "card", "debt", "securities", "spending"] as const;

/**
 * An agent's suggestion, checked against the policy when it is created. `blocked` means it broke
 * a hard limit. The owner can approve an open one, which checks it again first. Nothing executes
 * a proposal yet; execution comes in Phase 4, which must re-check it against the data then.
 */
/** The parts of a finding an action's steps are drawn from (see `proposal.drafted_from`). */
export interface DraftedFrom {
  action: string;
  inputs: unknown;
  account_ids: string[];
}

export const proposal = pgTable(
  "proposal",
  {
    id: uuid("id").primaryKey(),
    userId: userId(),
    policyVersionId: text("policy_version_id").notNull(),
    source: text("source").notNull(),
    title: text("title").notNull(),
    rationale: text("rationale").notNull(),
    state: text("state", { enum: proposalState }).notNull(),
    category: text("category", { enum: proposalCategory }).notNull(),
    /**
     * What the proposal is expected to save or earn per year, in the account currency. Null when
     * the proposer couldn't put a number on it. Compared later with what was actually realized.
     */
    expectedAnnualValue: money("expected_annual_value"),
    /** The misallocation finding this proposal fixes, e.g. "cash_buffer" or "card_statement:<id>". */
    findingKey: text("finding_key"),
    /** The policy engine's verdict at creation: violations, warnings and the numbers it used. */
    validation: jsonb("validation").notNull(),
    /** How to carry it out, for proposals Tidysum drafts from a finding. Null for agents' ones. */
    steps: jsonb("steps").$type<ActionStep[]>(),
    /** "Not now": left out of the queue until this day. */
    snoozedUntil: date("snoozed_until", { mode: "string" }),
    /**
     * A scheduled action (decision 0006) can't be carried out before this day: the owner may
     * approve it ahead, and it waits under Scheduled until then.
     */
    notBefore: date("not_before", { mode: "string" }),
    /** The last day it still does its job; past it, the Actions page says it's overdue. */
    dueBy: date("due_by", { mode: "string" }),
    /**
     * The action this one checks (decision 0006): a change no sync can see, like a 401(k)
     * election, is confirmed when its follow-up check is finished.
     */
    followUpOf: uuid("follow_up_of"),
    /**
     * A condition it waits for besides its days (decision 0008): `calm_markets` holds a sale
     * until the VIX has been calm for a few closes, so money sits out of the market only in a
     * quiet stretch.
     */
    waitFor: text("wait_for", { enum: proposalWaitFor }),
    /**
     * For an action Tidysum drafted: the finding as it stood when the owner was last asked (its
     * action, inputs and accounts), so what they approved can be redrawn in today's wording and
     * compared with what the data asks for now (decision 0014). Set by Tidysum only.
     */
    draftedFrom: jsonb("drafted_from").$type<DraftedFrom>(),
    createdAt: tstz("created_at").notNull().defaultNow(),
    decidedAt: tstz("decided_at"),
  },
  (t) => [
    unique("proposal_id_user_unique").on(t.id, t.userId),
    foreignKey({
      name: "proposal_policy_version_fk",
      columns: [t.userId, t.policyVersionId],
      foreignColumns: [policyVersion.userId, policyVersion.id],
    }),
    foreignKey({
      name: "proposal_follow_up_fk",
      columns: [t.followUpOf, t.userId],
      foreignColumns: [t.id, t.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * Daily market readings Tidysum watches (decision 0008), like the VIX close from FRED's VIXCLS.
 * Market data, not personal data, so no row-level security (like `security`); the owner side
 * fetches it and agents only read it.
 */
export const marketReading = pgTable(
  "market_reading",
  {
    series: text("series").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    value: numeric("value", { precision: 12, scale: 4 }).notNull(),
    fetchedAt: tstz("fetched_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.series, t.day] })],
);

/**
 * The owner's own order for their actions, set by dragging them on the Actions page. Keyed by the
 * finding an action fixes (its proposal id when it fixes none), so the place survives Tidysum
 * drafting the action again. Actions with no place here come first, in Tidysum's own order.
 * Set by the owner (dragging, on the admin page) and by their agent on its daily check-in, which
 * puts the ones waiting for approval in order (decision 0006, item 10); agents work through it.
 */
export const actionOrder = pgTable(
  "action_order",
  {
    userId: userId(),
    key: text("key").notNull(),
    position: integer("position").notNull(),
    setAt: tstz("set_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

export const proposalActionKind = ["transfer", "payment", "trade"] as const;
export const tradeSide = ["buy", "sell"] as const;

export const proposalAction = pgTable(
  "proposal_action",
  {
    userId: userId(),
    proposalId: uuid("proposal_id").notNull(),
    seq: integer("seq").notNull(),
    kind: text("kind", { enum: proposalActionKind }).notNull(),
    /** transfer and payment: money leaves this account. trade: the brokerage account. */
    fromAccountId: uuid("from_account_id"),
    /** transfer: destination. payment: the card or loan being paid. */
    toAccountId: uuid("to_account_id"),
    side: text("side", { enum: tradeSide }),
    symbol: text("symbol"),
    amount: money("amount").notNull(),
    /**
     * A sale of the whole position: `amount` is only what it was worth when written, and the
     * steps say "all shares" at today's value.
     */
    sellAll: boolean("sell_all").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.proposalId, t.seq] }),
    foreignKey({
      name: "proposal_action_proposal_fk",
      columns: [t.proposalId, t.userId],
      foreignColumns: [proposal.id, proposal.userId],
    }).onDelete("cascade"),
    // Both account references carry user_id, so an action can only name the user's own accounts.
    foreignKey({
      name: "proposal_action_from_account_fk",
      columns: [t.fromAccountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }),
    foreignKey({
      name: "proposal_action_to_account_fk",
      columns: [t.toAccountId, t.userId],
      foreignColumns: [account.id, account.userId],
    }),
  ],
);

export const misallocationCategory = ["cash", "card", "debt", "securities", "spending"] as const;
export const misallocationState = ["open", "dismissed", "resolved", "withdrawn"] as const;

/**
 * The recommendation ledger (decisions 0002 and 0003): one row per thing a detector found in the
 * wrong place, followed over time by its key. `open` while it is still found, `dismissed` when
 * the user says no, `resolved` when it went away because the user acted (they now hold the
 * suggested account or card, or the fee stopped), `withdrawn` when it went away for another
 * reason (rates moved, the balance left). Every transition is also an audit_event.
 */
export const misallocation = pgTable(
  "misallocation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    key: text("key").notNull(),
    category: text("category", { enum: misallocationCategory }).notNull(),
    detector: text("detector").notNull(),
    summary: text("summary").notNull(),
    /** The latest yearly cost while open; the last one seen once closed. */
    annualCost: money("annual_cost").notNull(),
    accountIds: uuid("account_ids").array().notNull(),
    productId: text("product_id"),
    action: text("action").notNull(),
    /** The numbers behind annual_cost, including the catalog version it was priced on. */
    inputs: jsonb("inputs").notNull(),
    state: text("state", { enum: misallocationState }).notNull().default("open"),
    firstSeenAt: tstz("first_seen_at").notNull().defaultNow(),
    lastSeenAt: tstz("last_seen_at").notNull().defaultNow(),
    /** When it was dismissed, resolved or withdrawn. */
    decidedAt: tstz("decided_at"),
    /** What acting on it actually gained per year, measured from later data; null until then. */
    realizedAnnualValue: money("realized_annual_value"),
    realizedBasis: text("realized_basis"),
  },
  (t) => [unique("misallocation_user_key_unique").on(t.userId, t.key)],
);

/**
 * Append-only: a trigger rejects UPDATE and DELETE. No foreign keys, so it outlives what it logs.
 */
export const auditEvent = pgTable("audit_event", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  userId: uuid("user_id").notNull(),
  at: tstz("at").notNull().defaultNow(),
  actor: text("actor").notNull(),
  event: text("event").notNull(),
  proposalId: uuid("proposal_id"),
  data: jsonb("data").notNull(),
});

/**
 * Research evidence from investment-miner (a separate, read-only research tool the owner runs),
 * imported from its saved JSON export (schema 2). Market research, shared by everyone like
 * `security`: no user_id. Only completed runs are stored; a partial or failed run is never
 * current. A miner score is research evidence, not a target weight or an instruction to trade.
 */
export const researchRun = pgTable("research_run", {
  runId: text("run_id").primaryKey(),
  /** The miner's product: `institutional` (conviction) or `assets` (price dislocation). */
  product: text("product").notNull(),
  /** The miner watchlist the run scanned; each watchlist is its own ranked list. */
  watchlist: text("watchlist").notNull(),
  status: text("status").notNull(),
  scoringVersion: text("scoring_version"),
  exportSchemaVersion: integer("export_schema_version").notNull(),
  /** The run's saved as-of time: what the evidence was current at, and what its age counts from. */
  asOf: tstz("as_of").notNull(),
  startedAt: tstz("started_at").notNull(),
  completedAt: tstz("completed_at"),
  /** The run's explicit limitations and fetch warnings, kept with every candidate. */
  limitations: jsonb("limitations").notNull(),
  warnings: jsonb("warnings").notNull(),
  coverage: jsonb("coverage"),
  /** How many signals the run saved; only the top ranks are imported. */
  signalCount: integer("signal_count").notNull(),
  importedAt: tstz("imported_at").notNull().defaultNow(),
});

/** One ranked candidate of a research run, with a summary of the evidence behind its score. */
export const researchCandidate = pgTable(
  "research_candidate",
  {
    runId: text("run_id")
      .notNull()
      .references(() => researchRun.runId, { onDelete: "cascade" }),
    rank: integer("rank").notNull(),
    ticker: text("ticker").notNull(),
    name: text("name"),
    /** The miner's saved score, 0 to 1; null when unavailable (never replaced with zero). */
    score: numeric("score"),
    /** Share of the score's inputs that were observed; not a probability. */
    scoreCoverage: numeric("score_coverage"),
    summary: text("summary").notNull(),
    evidence: jsonb("evidence").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.rank] })],
);

/** Each attempt to read the miner: what it listed, what was imported, or why it failed. */
export const researchImport = pgTable("research_import", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: tstz("at").notNull().defaultNow(),
  ok: boolean("ok").notNull(),
  error: text("error"),
  /** Per watchlist: the newest run the miner listed and its status, and the run kept as current. */
  attempts: jsonb("attempts").notNull(),
  imported: text("imported").array().notNull(),
});

/**
 * What each mutual fund and ETF share class charges, from the SEC's prospectus risk/return data
 * sets (`tidysum facts refresh`). Market data, shared by everyone like `security`: no user_id.
 * One row per share class, from its latest filing in the data.
 */
export const fundFee = pgTable(
  "fund_fee",
  {
    classId: text("class_id").primaryKey(),
    seriesId: text("series_id").notNull(),
    ticker: text("ticker").notNull(),
    fundName: text("fund_name").notNull(),
    className: text("class_name"),
    /** Percent a year after any fee waiver, like 0.03: what holders pay. */
    expenseRatio: numeric("expense_ratio", { precision: 7, scale: 4 }).notNull(),
    /** Percent before waivers, when the fee table states one apart. */
    grossExpenseRatio: numeric("gross_expense_ratio", { precision: 7, scale: 4 }),
    asOf: date("as_of", { mode: "string" }).notNull(),
    filed: date("filed", { mode: "string" }).notNull(),
    sourceUrl: text("source_url").notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("fund_fee_ticker_idx").on(t.ticker)],
);

/**
 * Card fees and APRs from the CFPB's Terms of Credit Card Plans survey. Market data, shared by
 * everyone: no user_id. Replaced whole by each newer survey.
 */
export const cardTerms = pgTable("card_terms", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  institution: text("institution").notNull(),
  product: text("product").notNull(),
  reportDate: date("report_date", { mode: "string" }).notNull(),
  national: boolean("national").notNull(),
  secured: boolean("secured").notNull(),
  annualFee: money("annual_fee"),
  purchaseAprMin: numeric("purchase_apr_min", { precision: 6, scale: 2 }),
  purchaseAprMedian: numeric("purchase_apr_median", { precision: 6, scale: 2 }),
  purchaseAprMax: numeric("purchase_apr_max", { precision: 6, scale: 2 }),
  introApr: boolean("intro_apr").notNull(),
  foreignTransactionFee: numeric("foreign_transaction_fee", { precision: 5, scale: 2 }),
  rewards: text("rewards"),
  creditTiers: text("credit_tiers"),
  website: text("website"),
  sourceUrl: text("source_url").notNull(),
});

/** Each attempt to fetch a public data source: which file, how many rows, or why it failed. */
export const factImport = pgTable(
  "fact_import",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** sec_funds, cfpb_cards or treasury */
    source: text("source").notNull(),
    /** The file imported, when the source comes as files. */
    file: text("file"),
    ok: boolean("ok").notNull(),
    rows: integer("rows").notNull().default(0),
    error: text("error"),
    at: tstz("at").notNull().defaultNow(),
  },
  (t) => [index("fact_import_source_idx").on(t.source, t.at)],
);

/**
 * An agent's check of a catalog product against the provider's own page: still right, changed
 * (with the new values and the sentence quoted from the page), or not found there. Product terms
 * are public market data, so every user's catalog uses every check; `user_id` records whose agent
 * made it, and row-level security only lets an agent record checks as its own user.
 */
export const factCheck = pgTable(
  "fact_check",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** deposit or card: which catalog the product is in. */
    kind: text("kind").notNull(),
    productId: text("product_id").notNull(),
    /** confirmed, changed or not_found */
    outcome: text("outcome").notNull(),
    /** For changed: the new value of each field, as decimal strings. */
    changes: jsonb("changes").notNull().default({}),
    sourceUrl: text("source_url").notNull(),
    /** The sentence on the page that states the values. */
    quote: text("quote").notNull(),
    /** The "rates as of" date the page prints, when it prints one. */
    ratesAsOf: date("rates_as_of", { mode: "string" }),
    checkedOn: date("checked_on", { mode: "string" }).notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    at: tstz("at").notNull().defaultNow(),
  },
  (t) => [index("fact_check_product_idx").on(t.kind, t.productId, t.at)],
);

/**
 * Welcome bonuses the owner went for, or had before (decision 0029): one row per catalog offer
 * (catalog/welcome-bonuses.json), written by the owner or their agent. It follows a bonus from the
 * account being opened (started) through the requirement met (met) to the payout (paid), or lost
 * (forfeited), and finally wound down (closed: the account closed or kept on purpose).
 * had_before records an account or card the owner already had, so offers for new customers only
 * aren't suggested.
 */
export const bonusClaimState = [
  "started",
  "met",
  "paid",
  "forfeited",
  "closed",
  "had_before",
] as const;
export const bonusClaim = pgTable(
  "bonus_claim",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    offerId: text("offer_id").notNull(),
    state: text("state", { enum: bonusClaimState }).notNull(),
    /** The account the bonus is paid into or earned on, once it's linked. */
    accountId: uuid("account_id").references(() => account.id, { onDelete: "set null" }),
    startedOn: date("started_on", { mode: "string" }),
    /** The last day to meet the requirement. */
    deadlineOn: date("deadline_on", { mode: "string" }),
    /** Keep the account open (and the money in it) until this day. */
    keepUntil: date("keep_until", { mode: "string" }),
    paidOn: date("paid_on", { mode: "string" }),
    paidAmount: money("paid_amount"),
    note: text("note"),
    setBy: text("set_by", { enum: cardSetBy }).notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [unique("bonus_claim_user_offer_unique").on(t.userId, t.offerId)],
);

/** Facts about the owner that only bonus eligibility needs: the US state they live in. */
export const bonusProfile = pgTable("bonus_profile", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => appUser.id, { onDelete: "cascade" }),
  homeState: text("home_state"),
  setBy: text("set_by", { enum: cardSetBy }).notNull(),
  setAt: tstz("set_at").notNull().defaultNow(),
});

export const creditBureau = ["equifax", "experian", "transunion"] as const;
export const tradelineKind = ["card", "loan", "mortgage", "other"] as const;
export const tradelineStatus = ["open", "closed"] as const;

/**
 * One credit report as a bureau showed it to the owner (decision 0034): read by their agent from
 * a site they're signed in to (the bureau's own free account, annualcreditreport.com, a card
 * issuer's free score page), or recorded by the owner. Tidysum never pulls credit itself. Only
 * what card and debt advice needs is kept: the score, each account's dates, limit and balance,
 * and the hard inquiries; never an SSN, an address or a full account number. A report recorded
 * again for the same bureau and day replaces the earlier one.
 */
export const creditReport = pgTable(
  "credit_report",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    bureau: text("bureau", { enum: creditBureau }).notNull(),
    pulledOn: date("pulled_on", { mode: "string" }).notNull(),
    /** Where it was read: the site, in a few words ("experian.com free account"). */
    source: text("source").notNull(),
    score: integer("score"),
    /** "FICO 8", "VantageScore 3.0": scores from different models aren't comparable. */
    scoreModel: text("score_model"),
    /** Hard inquiries on the report: [{ creditor, on }]. */
    inquiries: jsonb("inquiries").notNull().default([]),
    recordedBy: text("recorded_by", { enum: cardSetBy }).notNull(),
    recordedAt: tstz("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    unique("credit_report_user_bureau_day").on(t.userId, t.bureau, t.pulledOn),
    unique("credit_report_id_user_unique").on(t.id, t.userId),
  ],
);

/** One account on a credit report, matched to a linked account when Tidysum can tell which. */
export const creditTradeline = pgTable(
  "credit_tradeline",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    reportId: uuid("report_id").notNull(),
    /** The lender's name as the report gives it. */
    creditor: text("creditor").notNull(),
    kind: text("kind", { enum: tradelineKind }).notNull(),
    status: text("status", { enum: tradelineStatus }).notNull(),
    openedOn: date("opened_on", { mode: "string" }),
    closedOn: date("closed_on", { mode: "string" }),
    creditLimit: money("credit_limit"),
    balance: money("balance"),
    /** The last digits the report shows, at most four. */
    accountMask: text("account_mask"),
    accountId: uuid("account_id").references(() => account.id, { onDelete: "set null" }),
    /** Payments the report shows as 30 or more days late. */
    latePayments: integer("late_payments").notNull().default(0),
    /** A charge card: the report shows no limit because it has none. */
    noLimit: boolean("no_limit").notNull().default(false),
    /** The agent said this open card isn't any of the linked cards. */
    notLinked: boolean("not_linked").notNull().default(false),
  },
  (t) => [
    foreignKey({
      name: "credit_tradeline_report_fk",
      columns: [t.reportId, t.userId],
      foreignColumns: [creditReport.id, creditReport.userId],
    }).onDelete("cascade"),
  ],
);

// Several people on one server (`tidysum host`, decision 0045). None of these tables is granted to
// any agent or tenant role: only the sign-in and OAuth code, on the owner connection, reads them.
// Every secret in them is a hash, except the authenticator secret, which is encrypted.

/** How a person signs in. A user without one (a single-user install) can't sign in at all. */
export const hostedLogin = pgTable("hosted_login", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => appUser.id, { onDelete: "cascade" }),
  /** Lower case. */
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  /** The authenticator app's secret, AES-256-GCM, bound to the user. */
  totpCiphertext: bytea("totp_ciphertext").notNull(),
  /** Unset until the first code from the authenticator app is typed in: no access before that. */
  totpConfirmedAt: tstz("totp_confirmed_at"),
  /** The last code's 30-second step, so a code works once. */
  totpLastStep: integer("totp_last_step").notNull().default(0),
  /** SHA-256 of each recovery code left. */
  recoveryHashes: text("recovery_hashes").array().notNull().default([]),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/** A signed-in browser. The cookie holds the token; this holds its SHA-256. */
export const hostedSession = pgTable(
  "hosted_session",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: userId(),
    /** Password checked, authenticator not set up yet: may only finish setting it up. */
    enrolling: boolean("enrolling").notNull(),
    createdAt: tstz("created_at").notNull().defaultNow(),
    lastSeenAt: tstz("last_seen_at").notNull().defaultNow(),
  },
  (t) => [index("hosted_session_user").on(t.userId)],
);

/** Sign-up needs an invite; each works once. */
export const hostedInvite = pgTable("hosted_invite", {
  codeHash: text("code_hash").primaryKey(),
  /** Who it is for, in the operator's words. */
  note: text("note").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"),
});

/** An agent that registered itself (RFC 7591). Agents known by a metadata URL aren't stored. */
export const oauthClient = pgTable("oauth_client", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: text("redirect_uris").array().notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/** One agent one person let in. Deleting it cuts the agent off at once. */
export const oauthGrant = pgTable(
  "oauth_grant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name").notNull(),
    createdAt: tstz("created_at").notNull().defaultNow(),
    lastUsedAt: tstz("last_used_at"),
  },
  (t) => [index("oauth_grant_user").on(t.userId)],
);

export const oauthTokenKind = ["code", "access", "refresh"] as const;

/** Codes and tokens of a grant, by SHA-256. */
export const oauthToken = pgTable(
  "oauth_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => oauthGrant.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: oauthTokenKind }).notNull(),
    expiresAt: tstz("expires_at").notNull(),
    /** A code or refresh token works once; using it again later ends the grant. */
    usedAt: tstz("used_at"),
    /** Codes only: what the exchange must match. */
    redirectUri: text("redirect_uri"),
    codeChallenge: text("code_challenge"),
  },
  (t) => [index("oauth_token_grant").on(t.grantId)],
);

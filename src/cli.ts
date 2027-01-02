import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Big from "big.js";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { setAccountJob } from "./accounts.js";
import { decideAction, draftActions, listActions, localDay } from "./actions/actions.js";
import { workReport } from "./actions/agentLog.js";
import { dropSoldSales } from "./actions/ownSuggestion.js";
import { tellReminders } from "./actions/reminders.js";
import {
  AgentRuns,
  agentRunner,
  agentWork,
  checkSchedule,
  logNotify,
  macNotify,
  type Notify,
  notifierApp,
  parseSchedule,
  type ScheduleCheck,
  saveRun,
  scheduleAction,
  sleepWatch,
} from "./actions/schedule.js";
import { tellWatches } from "./actions/watches.js";
import { importInto, previewImport } from "./addedAccounts.js";
import {
  addBrokersNow,
  installedFromEnv,
  listAgents,
  readAgentServers,
  repoRoot,
  runOnAgentPath,
  setupAgent,
} from "./agentSetup.js";
import { askHidden, runAgentWake, withEnvValues } from "./agentWake.js";
import { loadBonusCatalogFile } from "./bonuses/catalog.js";
import { ownerBonuses, recordBonus, setHomeState } from "./bonuses/claims.js";
import type { BonusState } from "./bonuses/find.js";
import { readBonusPlan } from "./bonuses/mcpTools.js";
import {
  agentCommand,
  agentHours,
  agentWake,
  agentWakeCommand,
  bonusesPath,
  cardsPath,
  envFile,
  isAgentCommandOff,
  isLoopbackHost,
  liveEnv,
  loadConnectionConfig,
  loadDbConfig,
  loadHostedConfig,
  loadServerConfig,
  minerDir,
  minerIntervalHours,
  minerUrl,
  notifyMode,
  plaidEurope,
  planPath,
  productsPath,
  securitiesPath,
} from "./config.js";
import { ownerCredit, readCreditPicture, recordCreditReport } from "./credit/credit.js";
import { reportShape } from "./credit/mcpTools.js";
import { TokenCipher } from "./crypto/tokenCipher.js";
import { connect, type DbHandle, outliveDatabase, runMigrations } from "./db/client.js";
import {
  ensureLocalPostgres,
  localPostgresUrl,
  stopLocalPostgres,
  stopLocalPostgresLater,
  tidysumHome,
} from "./db/localPostgres.js";
import { loggable } from "./db/loggable.js";
import {
  account,
  appUser,
  auditEvent,
  balanceSnapshot,
  financialPlan,
  iraYear,
  item,
  plannedMoney,
  policyVersion,
  syncRun,
  workplacePlan,
} from "./db/schema.js";
import { demoHousehold } from "./demo/household.js";
import { withKnownBanks } from "./demo/realWorld.js";
import { DEMO_DATABASE, resetDemoDatabase, seedDemo } from "./demo/seed.js";
import { writeDemoSite } from "./demo/site.js";
import { DEMO_AGENT_SERVERS } from "./demo/tools.js";
import { EnableBankingClient } from "./enableBanking/client.js";
import { EnableBankingGateway, withEnableBanking } from "./enableBanking/gateway.js";
import { BankLinks } from "./enableBanking/link.js";
import { deleteUser, removeItem } from "./exits.js";
import { forOwnerPreferences, forUserRegion, withPublicFacts } from "./facts/catalogs.js";
import { readFactChecks, staleFacts } from "./facts/checks.js";
import {
  readCardSurvey,
  readFactSources,
  readHoldingFees,
  readTreasuryBenchmark,
} from "./facts/read.js";
import { refreshFacts } from "./facts/refresh.js";
import { createHostedApp } from "./hosted/app.js";
import { fetchClientMetadata } from "./hosted/clientMetadata.js";
import { within } from "./hosted/limits.js";
import { Logins } from "./hosted/logins.js";
import { OAuth } from "./hosted/oauth.js";
import { People } from "./hosted/people.js";
import { hostedSimpleFin } from "./hosted/simplefin.js";
import { readIdeas, restepIdeaActions } from "./ideas/ideas.js";
import { importCsv, TURNED } from "./ingest/csv.js";
import { readStatement } from "./ingest/statement.js";
import {
  addDecision,
  clearInstructions,
  hasInstructions,
  setInstructionsFile,
} from "./instructions/instructions.js";
import { refreshVix } from "./market/calm.js";
import { type AgentDb, connectAgent, connectProposer } from "./mcp/agentDb.js";
import { FOLLOWED_ENV, followUpdates, versionOnDisk } from "./mcp/followUpdates.js";
import { createTidysumMcpServer, type PolicyTools, type ProductTools } from "./mcp/server.js";
import { compareWithSpare, loadCatalogs, misallocationReport } from "./misallocation/detect.js";
import {
  listMisallocations,
  refreshMisallocations,
  setMisallocationState,
} from "./misallocation/ledger.js";
import { allocationNow, reassessUser } from "./passes.js";
import {
  describePhone,
  type PhoneContext,
  phoneContext,
  phoneLog,
  phoneSecretCheck,
  qrTerminal,
  readPhoneStatus,
  turnPhoneOff,
  turnPhoneOn,
} from "./phone/phone.js";
import { PlaidKeys } from "./plaid/keys.js";
import { PlaidWebhookVerifier } from "./plaid/webhookVerifier.js";
import { capturePreview, diffPreview, previewText } from "./plan/preview.js";
import { evaluatePolicy } from "./policy/engine.js";
import { loadPolicyFile, parsePolicy } from "./policy/policy.js";
import { listProposals } from "./policy/proposals.js";
import { readSnapshot } from "./policy/snapshot.js";
import {
  activatePolicy,
  loadActivePolicy,
  readOwnerPolicy,
  setBuffer,
  setPreferences,
  setSpareCashTo,
  setStyle,
} from "./policy/store.js";
import { findStyle, listStyles, type StyleStatus, styleStatus } from "./policy/styles.js";
import { upcomingMoney } from "./policy/upcoming.js";
import { plannedProblem } from "./policy/upcomingTools.js";
import { readAllocation } from "./portfolio/allocation.js";
import {
  listManualHoldings,
  removeManualHolding,
  setManualHolding,
} from "./portfolio/manualHoldings.js";
import { loadSecurityCatalogFile } from "./portfolio/securityCatalog.js";
import { loadCardCatalogFile } from "./products/cardCatalog.js";
import {
  adviseOnPurchase,
  compareCards,
  merchantCategory,
  readCardFees,
  readHeldCards,
  readPaidMemberships,
  readSpending,
  totalInterest,
} from "./products/cards.js";
import { addCard, ownerCards, removeCard, setCardAssignment } from "./products/cardWallet.js";
import { readCashHistoryReport } from "./products/cashHistory.js";
import { loadCatalogFile } from "./products/catalog.js";
import { COUNTRIES } from "./region.js";
import { cliMinerSource } from "./research/miner.js";
import { readResearchReport } from "./research/report.js";
import { httpMinerApi, ResearchScanner, readMinerPassword, scanCatchUp } from "./research/scan.js";
import { importResearch } from "./research/store.js";
import { setIraYear } from "./retirement/ira.js";
import { readWorkplacePlans, setWorkplacePlan } from "./retirement/workplace.js";
import { closeProblem, listProblems } from "./screens/problems.js";
import { failingChecks, recordScreenChecks } from "./screens/screens.js";
import { createApp } from "./server/app.js";
import {
  followLogs,
  openBrowser,
  serviceContext,
  status as serviceStatus,
  start as startService,
  stop as stopService,
} from "./service.js";
import { SimpleFinClient } from "./simplefin/client.js";
import { SimpleFinGateway, withSimpleFin } from "./simplefin/gateway.js";
import { linkSimpleFin } from "./simplefin/link.js";
import { settleAutopaySwitches } from "./spending/autopays.js";
import { linkItem } from "./sync/items.js";
import { SYNCED, SyncScheduler } from "./sync/scheduler.js";
import { syncItem } from "./sync/syncItem.js";
import type { AgentServers } from "./tools/agentTools.js";
import { addLinkedBrokers } from "./tools/brokerAdds.js";
import {
  agentAtWork,
  FIRST_CHECK_MS as FIRST_UPDATE_CHECK_MS,
  heldWhileUpdating,
  installedCommit,
  isAutoUpdateOff,
  readLastUpdate,
  spawnLauncher,
  CHECK_EVERY_MS as UPDATE_CHECK_EVERY_MS,
  Updater,
} from "./update.js";
import { createUser, readRegion, resolveUserId, setCountry } from "./users.js";

const USAGE = `tidysum <command>

  demo [--static <dir>]            try Tidysum on a made-up person at real banks, no Plaid needed:
                                   starts a database of its own (TIDYSUM_HOME/demo, or
                                   TIDYSUM_DEMO_DATABASE_URL), fills it and serves the page on
                                   http://127.0.0.1:8090; --static writes the read-only online
                                   demo instead
  migrate                          apply database migrations
  link-sandbox [institution_id]    create and link a Plaid Sandbox Item (default ins_109508)
  simplefin [setup_token]          link the banks shared through SimpleFIN Bridge (a setup token
                                   is used once; "-" reads it from stdin), then sync them; with
                                   no token, adds banks connected at the Bridge since
  sync                             sync every active Item once
  serve                            admin page (Plaid Link), Plaid webhooks, scheduled sync, and
                                   the agent MCP endpoint at /mcp when TIDYSUM_MCP_TOKEN is set
  host                             one server for several people, each with their own sign-in,
                                   accounts and agent (TIDYSUM_HOSTED_URL, behind https)
  invite <who it is for>           host: a link one person can join with, once
  start [--open] | stop | restart  installed with install.sh: run serve in the background (at
                                   login too) and wait for the page; stop it and its database
  upcoming [--json] | upcoming add <YYYY-MM-DD> <amount> <in|out> <what it is> [--account <id>]
           | upcoming remove <id>
                                   the money expected over the next two months (paychecks,
                                   autopays, bills, card statements, one-offs) and how low bank
                                   cash gets; add writes down a one-off no schedule shows (a trip,
                                   a tax bill), which the buffer then holds if it's due before the
                                   next paycheck; remove takes one back (decision 0040)
  status                           installed: whether the page and database run, then Items
  logs [-f]                        installed: serve's log (-f: keep following it)
  upgrade                          installed: update to the newest Tidysum now and restart
  auto-update [on | off]           installed: whether Tidysum updates itself (on unless turned off)
  uninstall                        installed: remove Tidysum but keep your data (TIDYSUM_HOME)
  agent setup [agent ...] [--dry-run] [--no-daily] [--daily <agent>] [--no-browser]
              [--broker <broker>] [--no-brokers]
                                   connect your own agent to Tidysum, once: every agent found on
                                   this computer, or the ones named (claude-code, codex, gemini,
                                   antigravity, claude-desktop, cursor). Adds Tidysum's MCP server,
                                   links the tidysum-actions skill where the agent reads skills,
                                   and lets it use Tidysum's tools without asking each time (none
                                   can move money). Unless TIDYSUM_AGENT_COMMAND is set, the first
                                   that can run without a window becomes the agent Tidysum starts
                                   once a day on what you approved (--daily picks it, --no-daily
                                   leaves that out). The Claude app and Antigravity also get
                                   Playwright's browser for your own Chrome, unless they have a
                                   browser (--no-browser leaves it out). Once you link a broker
                                   with its own MCP server (Robinhood, Schwab, Interactive
                                   Brokers, Webull), Tidysum adds that server to these
                                   agents and you sign in to it there once; --no-brokers turns
                                   that off, --broker adds one now (all: every one)
  agent add <broker ...> [--dry-run]
                                   add a broker's own MCP server (robinhood, schwab, ibkr,
                                   webull, public, or all) to every agent connected to Tidysum
                                   here; an entry an agent has already is left as it is
  agent list                       which agents setup knows, which are here and connected, and
                                   the MCP settings for any other client
  agent wake [<address> | off | test]
                                   for an agent on its own schedule (TIDYSUM_AGENT_COMMAND=off):
                                   the address Tidysum POSTs to a few minutes after you approve
                                   something, so it starts on it then (a webhook, or a Claude Code
                                   scheduled task's API trigger). Asks for its token without
                                   showing it. off stops it; test sends one; no argument shows it
  agent did <text> [--where <site>] [--as <agent>]
                                   record work an agent did for you outside Tidysum (in your
                                   browser, at a bank) in the Agent page's history, for agents
                                   that can't call the log_work tool; --as names the agent
  phone [on] [--no-wait] | phone off | phone status
                                   open Tidysum on your phone, away from home too: puts it on
                                   your own private Tailscale network (free; sign in once here,
                                   install Tailscale on the phone and sign in there), never on
                                   the internet, and only your own devices get in. Waits for the
                                   sign-in, then shows a QR code for the phone (--no-wait: start
                                   it and print the sign-in link). off signs this computer out
                                   and deletes its keys
  mcp                              MCP server for agents, over stdio: read tools, policy checks,
                                   and create_proposal (which never executes anything)
  policy set <file> [--if-missing] make a policy file the user's active policy (stored in the
                                   database; --if-missing only if the user has none yet)
  policy show                      print the active policy
  policy styles [--age <n>]        the money styles (Adviser standard, Debt-free first, ...) and
                                   what picking each would change in your policy
  policy style <id> [--age <n>] [--dry-run]
                                   fill your policy from a money style: its cash buffer, card,
                                   debt and target-mix rules replace yours; accounts, limits and
                                   the research sleeve stay. Tweak it afterwards with policy set
  policy prefer no-crypto on|off   leave crypto out of every suggestion (crypto-reward cards earn
                                   nothing, no coins or crypto funds), whatever the style
  policy prefer own-picks on|off   you pick your own investments: no target mix, and Tidysum
                                   says how much cash is free to invest, never what to buy
  policy buffer bills [--plus <amount>] [--late-days <n>] | months <n> | amount <amount>
                                   how much cash stays in the bank: the bills due before your
                                   next paycheck plus a margin (default 1000), months of
                                   spending, or a fixed amount; the rest of your rules stay
  policy spare-to <account_id>|default
                                   the brokerage account cash above the buffer goes to
                                   (default: your biggest taxable one)
  instructions set [file] [--if-configured] [--if-missing]
                                   store your instructions for your agent (Markdown, like an
                                   AGENTS.md: goals, where each dollar goes, rules), the same text
                                   the Agent page edits; file defaults to TIDYSUM_PLAN_FILE
                                   (--if-configured: do nothing when neither; --if-missing: only
                                   when none are stored yet, so edits on the page are kept)
  instructions show | clear        print or remove the stored instructions ("plan" works too)
  instructions decide "<decision>" [--on YYYY-MM-DD] [--by <who>]
                                   add a decision the owner made elsewhere (a chat with a person
                                   or another assistant) under "What I decided", once, so every
                                   agent reads it before it acts
  account job <account_id> [text] [--keep <amount>|--keep none]
                                   say what an account is for ("Emergency reserve"); agents read
                                   it in list_accounts; no text clears it. --keep is money to leave
                                   in an everyday account kept open (its fee waiver, its bills):
                                   Tidysum suggests moving only what is above it
  workplace set <account_id> <file>
                                   record what a workplace retirement plan's site shows
                                   (contribution elections, the match, fund lineup and fees);
                                   see workplace.example.json
  workplace show                   the recorded workplace plans
  ira set <file>                   record what went into IRAs for one tax year (Roth,
                                   traditional, converted; filing status and MAGI optional);
                                   see ira.example.json. Finished IRA actions record themselves
  ira show                         the recorded IRA years
  research import                  read investment-miner's newest current run per watchlist
                                   (TIDYSUM_MINER_DIR; serve also does this every hour)
  research scan [assets]           ask investment-miner's API to scan the institutional
                                   watchlists now (or the asset watchlist), wait, then import
  research                         the research sleeve against its cap, and the miner's ranked
                                   candidates with the evidence behind them
  facts refresh [--force]          fetch public product facts now: what funds charge (SEC
                                   prospectus data), card fees and APRs (CFPB survey) and the
                                   3-month Treasury yield; serve does this by itself when each
                                   is due. TIDYSUM_SEC_USER_AGENT names you to the SEC
  facts                            when each source was last fetched, the Treasury yield, and
                                   catalog rates waiting for your agent to re-check
  fund-fees                        what your funds charge a year, from their SEC filings
  check                            run the policy checks against the active policy
  proposals                        list recent proposals
  allocation                       your investments by target bucket, in percent, and where
                                   new money should go to reach the target (no dollar amounts)
  manual set <name> --class <class> --value <n> [--as-of <date>] | manual remove <name> | manual list
                                   investments no data source reaches (TreasuryDirect), entered
                                   by hand; class is one from catalog/securities.json (bonds)
                                   (TIDYSUM_SECURITIES_FILE, default catalog/securities.json)
  products                         compare cash accounts with better checking and savings
                                   products, and what not switching costs per year
                                   (TIDYSUM_PRODUCTS_FILE, default catalog/deposit-products.json)
  cash-history                     your cash balances day by day over up to two years, and the
                                   interest the cash above your buffer lost by not sitting in a
                                   high-yield account
  cards [--card <account_id>=<card_id>]...
                                   last year's spending, what your credit cards earn on it, and
                                   new cards that would pay for themselves
                                   (TIDYSUM_CARDS_FILE, default catalog/credit-cards.json)
  card-for [--merchant <name>] [--category <key>] [--amount <n>] [--foreign]
           [--card <account_id>=<card_id>]...
                                   which of your cards to use for a purchase
  actions                          the Actions queue: waiting for you, in progress, scheduled
  action schedule <file>           add an action that waits for a day (not_before) or has a last
                                   day (due_by), for you to approve on the Actions page; see
                                   scheduled-action.example.json
  action start-now <id>            start a scheduled action today instead of on its day, when
                                   what it waited for came early
  due                              check the actions' days now (serve does it every hour): note
                                   and tell you what came due, and start your agent on the day's
                                   work when TIDYSUM_AGENT_COMMAND is set
  work                             what your agent is handed now (approved actions ready for
                                   it), and whether Tidysum starts it by itself once a day
  preview [--json]                 on a copy of the database: run this version's pass and print
                                   what it changes (findings, actions, screen checks); exits 3 on
                                   a new problem Tidysum causes (deploy/preview.sh, decision 0030)
  screens [--json]                 run the screen checks now (serve does it after every sync
                                   and hourly): what a page gets wrong, and the problems your
                                   agent reported that are still open
  problems close <id> [note]       close a problem your agent reported, once it's fixed
  misallocations                   find and record everything costing you money, ranked by
                                   cost per year, and what acting on past findings gained
  misallocation dismiss|undismiss <id>
                                   say a finding isn't for you, or take that back
  bonuses                          bank, brokerage and card welcome bonuses that fit you: what
                                   each pays after tax and costs, every downside, and when to
                                   start (TIDYSUM_BONUSES_FILE, default catalog/welcome-bonuses.json)
  ideas                            what Tidysum sees but leaves to your agent's judgment (better
                                   accounts beside your pick, held suggestions), and what your
                                   agent said about each (decision 0042)
  bonus record <offer_id> <state> [--started <date>] [--account <id>] [--deadline <date>]
               [--keep-until <date>] [--paid-on <date>] [--paid <amount>] [--note <text>]
                                   record a bonus as it goes: started, met, paid, forfeited,
                                   closed, or had_before (an account you had)
  bonus state <XX>                 the US state you live in, for offers only some states get
  credit                           how much of your card limits you use, what closing each card
                                   would do to that, and what your newest credit report shows
  credit record <file|->           record a credit report you read yourself (JSON, the shape
                                   your agent's record_credit_report takes); "-" reads stdin
  card-add <card_id>               add a catalog card you have that no linked account shows
  card-remove <id>                 remove one of your cards (the id \`cards\` prints): a card
                                   added by hand is deleted, a linked one stops counting as a
                                   card while the bank stays linked
  card-set <account_id> <card_id|none>
                                   say which catalog card a linked account is, when the
                                   bank's name for it is too generic
  import-csv <file> --institution <name> --account <name> --type <type>
             [--subtype <s>] [--currency USD] [--balance <amount> [--as-of <date>]]
             [--date-col <c> --amount-col <c> --desc-col <c> [--flip-sign]]
                                   add transactions from a bank's file, as your agent does
                                   when you give it one. Its columns are worked out, or name them;
                                   amounts are stored positive = money out, so then pass
                                   --flip-sign for exports where purchases are negative.
                                   --swap turns around which way it worked out money went;
                                   --out negative|positive says which sign money out has.
  import-csv <file> --into <account_id> [--swap | --out negative|positive]
                                   add older transactions to an account there is, linked or
                                   not. What it has already isn't added twice
  status                           show Items, accounts, latest balances and last sync
  item remove <item_id>            disconnect an Item: revoke it at Plaid and delete its accounts
                                   and everything synced from them (the audit log is kept)
  users                            list users
  user add <name> [--investing] [--country CA]
                                   add a user; --investing only for someone managing their own
                                   money (investment advice to others needs registration);
                                   --country is where they live (default US)
  user country [<code>]            show or set where the user lives (US, CA, GB, DE, FR, ...):
                                   their currency and which advice applies follow it
  user delete <user_id> --yes      revoke every Item at Plaid and delete all of the user's data;
                                   only the audit log is kept, for at least 7 years

Commands act for TIDYSUM_USER_ID, or for the only user when there is just one.`;

/** Ask for the maximum history at link time; Plaid's default is about 90 days. */
const DAYS_REQUESTED = 730;

/**
 * The connections that sync accounts: Plaid when its keys are set, Enable Banking for UK and EU
 * banks when it is set up (decision 0011), and SimpleFIN, which needs nothing set up (decision
 * 0013). Sync and removal calls reach whichever one an item belongs to.
 */
function plaidDeps({ simplefin = new SimpleFinClient(), apart = false } = {}) {
  const config = loadConnectionConfig();
  const eb = config.enableBanking
    ? EnableBankingClient.fromFile(
        config.enableBanking.ENABLE_BANKING_APP_ID,
        config.enableBanking.ENABLE_BANKING_KEY_FILE,
      )
    : undefined;
  const plaidKeys = new PlaidKeys(config.plaid, envFile());
  const plaid = withSimpleFin(
    withEnableBanking(plaidKeys.gateway, eb ? new EnableBankingGateway(eb) : undefined),
    new SimpleFinGateway(simplefin, undefined, apart),
  );
  const bankLinks = eb
    ? new BankLinks(eb, config.enableBanking?.ENABLE_BANKING_REDIRECT_URL)
    : undefined;
  return {
    plaid,
    cipher: new TokenCipher(config.tokenKey),
    bankLinks,
    simplefin,
    plaidKeys,
  };
}

async function syncAll(h: DbHandle) {
  const { plaid, cipher } = plaidDeps();
  const items = await h.db
    .select({ id: item.id, name: item.institutionName })
    .from(item)
    .where(and(inArray(item.source, SYNCED), inArray(item.status, ["active", "error"])));
  for (const it of items) {
    const r = await syncItem(h.db, plaid, cipher, it.id);
    const detail = r.status === "succeeded" ? `+${r.added} ~${r.modified} -${r.removed}` : r.error;
    console.log(`${it.name ?? it.id}: ${r.status} ${detail}`);
  }
}

async function runServer(h: DbHandle) {
  const server = loadServerConfig();
  const userId = await resolveUserId(h.db);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  const { plaid, cipher, bankLinks, simplefin, plaidKeys } = plaidDeps();
  const scheduler = new SyncScheduler(h.db, plaid, cipher, (r) => {
    const detail = r.status === "succeeded" ? `+${r.added} ~${r.modified} -${r.removed}` : r.error;
    console.log(`sync ${r.itemId}: ${r.status} ${detail}`);
  });
  const policy = policyTools(loadDbConfig().DATABASE_URL, userId, agentDb);
  // investment-miner scans on its own schedule (weekday evenings, UTC) and on request from the
  // Investments page; either way Tidysum imports the new runs.
  const miner = minerDir();
  const readMiner = miner
    ? () =>
        importResearch(h.db, cliMinerSource(miner))
          .then((r) => {
            if (r.imported.length) console.log(`research: imported ${r.imported.join(", ")}`);
            if (!r.ok) console.error(`research: ${r.error}`);
          })
          .catch((err) => console.error("research import failed:", err))
    : undefined;
  const research =
    miner && readMiner
      ? new ResearchScanner(
          httpMinerApi(minerUrl(), () => readMinerPassword(miner)),
          readMiner,
        )
      : undefined;
  // The miner drops an evening scan it missed (the computer asleep or restarting at that time);
  // checked every hour and on waking, Tidysum asks for the missed scans.
  const catchUpScan =
    miner && research
      ? scanCatchUp({
          dir: miner,
          listRuns: () => cliMinerSource(miner).listRuns(),
          start: (product) => research.start(product),
        })
      : undefined;
  // The owner's daily agent run: started by the hourly check below, or now from the Actions page.
  // Automatic updates (decision 0037) hold Tidysum's own agent runs while they restart it.
  let updater: Updater | undefined;
  const runner = agentRunner(60, saveRun(h.db, userId));
  const runs = new AgentRuns(
    h.db,
    agentDb,
    userId,
    agentSettings,
    heldWhileUpdating(runner, () => updater?.holding() ?? false),
  );
  // The page on the owner's phone, over their own Tailscale network (decision 0018).
  const phone = phoneContext(tidysumHome(), pageUrl());
  const app = createApp({
    db: h.db,
    plaid,
    cipher,
    scheduler,
    verifier: new PlaidWebhookVerifier(plaid),
    agentRuns: runs,
    agentTools: agentToolsCache(),
    phone: {
      matches: phoneSecretCheck(phone.dir),
      status: () => readPhoneStatus(phone.dir),
      turnOn: () => turnPhoneOn(phone),
      turnOff: async () => void (await turnPhoneOff(phone)),
    },
    // On loopback the page is open to this machine; a password only guards a wider bind.
    ...(isLoopbackHost(server.HOST) ? {} : { adminToken: server.TIDYSUM_ADMIN_TOKEN }),
    ...(server.TIDYSUM_PUBLIC_URL
      ? { webhookUrl: new URL("/webhooks/plaid", server.TIDYSUM_PUBLIC_URL).toString() }
      : {}),
    daysRequested: DAYS_REQUESTED,
    plaidEurope: plaidEurope(),
    ...(bankLinks ? { bankLinks } : {}),
    simplefin,
    plaidKeys,
    linkSessionRetryMs: 1000,
    userId,
    agentDb,
    ...(server.TIDYSUM_MCP_TOKEN
      ? { mcp: { token: server.TIDYSUM_MCP_TOKEN, policy, products: productTools(agentDb) } }
      : {}),
    products: productTools(agentDb),
    ...(research ? { research } : {}),
  });
  serve({ fetch: app.fetch, hostname: server.HOST, port: server.PORT }, (info) =>
    console.log(`tidysum listening on ${server.HOST}:${info.port}`),
  );
  const products = productTools(agentDb);
  const reassess = () =>
    reassessUser({ db: h.db, agentDb, userId, products, today, addBrokers: addBrokerServers });
  // A broker just linked: its own MCP server goes to the owner's agents (decision 0039).
  const addBrokerServers = () =>
    addLinkedBrokers(h.db, userId, { env: liveEnv(), run: runOnAgentPath }).then((r) => {
      if (r.added) console.log(`brokers: added ${r.added} broker MCP server(s) to your agents`);
    });
  // Syncs go by the clock, checked every minute: each connection every SYNC_INTERVAL_MINUTES,
  // and one whose sync failed (the bank or Plaid having a bad hour, or no network in a dark
  // wake) again after SYNC_RETRY_MINUTES. Timers alone stop counting while a Mac sleeps.
  const syncEvery = {
    everyMs: server.SYNC_INTERVAL_MINUTES * 60_000,
    retryMs: server.SYNC_RETRY_MINUTES * 60_000,
  };
  const syncPass = async (opts: { waking?: boolean; always?: boolean } = {}) => {
    const synced = await scheduler
      .syncDue({ ...syncEvery, ...(opts.waking ? { waking: true } : {}) })
      .catch((err) => {
        console.error("sync pass failed:", err);
        return 0;
      });
    if (synced > 0 || opts.always)
      await reassess().catch((err) => console.error("checks after sync failed:", err));
  };
  void syncPass({ always: true });
  let syncChecking = false;
  setInterval(async () => {
    if (syncChecking) return;
    syncChecking = true;
    await syncPass().finally(() => {
      syncChecking = false;
    });
  }, 60_000);
  // Scheduled actions (decision 0006): every hour, see what came due and tell the owner. Data
  // recorded by hand (a workplace plan, an IRA year) and agents' finished actions count then too,
  // without waiting for the next sync.
  const schedule = scheduleRunner(h.db, agentDb, userId, runs);
  runs.pass = schedule;
  const hourly = () => {
    runs.nextCheck = new Date(Date.now() + 60 * 60_000);
  };
  hourly();
  void schedule();
  setInterval(async () => {
    hourly();
    void catchUpScan?.();
    await reassess();
    await schedule();
  }, 60 * 60_000);
  // A check-in the computer slept through happens as it wakes, not up to an hour later.
  const slept = sleepWatch();
  // A reminder comes at the minute the owner asked for, not on the hour (decision 0046). One at a
  // time, so a slow notification isn't sent twice.
  const notify = notifier();
  let telling = false;
  setInterval(() => {
    if (notify && !telling) {
      telling = true;
      void tellReminders(h.db, agentDb, userId, notify)
        .catch((err) => console.error("reminder failed:", (err as Error).message))
        .finally(() => {
          telling = false;
        });
    }
    if (!slept()) return;
    console.log("schedule: the computer was asleep; checking now");
    void catchUpScan?.();
    // Whatever went stale while asleep syncs now, and once more shortly in case the network
    // wasn't back yet (a paycheck that landed overnight shows when the lid opens).
    void reassess()
      .then(schedule)
      .catch((err) => console.error("wake checks failed:", err));
    void syncPass({ waking: true });
    setTimeout(() => void syncPass({ waking: true }), 3 * 60_000);
  }, 60_000);
  // Public product facts (SEC fund fees, CFPB card terms, the Treasury yield): each source
  // fetches itself when it's due, so checking every hour costs a few queries.
  const facts = () =>
    refreshFacts(h.db, today())
      .then((results) => {
        for (const r of results) {
          if (r.status === "imported") console.log(`facts: ${r.source} imported ${r.rows} rows`);
          if (r.status === "failed") console.error(`facts: ${r.source} failed: ${r.error}`);
        }
      })
      .catch((err) => console.error("facts refresh failed:", err));
  void facts();
  setInterval(facts, 60 * 60_000);
  if (readMiner) {
    void readMiner();
    setInterval(readMiner, minerIntervalHours() * 3_600_000);
  }
  // A minute in, so the miner's own service (restarted by the same deploy) is listening.
  if (catchUpScan) setTimeout(() => void catchUpScan(), 60_000).unref?.();
  // An installed Tidysum keeps itself on the newest release (decision 0037); a checkout never does.
  const home = process.env.TIDYSUM_HOME;
  const launcher = process.env.TIDYSUM_LAUNCHER;
  if (home && launcher) {
    const pretendRelease = process.env.TIDYSUM_UPDATE_LATEST?.trim().toLowerCase();
    const u = new Updater({
      home,
      env: () => liveEnv(),
      atWork: async () =>
        runner.busy() ||
        (await agentAtWork(agentDb).catch((err) => {
          console.error("update: couldn't tell whether your agent is at work:", err.message);
          return false;
        })),
      spawn: spawnLauncher(launcher, home),
      // For CI (deploy/ci-update-test.sh): a release to pretend is out, checked for sooner.
      ...(pretendRelease ? { latest: async () => pretendRelease } : {}),
    });
    updater = u;
    const check = () =>
      u.check().catch((err) => console.error("update check failed:", (err as Error).message));
    setTimeout(
      () => {
        void check();
        setInterval(check, UPDATE_CHECK_EVERY_MS);
      },
      Number(process.env.TIDYSUM_UPDATE_FIRST_CHECK_SECONDS) * 1000 || FIRST_UPDATE_CHECK_MS,
    );
  }
  // Keep the pool open for the life of the process.
  await new Promise(() => {});
}

/** How long one person's checks may hold up the next person's. */
const PASS_LIMIT_MS = 5 * 60_000;

/**
 * `tidysum host`: one server for several people, each with their own sign-in, accounts and agent
 * (decision 0045). Needs TIDYSUM_HOSTED_URL and a reverse proxy in front that speaks https. People
 * join with a code from `tidysum invite`.
 */
async function runHost(h: DbHandle) {
  const config = loadHostedConfig();
  const origin = config.TIDYSUM_HOSTED_URL;
  const { plaid, cipher, simplefin, plaidKeys } = plaidDeps({
    simplefin: hostedSimpleFin(),
    apart: true,
  });
  outliveDatabase(h.db.$client);
  // Whose accounts changed since they were last looked over.
  const synced = new Set<string>();
  const scheduler = new SyncScheduler(h.db, plaid, cipher, (r) => {
    synced.add(r.itemId);
    // The message can name someone's bank; it is kept with their sync.
    const code = /^[A-Z_]+\/[A-Z_0-9]+/.exec(r.error ?? "")?.[0] ?? "see sync_run";
    const detail = r.status === "succeeded" ? `+${r.added} ~${r.modified} -${r.removed}` : code;
    console.log(`sync ${r.itemId}: ${r.status} ${detail}`);
  });
  const logins = new Logins(h.db, cipher);
  const oauth = new OAuth(h.db, origin, fetchClientMetadata);
  const people = new People({
    databaseUrl: loadDbConfig().DATABASE_URL,
    origin,
    plaid,
    offersPlaid: plaidKeys.configured,
    cipher,
    scheduler,
    verifier: new PlaidWebhookVerifier(plaid),
    simplefin,
    daysRequested: DAYS_REQUESTED,
    products: productTools,
    today,
  });
  const app = createHostedApp({
    origin,
    logins,
    oauth,
    people,
    deletePerson: (userId) => deleteUser(h.db, plaid, cipher, userId, "admin"),
  });
  const server = serve({ fetch: app.fetch, hostname: config.HOST, port: config.PORT }, (info) =>
    console.log(`tidysum host listening on ${config.HOST}:${info.port} for ${origin}`),
  );
  // Longer than the proxy in front keeps a connection, so it never sends into one just closed.
  (server as Server).keepAliveTimeout = 120_000;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000);
    });
  }

  const lookOver = async (userIds: string[]) => {
    // One person at a time: these passes are the heaviest thing the server does. And only so
    // long for each, so one that hangs doesn't end everyone's.
    for (const id of userIds) {
      await within(people.reassess(id), PASS_LIMIT_MS).catch((err) =>
        console.error(`checks for ${id} failed:`, loggable(err)),
      );
    }
  };
  /** Runs `job` now and every `ms`, never twice at once, and outlives its failures. */
  const every = (ms: number, what: string, job: () => Promise<unknown>) => {
    let going = false;
    const run = async () => {
      if (going) return;
      going = true;
      await job()
        .catch((err) => console.error(`${what} failed:`, loggable(err)))
        .finally(() => {
          going = false;
        });
    };
    void run();
    setInterval(run, ms);
  };
  every(60_000, "sync pass", async () => {
    await scheduler.syncDue({
      everyMs: config.SYNC_INTERVAL_MINUTES * 60_000,
      retryMs: config.SYNC_RETRY_MINUTES * 60_000,
    });
    const items = [...synced];
    synced.clear();
    if (!items.length) return;
    const rows = await h.db
      .selectDistinct({ userId: item.userId })
      .from(item)
      .where(inArray(item.id, items));
    await lookOver(rows.map((r) => r.userId));
  });
  every(60 * 60_000, "hourly pass", async () => {
    await refreshVix(h.db, today()).catch((err) =>
      console.error("VIX fetch failed:", (err as Error).message),
    );
    for (const r of await refreshFacts(h.db, today())) {
      if (r.status === "failed") console.error(`facts: ${r.source} failed: ${r.error}`);
    }
    await lookOver(await logins.everyone());
    await logins.prune();
    await oauth.prune();
    await people.closeIdle();
    // Funds only a deleted connection held (SimpleFIN's are kept apart per connection).
    await h.db.execute(sql`delete from security s where s.id like 'sf:o:%'
      and not exists (select 1 from holding h where h.security_id = s.id)`);
  });
  // Keep the pool open for the life of the process.
  await new Promise(() => {});
}

/** `tidysum invite <who it is for>`: a code one person can join `tidysum host` with, once. */
async function runInvite(h: DbHandle, note: string) {
  if (!note) throw new Error("usage: tidysum invite <who it is for>");
  const { tokenKey } = loadConnectionConfig();
  const code = await new Logins(h.db, new TokenCipher(tokenKey)).invite(note);
  console.log(`${loadHostedConfig().TIDYSUM_HOSTED_URL}/join?invite=${code}`);
  console.log("Works once, for 14 days. It isn't shown again.");
}

/**
 * `tidysum demo`: a made-up person at real banks, in a database of its own, through the real sync, detectors
 * and page. Never reads DATABASE_URL or Plaid keys, so it can't touch real data.
 */
async function runDemo(args: string[]) {
  const { values } = parseArgs({ args, options: { static: { type: "string" } } });
  const port = Number(process.env.TIDYSUM_DEMO_PORT || 8090);
  console.log("Setting up the demo household (a made-up person at real banks)...");
  // A Postgres server of the demo's own, apart from your real data, stopped when the demo ends.
  const url = process.env.TIDYSUM_DEMO_DATABASE_URL;
  if (url) return showDemo(url, values.static, port, async () => {});
  const dir = join(tidysumHome(), "demo");
  await ensureLocalPostgres(dir, { database: "postgres" });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void stopLocalPostgresLater(dir).finally(() => process.exit(0)));
  }
  try {
    await showDemo(localPostgresUrl(dir, DEMO_DATABASE), values.static, port, () =>
      stopLocalPostgres(dir).then(() => {}),
    );
  } catch (err) {
    // Don't leave the demo's Postgres running behind a failed demo.
    console.error(err instanceof Error ? err.message : err);
    await stopLocalPostgresLater(dir);
    process.exit(1);
  }
}

/** Fills the demo database at `demoUrl` and serves it, or writes the online demo to `staticDir`. */
async function showDemo(
  demoUrl: string,
  staticDir: string | undefined,
  port: number,
  stopServer: () => Promise<void>,
) {
  await resetDemoDatabase(demoUrl);
  const h = connect(demoUrl);
  const products = withKnownBanks(productTools());
  const { userId, plaid, cipher, agentDb } = await seedDemo(
    h.db,
    demoHousehold(today()),
    products,
    (id) => connectAgent(demoUrl, id),
    { connectProposer: (id) => connectProposer(demoUrl, id) },
  );
  // An agent can try it too, over MCP, with a token that lasts as long as this process.
  const mcpToken = randomBytes(32).toString("base64url");
  const app = createApp({
    db: h.db,
    plaid,
    cipher,
    scheduler: new SyncScheduler(h.db, plaid, cipher, () => {}),
    verifier: new PlaidWebhookVerifier(plaid),
    daysRequested: DAYS_REQUESTED,
    userId,
    agentDb,
    products,
    mcp: { token: mcpToken, policy: policyTools(demoUrl, userId, agentDb), products },
    agentTools: async () => DEMO_AGENT_SERVERS,
    demo: true,
  });
  if (staticDir) {
    // The online demo: the same page, reading a snapshot of this household's API.
    const own = await readOwnerPolicy(h.db, userId);
    await writeDemoSite(
      (path, init) =>
        Promise.resolve(
          app.request(path, { ...init, headers: { ...init?.headers, host: "127.0.0.1" } }),
        ),
      staticDir,
      async () => own && activatePolicy(h.db, userId, own),
    );
    console.log(`wrote the online demo to ${staticDir}`);
    await agentDb.end();
    await h.close();
    await stopServer();
    process.exit(0);
  }
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
    const base = `http://127.0.0.1:${info.port}`;
    console.log(`\nThe demo is ready: open ${base}\n`);
    console.log("Point your own agent at it (Streamable HTTP MCP):");
    console.log(`  URL:   ${base}/mcp`);
    console.log(`  Token: Authorization: Bearer ${mcpToken}`);
    console.log(
      `  As settings: {"mcpServers":{"tidysum-demo":{"type":"http","url":"${base}/mcp","headers":{"Authorization":"Bearer ${mcpToken}"}}}}`,
    );
    console.log("\nCtrl+C stops it. Running it again starts a fresh household.");
  });
  await new Promise(() => {});
}

function notifier(): Notify | undefined {
  const mode = notifyMode();
  return mode === "macos"
    ? macNotify(notifierApp, pageUrl())
    : mode === "log"
      ? logNotify
      : undefined;
}

/**
 * One pass over the actions' days, logged, which also starts the owner's agent on the day's work
 * when they set one up; what `serve` runs every hour and `due` once. The agent settings are read
 * from .env afresh each pass, so `tidysum agent setup` takes effect without a restart.
 */
function scheduleRunner(
  db: DbHandle["db"],
  agentDb: AgentDb,
  userId: string,
  runs = agentRuns(db, agentDb, userId),
) {
  const notify = notifier();
  // One pass at a time: the hourly one, one after an approval and one on waking can meet.
  let going: Promise<ScheduleCheck | null> | null = null;
  const pass = async () => {
    const { command, hours } = agentSettings();
    // Calm markets (decision 0008): today's VIX, before the actions are looked at.
    await refreshVix(db, today()).catch((err) =>
      console.error("VIX fetch failed:", (err as Error).message),
    );
    // A watch the owner's agent found happened (decision 0042): told once, with the agent's words.
    if (notify) {
      await tellWatches(db, userId, notify).catch((err) =>
        console.error("watch notification failed:", (err as Error).message),
      );
    }
    const now = new Date();
    return checkSchedule(db, agentDb, userId, today(), {
      ...(notify ? { notify } : {}),
      ...(command ? { wake: runs.runner.wake(command), busy: runs.runner.busy } : {}),
      hour: now.getHours(),
      hours,
      day: localDay(now),
      now,
    })
      .then((r) => {
        const n = r.due.length + r.due_soon.length + r.overdue.length + r.dispatched.length;
        if (n > 0) {
          console.log(
            `schedule: ${r.due.length} due, ${r.due_soon.length} due soon, ` +
              `${r.overdue.length} overdue, ${r.dispatched.length} handed to your agent`,
          );
        }
        return r;
      })
      .catch((err) => {
        console.error("schedule pass failed:", err);
        return null;
      });
  };
  return () => {
    going ??= pass().finally(() => {
      going = null;
    });
    return going;
  };
}

/** The agent settings as .env has them now (see `liveEnv`). */
function agentSettings() {
  const env = liveEnv();
  return {
    command: agentCommand(env),
    hours: agentHours(env),
    wake: agentWake(env),
    wakeCommand: agentWakeCommand(env),
  };
}

/** The agents' MCP settings, read at most every 30 seconds: ~/.claude.json can be large. */
function agentToolsCache() {
  let last: { at: number; value: Promise<AgentServers[]> } | undefined;
  return () => {
    if (!last || Date.now() - last.at > 30_000) {
      last = { at: Date.now(), value: readAgentServers() };
      last.value.catch(() => {
        last = undefined;
      });
    }
    return last.value;
  };
}

const agentRuns = (db: DbHandle["db"], agentDb: AgentDb, userId: string) =>
  new AgentRuns(db, agentDb, userId, agentSettings);

/**
 * `tidysum upcoming`: the upcoming-money ledger (decision 0040), and the owner's own one-offs:
 * money expected on a day no schedule shows.
 */
async function runUpcoming(h: DbHandle, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { account: { type: "string" }, json: { type: "boolean", default: false } },
  });
  const [sub, ...rest] = positionals;
  const userId = await resolveUserId(h.db);
  if (sub === "add") {
    const [date, amount, direction, ...label] = rest;
    if (!date || !amount || (direction !== "in" && direction !== "out") || !label.length)
      throw new Error(
        `usage: tidysum upcoming add <YYYY-MM-DD> <amount> <in|out> <what it is> [--account <id>]`,
      );
    const input = {
      date,
      amount,
      direction,
      label: label.join(" "),
      account_id: values.account ?? null,
    } as const;
    const problem =
      plannedProblem(input, today()) ??
      (input.account_id && !/^[0-9a-f-]{36}$/i.test(input.account_id)
        ? "--account takes an account id (the MCP tool list_accounts shows them)"
        : null);
    if (problem) throw new Error(problem);
    const [row] = await h.db
      .insert(plannedMoney)
      .values({
        userId,
        date,
        amount: new Big(amount).toFixed(2),
        direction,
        accountId: input.account_id,
        label: input.label.trim(),
        addedBy: "owner",
      })
      .returning({ id: plannedMoney.id });
    await h.db.insert(auditEvent).values({
      userId,
      actor: "admin",
      event: "upcoming.added",
      proposalId: null,
      data: { id: row?.id, ...input, added_by: "owner" },
    });
    console.log(`written down: ${row?.id}`);
    return;
  }
  if (sub === "remove") {
    const id = rest[0];
    if (!id) throw new Error("usage: tidysum upcoming remove <id>");
    const removed = await h.db
      .update(plannedMoney)
      .set({ removedAt: new Date() })
      .where(
        and(
          eq(plannedMoney.id, id),
          eq(plannedMoney.userId, userId),
          isNull(plannedMoney.removedAt),
        ),
      )
      .returning({ id: plannedMoney.id, label: plannedMoney.label });
    if (!removed.length) throw new Error(`nothing written down with id ${id}`);
    await h.db.insert(auditEvent).values({
      userId,
      actor: "admin",
      event: "upcoming.removed",
      proposalId: null,
      data: { id, by: "owner", label: removed[0]?.label },
    });
    console.log("taken back");
    return;
  }
  if (sub && sub !== "show") throw new Error(`usage: tidysum upcoming [show | add | remove]`);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    const loaded = await loadActivePolicy(agentDb);
    const ledger = upcomingMoney(loaded.policy, await readSnapshot(agentDb, today()));
    if (values.json) {
      console.log(JSON.stringify(ledger, null, 2));
      return;
    }
    console.log(
      `Bank cash today ${ledger.bank_cash_today}; buffer ${ledger.buffer.amount ?? "none"}` +
        `${ledger.buffer.payday ? ` (upcoming bills through the ${ledger.buffer.payday} paycheck + cushion)` : ""}; ` +
        `lowest ${ledger.low_point.balance} on ${ledger.low_point.date}.`,
    );
    for (const e of ledger.entries) {
      const sign = e.direction === "in" ? "+" : "-";
      const note = [
        e.may_have_landed ? "may be in already" : null,
        e.bank_cash ? null : "not bank cash",
        e.id ? `${e.added_by}, ${e.id}` : null,
      ].filter(Boolean);
      console.log(
        `${e.date}  ${sign}${e.amount ?? "?"}  ${e.label}${note.length ? ` (${note.join("; ")})` : ""}`,
      );
    }
  } finally {
    await agentDb.end();
  }
}

async function runDue(h: DbHandle) {
  const userId = await resolveUserId(h.db);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    const r = await scheduleRunner(h.db, agentDb, userId)();
    if (r && !r.due.length && !r.due_soon.length && !r.overdue.length && !r.dispatched.length)
      console.log("Nothing new came due.");
  } finally {
    await agentDb.end();
  }
}

/**
 * `tidysum screens`: runs the screen checks now and records what changed, like serve's hourly
 * pass (decision 0026), then prints what fails and the problems the agent reported still open.
 */
async function runScreens(h: DbHandle, asJson: boolean) {
  const userId = await resolveUserId(h.db);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    await recordScreenChecks(h.db, agentDb, userId, productTools(agentDb), today());
    const failing = await failingChecks(agentDb);
    const reported = await listProblems(agentDb, { open: true });
    if (asJson) {
      console.log(JSON.stringify({ failing, reported }, null, 2));
      return;
    }
    console.log(`Screen checks: ${failing.length ? `${failing.length} failing` : "all pass"}`);
    for (const p of failing) console.log(`  [${p.page}] ${p.text}  (${p.check}, fix: ${p.fix})`);
    console.log(`Reported by your agent, still open: ${reported.length ? "" : "none"}`);
    for (const p of reported) {
      console.log(
        `  ${p.id}  [${p.page}, ${p.kind}] ${p.text}${p.expected ? `  expected: ${p.expected}` : ""}`,
      );
    }
  } finally {
    await agentDb.end();
  }
}

/**
 * `tidysum preview [--json]` (decision 0030): what this version of Tidysum changes for the owner.
 * Captures their findings, actions and screen checks, runs the pass `serve` runs after a sync, and
 * prints the difference. Meant for a copy of the database (deploy/preview.sh makes one): it writes
 * what that pass writes. Exits 3 when the pass brings a new problem Tidysum's code causes.
 */
async function runPreview(h: DbHandle, asJson: boolean): Promise<number> {
  // It runs the whole pass and writes what it finds: only ever on the copy deploy/preview.sh makes.
  const name = new URL(loadDbConfig().DATABASE_URL).pathname.replace(/^\//, "");
  if (!/^tidysum_preview/.test(decodeURIComponent(name))) {
    console.error(
      "tidysum preview runs only on a copy of the database: use deploy/preview.sh <commit> or --patch <file>.",
    );
    return 64;
  }
  const userId = await resolveUserId(h.db);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    const sources = productTools(agentDb);
    const day = today();
    const before = await capturePreview(agentDb, sources, day);
    await refreshMisallocations(h.db, agentDb, userId, await loadCatalogs(sources), day);
    await draftActions(
      h.db,
      userId,
      new Date(),
      await allocationNow(agentDb, today()),
      await readWorkplacePlans(agentDb),
    );
    await dropSoldSales(h.db, agentDb, userId, today());
    // As serve does: without it, an idea's old steps read as moving cash the pass just planned.
    await restepIdeaActions(
      h.db,
      userId,
      await readIdeas(agentDb, await loadCatalogs(sources), day),
    );
    await settleAutopaySwitches(h.db, agentDb, userId, day);
    const diff = diffPreview(before, await capturePreview(agentDb, sources, day));
    console.log(asJson ? JSON.stringify(diff, null, 2) : previewText(diff));
    return diff.blocking.length ? 3 : 0;
  } finally {
    await agentDb.end();
  }
}

/** `tidysum problems close <id> [note]`: whoever fixed a reported problem closes it. */
async function runProblems(h: DbHandle, args: string[]) {
  const [sub, id, ...note] = args;
  const n = Number(id);
  if (sub !== "close" || !Number.isInteger(n) || n <= 0) {
    throw new Error(`usage: tidysum problems close <id> [note]\n\n${USAGE}`);
  }
  const ok = await closeProblem(h.db, await resolveUserId(h.db), n, note.join(" ") || "Fixed.");
  if (!ok) throw new Error(`no reported problem ${n}`);
  console.log(`closed problem ${n}`);
}

/** `tidysum work`: what the owner's agent would be handed now, and whether the daily run is on. */
async function runWork(h: DbHandle) {
  const userId = await resolveUserId(h.db);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    const work = agentWork(await listActions(agentDb, today()));
    console.log(`Ready for your agent: ${work.length ? "" : "nothing"}`);
    for (const a of work) {
      const when = a.due_by ? `  (due by ${a.due_by})` : "";
      console.log(`  ${a.id}  ${a.title}${when}${a.next_step ? `  next: ${a.next_step}` : ""}`);
    }
    const env = liveEnv();
    const [from, to] = agentHours(env);
    console.log(
      agentCommand(env)
        ? `Daily run: on. While Tidysum runs, it starts your agent (TIDYSUM_AGENT_COMMAND) on this once a day, between ${from}:00 and ${to}:00.`
        : isAgentCommandOff(env.TIDYSUM_AGENT_COMMAND)
          ? "Daily run: your agent checks in on its own schedule (TIDYSUM_AGENT_COMMAND=off); it calls start_check_in."
          : `Daily run: off. Run \`tidysum agent setup\` (it finds your agent), or set TIDYSUM_AGENT_COMMAND in ${envFile()} to your agent's command.`,
    );
  } finally {
    await agentDb.end();
  }
}

async function runActions(h: DbHandle) {
  const userId = await resolveUserId(h.db);
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    const r = await listActions(agentDb, today());
    const days = (a: (typeof r.queue)[number]) =>
      [
        a.starts_on ? `from ${a.starts_on}` : "",
        a.due_by ? `due by ${a.due_by}` : "",
        a.wait_for === "calm_markets"
          ? a.timing === "waiting"
            ? `waits for calm markets, VIX ${a.market?.vix ?? "unknown"}`
            : `markets calm, VIX ${a.market?.vix ?? "?"}`
          : "",
      ]
        .filter(Boolean)
        .join(", ");
    const line = (a: (typeof r.queue)[number]) => {
      const when = days(a);
      const next = a.headline ? `  next: ${a.headline}` : "";
      return `  ${a.id}  ${a.title}${when ? `  (${when}${a.timing === "overdue" ? ", overdue" : ""})` : ""}${next}`;
    };
    for (const [label, list] of [
      ["To approve", r.queue],
      ["In progress", r.in_progress],
      ["Scheduled", r.scheduled],
      ["Sign-up bonuses to approve (on the Bonuses page)", r.extras],
    ] as const) {
      console.log(`${label}: ${list.length ? "" : "none"}`);
      for (const a of list) console.log(line(a));
    }
  } finally {
    await agentDb.end();
  }
}

function policyTools(databaseUrl: string, userId: string, agentDb: AgentDb): PolicyTools {
  return {
    proposer: connectProposer(databaseUrl, userId),
    loadPolicy: () => loadActivePolicy(agentDb),
  };
}

/** Resolves the acting user on a short-lived owner connection. */
async function currentUser(url: string): Promise<string> {
  const h = connect(url);
  try {
    return await resolveUserId(h.db);
  } finally {
    await h.close();
  }
}

/**
 * The catalog files; with an agent connection, agents' fact checks and the SEC's fund fees are
 * laid over them, as every recommendation uses them.
 */
function productTools(db?: AgentDb): ProductTools {
  const path = productsPath();
  const cards = cardsPath();
  const files: ProductTools = {
    loadCatalog: () => loadCatalogFile(path),
    loadCardCatalog: () => loadCardCatalogFile(cards),
    loadSecurityCatalog: () => loadSecurityCatalogFile(securitiesPath()),
    loadBonusCatalog: () => loadBonusCatalogFile(bonusesPath()),
  };
  return db ? forOwnerPreferences(forUserRegion(withPublicFacts(files, db), db), db) : files;
}

/** The card catalog with agents' fact checks laid over it. */
const cardCatalogFor = (db: AgentDb) =>
  productTools(db).loadCardCatalog?.() ?? loadCardCatalogFile(cardsPath());

const today = () => new Date().toISOString().slice(0, 10);

/** stdout carries the MCP protocol, so nothing else may print to it. */
async function runMcp() {
  const url = loadDbConfig().DATABASE_URL;
  const userId = await currentUser(url);
  const db = connectAgent(url, userId);
  const policy = policyTools(url, userId, db);
  // An update restarts Tidysum's Postgres while the agent's app stays open.
  outliveDatabase(db);
  outliveDatabase(policy.proposer);
  const server = createTidysumMcpServer(db, policy, productTools(db), { research: !!minerDir() });
  server.server.onclose = () => {
    void db.end();
    void policy.proposer.end();
  };
  // The server that started this one for an update does the watching (src/mcp/followUpdates.ts).
  if (process.env[FOLLOWED_ENV]) return void (await server.connect(new StdioServerTransport()));
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  await server.connect(theirs);
  const end = await followUpdates({
    client: new StdioServerTransport(),
    server: mine,
    ...versionOnDisk(installedFromEnv(), repoRoot()),
  });
  // The agent's app closed.
  process.stdin.once("end", end);
}

async function runFacts() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    for (const s of await readFactSources(db)) {
      const when = s.last_ok ? `last fetched ${s.last_ok.slice(0, 16)}` : "never fetched";
      const file = s.last_file ? ` (${s.last_file})` : "";
      console.log(
        `${s.source}: ${when}${file}${s.last_error ? `; last error: ${s.last_error}` : ""}`,
      );
    }
    const t = await readTreasuryBenchmark(db);
    console.log(
      t
        ? `3-month Treasury yield: ${t.yield}% (${t.as_of})`
        : "3-month Treasury yield: not fetched yet",
    );
    const products = productTools(db);
    const stale = staleFacts(
      await products.loadCatalog(),
      await products.loadCardCatalog?.(),
      await readFactChecks(db),
      await readCardSurvey(db),
      today(),
    );
    console.log(
      stale.length
        ? "\nFor your agent to re-check (list_stale_facts):"
        : "\nEvery catalog rate is current.",
    );
    for (const f of stale)
      console.log(`  ${f.kind} ${f.product_id}: ${f.reasons.join("; ")}  ${f.source_url}`);
  } finally {
    await db.end();
  }
}

async function runFundFees() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const r = await readHoldingFees(db);
    for (const f of r.funds) {
      const name = f.ticker ?? f.security_name ?? "a position";
      console.log(
        f.expense_ratio
          ? `  ${name}: ${f.expense_ratio}% a year, ${f.annual_cost}/yr (${f.fee_as_of})`
          : `  ${name}: unknown, ${f.why_unknown}`,
      );
    }
    console.log(
      `\nFund fees cost about ${r.annual_cost}/yr` +
        (r.weighted_expense_ratio ? ` (${r.weighted_expense_ratio}% on average)` : "") +
        (r.priced_share ? `, for ${r.priced_share}% of your holdings` : ""),
    );
  } finally {
    await db.end();
  }
}

async function runCheck() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const loaded = await loadActivePolicy(db);
    const findings = evaluatePolicy(
      loaded.policy,
      await readSnapshot(db, today()),
      await loadSecurityCatalogFile(securitiesPath()),
    );
    console.log(`policy ${loaded.versionId.slice(0, 12)}`);
    for (const f of findings) {
      const cost = f.annual_cost ? ` Costs ${f.annual_cost}/yr if left.` : "";
      console.log(`  [${f.status}] ${f.check}: ${f.summary}${cost}`);
    }
  } finally {
    await db.end();
  }
}

async function runResearch() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const r = await readResearchReport(db, today(), 10);
    if (r.state === "off") {
      console.log("research: investing is off for this user");
      return;
    }
    console.log(r.note);
    if (r.sleeve) {
      console.log(
        `Research sleeve: ${r.sleeve.current}% of investable assets, cap ${r.sleeve.cap}%${r.sleeve.over ? " (over: new money skips it)" : ""}`,
      );
    } else console.log("No research_sleeve in the policy: nothing may be bought from these lists.");
    for (const l of r.lists) {
      console.log(
        `\n${l.label}: run ${l.run.run_id}, ${l.run.status}${l.run.status === "partial" ? ` (${l.run.fetched_pct ?? "?"}% fetched)` : ""}, as of ${l.run.as_of} (${l.run.age_days} days${l.run.stale ? ", stale" : ""}), scoring v${l.run.scoring_version ?? "?"}`,
      );
      for (const lim of l.run.limitations) console.log(`  limitation: ${lim}`);
      for (const c of l.candidates) {
        const held = c.held ? ` [held: ${c.held}]` : "";
        console.log(`  ${c.rank}. ${c.ticker} ${c.name ?? ""} ${c.score ?? "n/a"}${held}`);
        console.log(`     ${c.summary}`);
      }
      if (l.biggest_drops.length) {
        console.log("  Biggest drops among its conviction picks:");
        for (const c of l.biggest_drops) {
          const held = c.held ? ` [held: ${c.held}]` : "";
          console.log(
            `    ${c.ticker} ${c.name ?? ""}: ${c.drop_pct}% below its high, rank ${c.rank}${held}`,
          );
        }
      }
    }
    for (const w of r.warnings) console.log(`! ${w}`);
  } finally {
    await db.end();
  }
}

async function runAllocation() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const r = await readAllocation(db, await loadSecurityCatalogFile(securitiesPath()), today());
    if (r.state !== "ready" && !r.own_picks) {
      console.log(`allocation: ${r.state}`);
      return;
    }
    const free = r.free_to_invest;
    if (free) {
      console.log(`Free to invest: ${free.total} ${free.currency}`);
      for (const p of free.places) {
        console.log(`  ${p.amount} ${p.name}${p.fund ? ` (in ${p.fund})` : ""}`);
      }
    }
    if (r.state !== "ready") {
      console.log("You pick your own investments, so there is no target mix.");
      return;
    }
    for (const b of r.buckets) {
      if (b.target === null || b.drift === null) {
        console.log(`  ${b.label}: ${b.current}%`);
        continue;
      }
      const sign = b.drift.startsWith("-") ? "" : "+";
      console.log(`  ${b.label}: ${b.current}% (target ${b.target}%, ${sign}${b.drift})`);
    }
    if (r.unclassified.percent !== "0.0") {
      const which = r.unclassified.holdings.map((x) => x.ticker ?? x.name).join(", ");
      console.log(`  not classified: ${r.unclassified.percent}% (${which})`);
    }
    if (r.own_picks) {
      console.log("You pick your own investments, so there is no target mix.");
      return;
    }
    if (!r.rebalance) console.log(`Within ${r.drift_band} points of every target.`);
    const nm = r.new_money;
    console.log(
      nm.basis === "target"
        ? "New money: follow the targets."
        : `New money, until about ${nm.catch_up ?? "?"}% of today's portfolio has gone in:`,
    );
    for (const s of nm.split) {
      console.log(`  ${s.percent}% ${s.bucket}${s.buy ? ` (${s.buy.ticker})` : ""}`);
    }
    if (r.moves.length) console.log("Or, to rebalance now by selling:");
    for (const m of r.moves) {
      console.log(`Move ${m.points} points from ${m.from} to ${m.to}:`);
      for (const s of m.sell) {
        const gain = s.gain === null ? "" : `, ${s.gain}% vs cost`;
        console.log(
          `  sell ${s.percent_of_position}% of ${s.ticker ?? s.name} in ${s.account_name}${gain}`,
        );
      }
      if (m.uncovered !== "0.0") console.log(`  sell ${m.uncovered} points from other holdings`);
      if (m.buy) console.log(`  buy ${m.buy.ticker}`);
    }
    for (const n of r.notes) console.log(n);
  } finally {
    await db.end();
  }
}

async function runProposals() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const { proposals } = await listProposals(db, { limit: 20 });
    if (proposals.length === 0) console.log("no proposals");
    for (const p of proposals) {
      console.log(`${p.created_at} [${p.state}] ${p.title} (${p.source})`);
      for (const a of p.actions) {
        const what =
          a.kind === "trade"
            ? `${a.side} ${a.amount} of ${a.symbol} in ${a.from_account}`
            : `${a.amount} from ${a.from_account} to ${a.to_account}`;
        console.log(`    ${a.seq}. ${a.kind}: ${what}`);
      }
      for (const v of p.validation.violations) console.log(`    blocked: ${v}`);
    }
  } finally {
    await db.end();
  }
}

async function runBonuses() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const plan = await readBonusPlan(db, await loadCatalogs(productTools(db)), today());
    if (!plan) return console.log("no welcome bonus catalog configured");
    for (const i of plan.items) {
      const head = `${i.status.padEnd(11)} ${i.name} (${i.kind})`;
      if (i.status === "not_for_you") {
        console.log(`${head}: ${i.why}`);
        continue;
      }
      console.log(
        `${head}: $${i.gross} bonus, $${i.tax} tax, net $${i.net}` +
          `${i.start_on ? `, start ${i.start_on}` : ""}${i.why ? ` (${i.why})` : ""}`,
      );
      if (i.plan) console.log(`    ${i.plan}`);
      for (const d of i.downsides) console.log(`    - ${d}`);
      for (const c of i.community) console.log(`    forum: ${c.note} (${c.source_url})`);
      console.log(`    ${i.source_url} (checked ${i.verified_on})`);
    }
    console.log(`\nIn progress and next: $${plan.total_net} after tax and costs.`);
    for (const a of plan.assumptions) console.log(`  * ${a}`);
  } finally {
    await db.end();
  }
}

async function runIdeas() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const r = await readIdeas(db, await loadCatalogs(productTools(db)), today());
    if (!r.ideas.length) console.log(`No ideas worth $${r.min_annual_value} a year or more.`);
    for (const i of r.ideas) {
      console.log(
        `${i.status.padEnd(13)} ${i.name}: about $${i.annual_value} a year at ${i.apy}%` +
          `${i.needs ? ` (needs ${i.needs})` : ""}`,
      );
      for (const w of i.why_not_an_action) console.log(`    why not an action: ${w}`);
      for (const c of i.catches) console.log(`    catch: ${c}`);
      if (i.fits)
        console.log(
          `    doesn't fit yet: ${i.fits}${i.fits_from ? ` (fits from ${i.fits_from})` : ""}`,
        );
      if (i.considered) {
        console.log(
          `    your agent passed ${i.considered.at.slice(0, 10)}: ${i.considered.reason} (again ${i.considered.revisit_after})`,
        );
      }
      if (i.action) console.log(`    action ${i.action.id}: ${i.action.state}`);
      for (const [n, st] of i.steps.entries()) {
        console.log(`    step ${n + 1} (${st.by}): ${st.text}`);
      }
    }
    for (const h of r.held) console.log(`held          ${h.label}: ${h.why}`);
  } finally {
    await db.end();
  }
}

async function runProducts() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const catalog = await productTools(db).loadCatalog();
    const r = await compareWithSpare(db, catalog, today());
    if (r.accounts.length === 0) console.log("no checking, savings or cash management accounts");
    for (const a of r.accounts) {
      const where = a.institution_name ? ` at ${a.institution_name}` : "";
      console.log(
        `${a.account_name}${where}: ${a.balance} (${a.balance_basis}), earning ` +
          `${a.current.annual_interest}/yr (${a.current.effective_apy}% effective), ` +
          `fees ${a.current.annual_fees}/yr`,
      );
      if (a.skipped) console.log(`    skipped: ${a.skipped}`);
      else if (a.alternatives.length === 0) console.log("    nothing in the catalog beats it");
      for (const alt of a.alternatives.slice(0, 3)) {
        const cond = alt.requires ? ` if ${alt.requires}` : "";
        console.log(
          `    +${alt.annual_gain}/yr  ${alt.name} at ${alt.apy}% APY${cond}` +
            ` (${alt.rates_as_of}, ${alt.source_url})${alt.stale ? " STALE" : ""}`,
        );
      }
    }
    console.log(
      `\nNot switching costs about ${r.annual_loss}/yr (${r.monthly_loss}/month); ` +
        `${r.annual_loss_without_conditions}/yr using only rates with no conditions.`,
    );
    for (const w of r.warnings) console.log(`warning: ${w}`);
  } finally {
    await db.end();
  }
}

async function runCashHistory() {
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const catalog = await productTools(db).loadCatalog();
    const r = await readCashHistoryReport(db, catalog, today());
    if (!r.window) {
      for (const w of r.warnings) console.log(`warning: ${w}`);
      return;
    }
    console.log(
      `${r.window.from} to ${r.window.to} (${r.window.days} days), buffer ${r.buffer} (${r.buffer_basis})`,
    );
    for (const a of r.accounts) {
      const where = a.institution_name ? ` at ${a.institution_name}` : "";
      const check = a.check.snapshots
        ? `, ${a.check.snapshots} earlier balances off by at most ${a.check.largest_difference}`
        : "";
      console.log(
        `  ${a.name}${where}: now ${a.latest_balance}, averaged ${a.average_balance}, ` +
          `earned ${a.interest_earned} in interest${check}`,
      );
    }
    console.log("\nmonth     avg cash   above buffer   earned   would have earned   lost");
    for (const m of r.monthly) {
      console.log(
        `${m.month}  ${m.average_balance.padStart(10)} ${m.average_idle.padStart(12)} ` +
          `${m.interest_earned.padStart(10)} ${m.would_have_earned.padStart(16)} ${m.lost.padStart(10)}`,
      );
    }
    console.log("\nbenchmark (today's APY, no conditions)       would have earned     lost");
    for (const b of r.benchmarks) {
      console.log(
        `  ${`${b.name} ${b.apy}%`.padEnd(40)} ${b.would_have_earned.padStart(12)} ${b.lost.padStart(10)}`,
      );
    }
    console.log(
      `\nCash averaged ${r.average_balance}, ${r.average_idle} of it above the buffer, and earned ` +
        `${r.interest_earned}. In ${r.best?.name ?? "a high-yield account"} it would have earned ` +
        `${r.best?.would_have_earned ?? "0.00"}: ${r.lost} lost, about ${r.lost_per_year}/yr.`,
    );
    if (r.last_365_days) console.log(`Last 365 days: ${r.last_365_days.lost} lost.`);
    for (const w of r.warnings) console.log(`warning: ${w}`);
  } finally {
    await db.end();
  }
}

/** --card <account_id>=<card_id>, for cards the bank doesn't name. */
function cardOverrides(values: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values ?? []) {
    const [account, card] = v.split("=");
    if (!account || !card) throw new Error(`--card expects <account_id>=<card_id>, got ${v}`);
    out[account] = card;
  }
  return out;
}

async function runCards(args: string[]) {
  const { values } = parseArgs({ args, options: { card: { type: "string", multiple: true } } });
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const catalog = await cardCatalogFor(db);
    const day = today();
    const r = compareCards(
      catalog,
      await readSpending(db, day),
      await readHeldCards(db),
      day,
      cardOverrides(values.card),
      totalInterest(await readCardFees(db, day)),
      await readPaidMemberships(db, day),
    );
    console.log(`Spending ${r.window.from} to ${r.window.to}:`);
    for (const c of r.spending.by_category) {
      console.log(
        `  ${c.label}: ${c.on_cards} on cards, ${c.from_bank} from bank` +
          (c.card_payable ? "" : ` (${c.card_note ?? "not usually card-payable"})`),
      );
    }
    if (r.spending.bank_payees.length) console.log("Paid from bank in categories cards take:");
    for (const p of r.spending.bank_payees) {
      const why = { could_go_on_card: "could go on a card", stopped: "stopped" }[
        p.status as string
      ];
      console.log(
        `  ${p.payee}: ${p.amount}, ${p.payments} payments, last ${p.last_date ?? "?"} (${why ?? p.note})`,
      );
    }
    console.log("Your cards:");
    for (const h of r.held_cards) {
      const pick = h.pick ? `; pick ${h.pick.choice} as ${h.pick.label}` : "";
      const added = h.added_id ? "added by hand, " : "";
      console.log(
        `  ${h.account_name} (${added}${h.account_id ?? h.added_id}): ${h.card_name}${pick}`,
      );
    }
    console.log(
      `Rewards per year: ${r.rewards.current} now, ${r.rewards.with_bank_spending_on_cards} with ` +
        `card-payable bank spending on your best card, ${r.rewards.with_recommended_cards} with ` +
        "the recommended cards (net of their fees)",
    );
    if (r.recommendations.length === 0) console.log("No card in the catalog would pay for itself.");
    for (const c of r.recommendations.slice(0, 5)) {
      const fee = c.annual_fee === "0.00" ? "no annual fee" : `${c.annual_fee} annual fee`;
      console.log(`  +${c.annual_gain}/yr  ${c.name} (${fee}; ${c.source_url})`);
      for (const e of c.earns_on) console.log(`      ${e.percent}% on ${e.spend} of ${e.category}`);
    }
    if (r.recommended_wallet.card_ids.length) {
      console.log(
        `Best to add: ${r.recommended_wallet.card_ids.join(" + ")}, ` +
          `+${r.recommended_wallet.annual_gain}/yr together`,
      );
    }
    for (const w of r.warnings) console.log(`warning: ${w}`);
  } finally {
    await db.end();
  }
}

async function runMisallocations(h: DbHandle) {
  const url = loadDbConfig().DATABASE_URL;
  const userId = await resolveUserId(h.db);
  const db = connectAgent(url, userId);
  try {
    const catalogs = await loadCatalogs(productTools(db));
    const day = today();
    const recorded = await refreshMisallocations(h.db, db, userId, catalogs, day);
    const drafted = await draftActions(
      h.db,
      userId,
      new Date(),
      await allocationNow(db, today()),
      await readWorkplacePlans(db),
    );
    await settleAutopaySwitches(h.db, db, userId, day);
    const r = await misallocationReport(db, catalogs, day);
    if (r.items.length === 0) console.log("Nothing found in the wrong place.");
    for (const m of r.items) {
      const tag = m.state === "dismissed" ? " (dismissed)" : "";
      console.log(`${m.annual_cost.padStart(10)}/yr  [${m.category}] ${m.summary}${tag}`);
      console.log(`              ${m.action} (${m.id})`);
    }
    console.log(
      `\nAbout ${r.annual_cost}/yr (${r.monthly_cost}/month) in all: ` +
        Object.entries(r.by_category)
          .map(([k, v]) => `${k} ${v}`)
          .join(", "),
    );
    const { totals } = await listMisallocations(db, { limit: 1 });
    if (totals && totals.resolved > 0) {
      console.log(
        `Acted on so far: ${totals.resolved}, worth ${totals.resolved_annual_cost}/yr estimated, ` +
          `${totals.realized_annual_value}/yr measured.`,
      );
    }
    console.log(
      `Recorded: ${recorded.found} new, ${recorded.resolved} resolved, ${recorded.withdrawn} withdrawn.`,
    );
    console.log(
      `Actions: ${drafted.drafted} drafted, ${drafted.confirmed} confirmed, ${drafted.withdrawn} withdrawn.`,
    );
    for (const n of r.not_covered) console.log(`not covered: ${n}`);
    for (const w of r.warnings) console.log(`warning: ${w}`);
  } finally {
    await db.end();
  }
}

async function runCardFor(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      merchant: { type: "string" },
      category: { type: "string" },
      amount: { type: "string" },
      foreign: { type: "boolean", default: false },
      card: { type: "string", multiple: true },
    },
  });
  const url = loadDbConfig().DATABASE_URL;
  const db = connectAgent(url, await currentUser(url));
  try {
    const catalog = await cardCatalogFor(db);
    const history =
      values.merchant && !values.category ? await merchantCategory(db, values.merchant) : null;
    const r = adviseOnPurchase(
      catalog,
      await readHeldCards(db),
      {
        amount: values.amount,
        category: values.category,
        merchant: values.merchant,
        foreign: values.foreign,
      },
      history,
      cardOverrides(values.card),
    );
    console.log(`${r.category_label} (${r.category_basis})`);
    for (const c of r.your_cards) {
      console.log(
        `  ${c.percent}%  ${c.card_name}` +
          (c.reward ? ` = ${c.reward}` : "") +
          (c.note ? ` (${c.note})` : ""),
      );
    }
    if (r.your_cards.length === 0) console.log("  no credit cards linked");
    const b = r.better_card_elsewhere;
    if (b)
      console.log(`A card you don't have would earn ${b.percent}%: ${b.name} (${b.source_url})`);
  } finally {
    await db.end();
  }
}

async function runImportCsv(h: DbHandle, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      into: { type: "string" },
      institution: { type: "string" },
      account: { type: "string" },
      type: { type: "string" },
      subtype: { type: "string" },
      currency: { type: "string", default: "USD" },
      "date-col": { type: "string" },
      "amount-col": { type: "string" },
      "desc-col": { type: "string" },
      "flip-sign": { type: "boolean", default: false },
      swap: { type: "boolean", default: false },
      out: { type: "string" },
      balance: { type: "string" },
      "as-of": { type: "string" },
    },
  });
  const [file] = positionals;
  const { out } = values;
  if (out !== undefined && out !== "negative" && out !== "positive") {
    throw new Error("--out is negative or positive: the sign money out has in the file");
  }
  // --flip-sign says how to read a signed column, so it goes with reading the columns as named.
  const named =
    values["date-col"] || values["amount-col"] || values["desc-col"] || values["flip-sign"];
  if (out && values.swap) throw new Error("--out already says which way; leave --swap out");
  if (named && (out || values.swap)) {
    throw new Error(
      "--out and --swap are for when Tidysum works the columns out itself. With columns named, " +
        "pass --flip-sign when purchases are negative",
    );
  }
  const userId = await resolveUserId(h.db);
  const { country, currency } = await readRegion(h.db, userId);
  if (file && values.into) {
    const text = await readFile(file, "utf8");
    const where = { userId, country, currency, today: today() };
    if (values["flip-sign"]) {
      throw new Error("--into works the columns out itself; pass --swap to turn it around");
    }
    const seen = await previewImport(h.db, values.into, { text, out }, where);
    if (seen.turned.length * 2 > seen.rows) throw new Error(TURNED);
    if (seen.unsure && !values.swap && !out) {
      throw new Error(
        `the file doesn't say which way the money went; read as is, ${seen.out} is out and ` +
          `${seen.in} is in. Nothing was saved. Pass --swap to turn that around, --out to say ` +
          "which sign money out has (negative or positive), or give the file " +
          "to your agent, which looks at the rows first.",
      );
    }
    const r = await importInto(h.db, values.into, { text, swap: values.swap, out }, where);
    console.log(
      `imported ${r.added} new transactions (${r.already} already present` +
        `${r.left_out ? `, ${r.left_out} left out: the link or another file covers those days and shows something else` : ""})`,
    );
    return;
  }
  if (!file || !values.institution || !values.account || !values.type) {
    throw new Error(`import-csv needs a file, --institution, --account and --type\n\n${USAGE}`);
  }
  const text = await readFile(file, "utf8");
  const statement = named
    ? undefined
    : readStatement(text, { accountType: values.type, country, swap: values.swap, out });
  if (statement?.unsure && !values.swap && !out) {
    const out = statement.rows.filter((r) => !r.amount.startsWith("-")).length;
    throw new Error(
      `the file doesn't say which way the money went; read as is, ${out} of its ` +
        `${statement.rows.length} rows are money out. Nothing was saved. Name its columns ` +
        "(--date-col, --amount-col, --desc-col, with --flip-sign when purchases are negative), pass --swap to turn it around, or " +
        "give the file to your agent, which looks at the rows first.",
    );
  }
  const r = await importCsv(
    h.db,
    text,
    {
      userId,
      institution: values.institution,
      account: values.account,
      type: values.type,
      ...(values.subtype ? { subtype: values.subtype } : {}),
      currency: values.currency,
      columns: {
        date: values["date-col"] ?? "Date",
        amount: values["amount-col"] ?? "Amount",
        description: values["desc-col"] ?? "Description",
      },
      flipSign: values["flip-sign"],
      ...(values.balance ? { balance: values.balance } : {}),
      ...(values["as-of"] ? { balanceOn: values["as-of"] } : {}),
    },
    new Date(),
    statement,
  );
  console.log(
    `imported ${r.inserted} new transactions (${r.skipped} already present` +
      `${r.left_out ? `, ${r.left_out} left out: they look like ones already there, in other words` : ""})`,
  );
  if (r.balanceOn) console.log(`balance saved as of ${r.balanceOn}`);
}

async function runInstructions(h: DbHandle, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "if-configured": { type: "boolean", default: false },
      "if-missing": { type: "boolean", default: false },
      on: { type: "string" },
      by: { type: "string" },
    },
  });
  const [sub, given] = positionals;
  const userId = await resolveUserId(h.db);
  if (sub === "set") {
    const file = given ?? planPath();
    if (!file) {
      if (values["if-configured"]) return;
      throw new Error("usage: tidysum instructions set <file> (or set TIDYSUM_PLAN_FILE)");
    }
    // A deploy loads the file only the first time: after that the Agent page is where they change.
    if (values["if-missing"] && (await hasInstructions(h.db, userId))) return;
    await setInstructionsFile(h.db, userId, file);
    console.log(`instructions saved from ${file}`);
    return;
  }
  if (sub === "show") {
    const [row] = await h.db
      .select({ markdown: financialPlan.markdown })
      .from(financialPlan)
      .where(eq(financialPlan.userId, userId));
    console.log(row ? row.markdown : "no instructions yet; write them on the Agent page");
    return;
  }
  if (sub === "decide") {
    // A decision the owner made somewhere else (a chat with a person or another assistant):
    // recorded where every agent reads it before acting.
    const text = positionals.slice(1).join(" ");
    const added = await addDecision(h.db, userId, {
      text,
      on: values.on ?? today(),
      by: values.by ?? "cli",
    });
    console.log(added ? "decision added to the instructions" : "already in the instructions");
    return;
  }
  if (sub === "clear") {
    await clearInstructions(h.db, userId);
    console.log("instructions cleared");
    return;
  }
  throw new Error(
    `usage: tidysum instructions set [file] [--if-configured] [--if-missing] | show | clear | decide "<what the owner decided>" [--on YYYY-MM-DD] [--by <who>]\n\n${USAGE}`,
  );
}

/** `tidysum agent did`: an agent's work outside Tidysum, into the Agent page's history. */
async function runAgentDid(h: DbHandle, args: string[]) {
  const [sub, ...rest] = args;
  const flag = (name: string) => {
    const at = rest.indexOf(name);
    if (at < 0) return undefined;
    const v = rest[at + 1];
    if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
    rest.splice(at, 2);
    return v;
  };
  const where = flag("--where");
  const as = flag("--as");
  const text = rest.join(" ").trim();
  if (sub !== "did" || !text) {
    throw new Error(`usage: tidysum agent did <text> [--where <site>] [--as <agent>]\n\n${USAGE}`);
  }
  const name =
    (as ?? "agent")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .slice(0, 40) || "agent";
  await h.db.insert(auditEvent).values({
    userId: await resolveUserId(h.db),
    actor: `mcp:${name}`,
    event: "agent.worked",
    proposalId: null,
    data: workReport({ text, where: where ?? null }),
  });
  console.log("recorded in the Agent page's history");
}

async function runAccountJob(h: DbHandle, args: string[]) {
  const [sub, id, ...rest] = args;
  if (sub !== "job" || !id) {
    throw new Error(
      `usage: tidysum account job <account_id> [text] [--keep <amount>|--keep none]\n\n${USAGE}`,
    );
  }
  const at = rest.indexOf("--keep");
  const keepArg = at >= 0 ? rest[at + 1] : undefined;
  if (at >= 0 && !keepArg) throw new Error("--keep needs an amount, or none");
  const words = at >= 0 ? [...rest.slice(0, at), ...rest.slice(at + 2)] : rest;
  const keep = keepArg === undefined ? undefined : keepArg === "none" ? null : keepArg;
  const job = words.join(" ").trim() || null;
  const known =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) &&
    (await setAccountJob(h.db, await resolveUserId(h.db), id, job, keep));
  if (!known) {
    throw new Error(`no account ${id}; the MCP tool list_accounts shows the ids`);
  }
  console.log(
    job
      ? `job saved: ${job}${keep ? ` (keeps ${keep})` : keep === null ? " (keeps nothing)" : ""}`
      : "job cleared",
  );
}

async function runWorkplace(h: DbHandle, args: string[]) {
  const [sub, accountId, file] = args;
  const userId = await resolveUserId(h.db);
  if (sub === "set" && accountId && file) {
    const facts = await setWorkplacePlan(
      h.db,
      userId,
      accountId,
      JSON.parse(await readFile(file, "utf8")),
    );
    console.log(`recorded ${facts.plan_name} as of ${facts.as_of}`);
    return;
  }
  if (sub === "show") {
    const rows = await h.db
      .select({
        accountId: workplacePlan.accountId,
        asOf: workplacePlan.asOf,
        facts: workplacePlan.facts,
      })
      .from(workplacePlan)
      .where(eq(workplacePlan.userId, userId));
    if (rows.length === 0) console.log("no workplace plan recorded");
    for (const r of rows) {
      const name = (r.facts as { plan_name?: string }).plan_name ?? "?";
      console.log(`${r.accountId}  ${name}  as of ${r.asOf}`);
    }
    return;
  }
  throw new Error(
    `usage: tidysum workplace set <account_id> <file> | tidysum workplace show\n\n${USAGE}`,
  );
}

async function runIra(h: DbHandle, args: string[]) {
  const [sub, file] = args;
  const userId = await resolveUserId(h.db);
  if (sub === "set" && file) {
    const facts = await setIraYear(h.db, userId, JSON.parse(await readFile(file, "utf8")));
    console.log(`recorded IRA contributions for ${facts.tax_year} as of ${facts.as_of}`);
    return;
  }
  if (sub === "show") {
    const rows = await h.db
      .select({ taxYear: iraYear.taxYear, asOf: iraYear.asOf, facts: iraYear.facts })
      .from(iraYear)
      .where(eq(iraYear.userId, userId))
      .orderBy(iraYear.taxYear);
    if (rows.length === 0) console.log("no IRA years recorded");
    for (const r of rows) console.log(`${r.taxYear}  as of ${r.asOf}  ${JSON.stringify(r.facts)}`);
    return;
  }
  throw new Error(`usage: tidysum ira set <file> | tidysum ira show\n\n${USAGE}`);
}

/** Works the findings and the actions out again under a changed policy. */
async function refreshAfterPolicy(db: DbHandle["db"], userId: string) {
  const agentDb = connectAgent(loadDbConfig().DATABASE_URL, userId);
  try {
    const catalogs = await loadCatalogs(productTools(agentDb));
    await refreshMisallocations(db, agentDb, userId, catalogs, today());
    await draftActions(db, userId);
  } finally {
    await agentDb.end();
  }
}

async function runPolicy(h: DbHandle, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "if-missing": { type: "boolean", default: false },
      age: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      plus: { type: "string" },
      "late-days": { type: "string" },
    },
  });
  const [sub, file, rest] = positionals;
  const userId = await resolveUserId(h.db);
  const age = values.age === undefined ? undefined : Number(values.age);
  if (age !== undefined && !(Number.isInteger(age) && age >= 18 && age <= 90)) {
    throw new Error("--age must be a whole number from 18 to 90");
  }
  if (sub === "styles") {
    const current = await readOwnerPolicy(h.db, userId);
    const { country } = await readRegion(h.db, userId);
    const r = listStyles(current?.policy ?? null, { ...(age ? { age } : {}), country });
    console.log(r.current ? `Now: ${styleLine(r.current)}` : "Now: your own rules (no style)");
    for (const s of r.styles) {
      console.log(`\n${s.id}  ${s.name} (${s.advocates})\n  ${s.summary}`);
      if (!s.changes) console.log("  needs --age to show what it would change");
      else if (s.changes.length === 0) console.log("  nothing would change");
      else for (const c of s.changes) console.log(`  ${c.rule}: ${c.from} -> ${c.to}`);
    }
    console.log(`\n${r.note}`);
    return;
  }
  if (sub === "style" && file) {
    const id = findStyle(file).id;
    const r = await setStyle(h.db, userId, id, { age, dryRun: values["dry-run"] });
    const style = findStyle(id);
    console.log(
      `${r.applied ? "Now using" : "Would use"} ${style.name} (${style.advocates}). ${r.applied ? `active policy ${r.versionId.slice(0, 12)}` : "Nothing was changed."}`,
    );
    if (r.changes.length === 0) console.log("Your rules already match it.");
    for (const c of r.changes) console.log(`  ${c.rule}: ${c.from} -> ${c.to}`);
    if (style.left_to_you.length) {
      console.log("Left to you:");
      for (const t of style.left_to_you) console.log(`  - ${t}`);
    }
    return;
  }
  if (
    sub === "buffer" &&
    (file === "bills" || ((file === "months" || file === "amount") && rest))
  ) {
    const buffer =
      file === "bills"
        ? {
            bills_until_payday: true as const,
            plus: values.plus ?? "1000.00",
            ...(values["late-days"] ? { late_days: Number(values["late-days"]) } : {}),
          }
        : file === "months"
          ? { months_of_spending: Number(rest) }
          : { amount: rest as string };
    const r = await setBuffer(h.db, userId, buffer);
    console.log(
      r.changed ? `Cash buffer set; active policy ${r.versionId.slice(0, 12)}.` : "Already so.",
    );
    for (const c of r.changes) console.log(`  ${c.rule}: ${c.from} -> ${c.to}`);
    if (r.changed) await refreshAfterPolicy(h.db, userId);
    return;
  }
  if (sub === "spare-to" && file) {
    const r = await setSpareCashTo(h.db, userId, file === "default" ? null : file);
    console.log(
      r.changed
        ? `Spare cash goes to ${file === "default" ? "your biggest taxable brokerage" : file}; active policy ${r.versionId.slice(0, 12)}.`
        : "Already so.",
    );
    if (r.changed) await refreshAfterPolicy(h.db, userId);
    return;
  }
  if (sub === "prefer" && file === "no-crypto" && (rest === "on" || rest === "off")) {
    const r = await setPreferences(h.db, userId, { no_crypto: rest === "on" });
    console.log(
      `${rest === "on" ? "Crypto is left out" : "Crypto can be suggested"}${r.changed ? `; active policy ${r.versionId.slice(0, 12)}` : " (already so)"}.`,
    );
    if (r.changed) await refreshAfterPolicy(h.db, userId);
    return;
  }
  if (sub === "prefer" && file === "own-picks" && (rest === "on" || rest === "off")) {
    const r = await setPreferences(h.db, userId, { own_picks: rest === "on" });
    console.log(
      `${rest === "on" ? "You pick your own investments; there is no target mix" : "Your target mix applies"}${r.changed ? `; active policy ${r.versionId.slice(0, 12)}` : " (already so)"}.`,
    );
    if (r.changed) await refreshAfterPolicy(h.db, userId);
    return;
  }
  if (sub === "set" && file) {
    if (values["if-missing"]) {
      const [existing] = await h.db
        .select({ id: policyVersion.id })
        .from(policyVersion)
        .where(eq(policyVersion.userId, userId))
        .limit(1);
      if (existing) {
        console.log("policy already set; leaving it");
        return;
      }
    }
    const loaded = await loadPolicyFile(file);
    await activatePolicy(h.db, userId, loaded);
    console.log(`active policy ${loaded.versionId.slice(0, 12)}`);
    return;
  }
  if (sub === "show") {
    const [row] = await h.db
      .select()
      .from(policyVersion)
      .where(eq(policyVersion.userId, userId))
      .orderBy(desc(policyVersion.activatedAt))
      .limit(1);
    if (!row) throw new Error("no policy set; run `tidysum policy set <file>`");
    console.log(`policy ${row.id.slice(0, 12)}, activated ${row.activatedAt.toISOString()}`);
    const status = styleStatus(parsePolicy(row.content).policy);
    console.log(status ? `style: ${styleLine(status)}` : "style: your own rules");
    console.log(JSON.stringify(row.content, null, 2));
    return;
  }
  throw new Error(
    `usage: tidysum policy set <file> [--if-missing] | policy show | policy styles [--age <n>] | policy style <id> [--age <n>] [--dry-run] | policy prefer no-crypto|own-picks on|off | policy buffer bills [--plus <amount>] | months <n> | amount <amount> | policy spare-to <account_id>|default\n\n${USAGE}`,
  );
}

function styleLine(s: StyleStatus): string {
  const tweaks = s.tweaks.map((t) => `${t.rule.toLowerCase()} ${t.to}`).join("; ");
  return `${s.name} (${s.advocates})${tweaks ? `, tweaked: ${tweaks}` : ""}`;
}

async function status(h: DbHandle) {
  const userId = await resolveUserId(h.db);
  const items = await h.db
    .select()
    .from(item)
    .where(eq(item.userId, userId))
    .orderBy(item.createdAt);
  for (const it of items) {
    const [lastRun] = await h.db
      .select()
      .from(syncRun)
      .where(eq(syncRun.itemId, it.id))
      .orderBy(desc(syncRun.startedAt))
      .limit(1);
    console.log(
      `${it.institutionName ?? it.id} [${it.status}${it.statusDetail ? `: ${it.statusDetail}` : ""}]` +
        ` last sync ${it.lastSyncedAt?.toISOString() ?? "never"}` +
        (lastRun ? ` (last run ${lastRun.status})` : ""),
    );
    const accounts = await h.db.select().from(account).where(eq(account.itemId, it.id));
    for (const a of accounts) {
      const [bal] = await h.db
        .select()
        .from(balanceSnapshot)
        .where(eq(balanceSnapshot.accountId, a.id))
        .orderBy(desc(balanceSnapshot.asOf))
        .limit(1);
      const mask = a.mask ? ` ••${a.mask}` : "";
      console.log(
        `  ${a.name}${mask} (${a.type}/${a.subtype ?? "-"}): ${bal?.current ?? "?"} ${a.currency ?? ""}`,
      );
    }
  }
}

/** The page's own address, from HOST and PORT. */
function pageUrl(): string {
  const { HOST, PORT } = loadServerConfig();
  const host = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  return `http://${host.includes(":") ? `[${host}]` : host}:${PORT}`;
}

/** `tidysum phone`: Tidysum on the owner's phone over their own Tailscale network (decision 0018). */
async function runPhone(argv: string[]): Promise<void> {
  const ctx = phoneContext(tidysumHome(), pageUrl());
  const sub = argv[0] && !argv[0].startsWith("-") ? argv[0] : "on";
  const print = (lines: string[]) => {
    for (const line of lines) console.log(line);
  };
  if (sub === "status") {
    print(describePhone(await readPhoneStatus(ctx.dir)));
    console.log(`  log: ${phoneLog(ctx)}`);
    return;
  }
  if (sub === "off") {
    const { signedOut } = await turnPhoneOff(ctx);
    print([
      "Phone access is off; this computer's Tailscale keys are deleted.",
      ...(signedOut
        ? []
        : [
            'If Tidysum was signed in, remove the device "tidysum" at https://login.tailscale.com/admin/machines.',
          ]),
    ]);
    return;
  }
  if (sub !== "on") throw new Error(`unknown phone command: ${sub} (on, off, status)`);
  console.log("Turning on phone access...");
  await turnPhoneOn(ctx);
  await waitForPhone(ctx, argv.includes("--no-wait"));
}

/** Follows the helper through sign-in, printing each step once, until the phone can connect. */
async function waitForPhone(ctx: PhoneContext, noWait: boolean) {
  const deadline = Date.now() + 15 * 60_000;
  let shown = "";
  let opened = "";
  for (;;) {
    const s = await readPhoneStatus(ctx.dir);
    const key = `${s.state} ${s.signInUrl ?? ""} ${s.enableUrl ?? ""}`;
    if (key !== shown) {
      shown = key;
      for (const line of describePhone(s)) console.log(line);
    }
    if (s.state === "running" && s.url) {
      console.log("");
      console.log(qrTerminal(s.url));
      console.log("");
      console.log("On your phone:");
      console.log(`  1. Install the Tailscale app and sign in as ${s.owner ?? "you did here"}.`);
      console.log("  2. Scan this code with the camera, then Share > Add to Home Screen.");
      console.log("`tidysum phone off` turns it off again.");
      return;
    }
    if (s.state === "error" || s.state === "stopped") {
      throw new Error(`${describePhone(s).join(" ")} Log: ${phoneLog(ctx)}`);
    }
    const link =
      s.state === "needs_login" ? s.signInUrl : s.state === "needs_https" ? s.enableUrl : undefined;
    if (link && noWait) return;
    if (link && link !== opened && process.stdout.isTTY) {
      opened = link;
      await openBrowser(link, process.platform);
    }
    if (Date.now() > deadline) {
      console.log("Still waiting. Run `tidysum phone` again once you've signed in.");
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** `tidysum status`'s line on automatic updates (decision 0037). */
async function updatesLine(home: string): Promise<string> {
  const last = await readLastUpdate(home);
  const when = last?.at ? ` on ${last.at.slice(0, 10)}` : "";
  const lastText = !last
    ? ""
    : last.result === "ok"
      ? `; last updated to ${last.commit?.slice(0, 12)}${when}`
      : last.result === "went_back"
        ? `; ${last.commit?.slice(0, 12)} didn't work${when}, so it stayed on the version before`
        : `; the last try${when} didn't finish: ${last.detail ?? last.result}`;
  const commit = await installedCommit(home);
  if (commit && !/^[0-9a-f]{40}$/.test(commit)) {
    return `  updates:   by hand (installed from a local copy: tidysum upgrade)${lastText}`;
  }
  return isAutoUpdateOff(liveEnv())
    ? `  updates:   off (tidysum auto-update on turns them back on)${lastText}`
    : `  updates:   automatic${lastText}`;
}

/** `tidysum auto-update [on|off]`: whether an installed Tidysum updates itself (decision 0037). */
async function runAutoUpdate(home: string, arg: string | undefined): Promise<string[]> {
  const file = envFile();
  if (arg === "on" || arg === "off") {
    const text = await readFile(file, "utf8").catch(() => "");
    await writeFile(
      file,
      withEnvValues(
        text,
        { TIDYSUM_AUTO_UPDATE: arg === "off" ? "off" : "" },
        "Automatic updates (tidysum auto-update on | off).",
      ),
    );
    return [
      arg === "off"
        ? "Tidysum no longer updates itself. `tidysum upgrade` updates it by hand, and `tidysum auto-update on` turns automatic updates back on."
        : "Tidysum updates itself to each new release again.",
    ];
  }
  if (arg) throw new Error("usage: tidysum auto-update [on | off]");
  return [(await updatesLine(home)).trim()];
}

/** An installed Tidysum's own commands (decision 0012); none needs the database to be up. */
async function runService(command: string, argv: string[]): Promise<boolean> {
  const print = (lines: string[]) => {
    for (const line of lines) console.log(line);
  };
  switch (command) {
    case "start":
      print(
        await startService(serviceContext(), { url: pageUrl(), open: argv.includes("--open") }),
      );
      return true;
    case "stop":
      print(
        await stopService(serviceContext(), undefined, {
          keepService: argv.includes("--for-update"),
        }),
      );
      return true;
    case "restart":
      await stopService(serviceContext());
      print(await startService(serviceContext(), { url: pageUrl() }));
      return true;
    case "status": {
      // Installed: how the service is doing first, then (if its database runs) Items and balances.
      if (!process.env.TIDYSUM_LAUNCHER) return false;
      const s = await serviceStatus(serviceContext(), pageUrl());
      print(s.lines);
      print([await updatesLine(serviceContext().home)]);
      if (s.database) console.log("");
      return !s.database;
    }
    case "logs":
      await followLogs(serviceContext(), argv.includes("-f") || argv.includes("--follow"));
      return true;
    case "auto-update":
      print(await runAutoUpdate(serviceContext().home, argv[0]));
      return true;
    case "uninstall":
      // The launcher removes the files once the service is gone.
      await stopService(serviceContext());
      return true;
  }
  return false;
}

async function main(argv: string[]) {
  const [command, arg] = argv;
  if (!command || command === "help" || command === "--help") {
    console.log(USAGE);
    return;
  }
  if (command === "agent" && (arg === "setup" || arg === "list")) {
    const rest = argv.slice(2);
    if (rest.includes("--help") || rest.includes("-h")) {
      console.log(USAGE);
      return;
    }
    // A typo'd option must not set up every agent found.
    const unknown = rest.find(
      (a) =>
        a.startsWith("-") &&
        ![
          "--dry-run",
          "--no-daily",
          "--daily",
          "--no-browser",
          "--broker",
          "--no-brokers",
        ].includes(a),
    );
    if (unknown) throw new Error(`Unknown option ${unknown}. tidysum help lists the options.`);
    const dailyAt = rest.indexOf("--daily");
    const daily = dailyAt >= 0 ? rest[dailyAt + 1] : undefined;
    if (dailyAt >= 0 && (!daily || daily.startsWith("-"))) {
      throw new Error("--daily needs an agent, e.g. --daily codex (tidysum agent list shows them)");
    }
    // Each --broker takes the word after it.
    const values = new Set<number>(dailyAt >= 0 ? [dailyAt + 1] : []);
    const brokers: string[] = [];
    rest.forEach((a, i) => {
      if (a !== "--broker") return;
      const w = rest[i + 1];
      if (!w || w.startsWith("-")) {
        throw new Error("--broker needs a broker, e.g. --broker robinhood (or all)");
      }
      brokers.push(w);
      values.add(i + 1);
    });
    const agents = rest.filter((a, i) => !a.startsWith("-") && !values.has(i));
    const lines =
      arg === "list"
        ? await listAgents()
        : await setupAgent({
            agents,
            dryRun: rest.includes("--dry-run"),
            daily: rest.includes("--no-daily") ? false : (daily ?? true),
            browser: !rest.includes("--no-browser"),
            brokers,
            addBrokers: !rest.includes("--no-brokers"),
          });
    for (const line of lines) console.log(line);
    return;
  }
  if (command === "agent" && arg === "add") {
    const rest = argv.slice(2);
    const unknown = rest.find((a) => a.startsWith("-") && a !== "--dry-run");
    if (unknown) throw new Error(`Unknown option ${unknown}. tidysum help lists the options.`);
    const lines = await addBrokersNow(
      rest.filter((a) => !a.startsWith("-")),
      { dryRun: rest.includes("--dry-run") },
    );
    for (const line of lines) console.log(line);
    return;
  }
  if (command === "agent" && arg === "wake") {
    return runAgentWake(argv.slice(2), {
      askToken: () => askHidden("Token your agent's address needs (Enter for none): "),
    });
  }
  if (command === "phone") return runPhone(argv.slice(1));
  if (await runService(command, argv.slice(1))) return;
  // No DATABASE_URL: Tidysum's own Postgres in TIDYSUM_HOME (~/.tidysum), started if it isn't
  // running. The demo has a database of its own.
  if (!process.env.DATABASE_URL && command !== "demo") {
    process.env.DATABASE_URL = await ensureLocalPostgres(join(tidysumHome(), "postgres"));
  }
  // These connect as the agent roles, not as the owner.
  if (command === "demo") return runDemo(argv.slice(1));
  if (command === "mcp") return runMcp();
  if (command === "check") return runCheck();
  if (command === "facts" && arg !== "refresh") return runFacts();
  if (command === "fund-fees") return runFundFees();
  if (command === "proposals") return runProposals();
  if (command === "allocation") return runAllocation();
  if (command === "research" && arg !== "import") return runResearch();
  if (command === "products") return runProducts();
  if (command === "cash-history") return runCashHistory();
  if (command === "cards") return runCards(argv.slice(1));
  if (command === "card-for") return runCardFor(argv.slice(1));
  if (command === "bonuses") return runBonuses();
  if (command === "ideas") return runIdeas();
  // A server for several people fails a request it has no connection for, and goes on.
  const h = connect(
    loadDbConfig().DATABASE_URL,
    command === "host" ? { connectionTimeoutMillis: 20_000 } : {},
  );
  try {
    switch (command) {
      case "facts": {
        const results = await refreshFacts(h.db, today(), { force: argv.includes("--force") });
        for (const r of results) {
          const detail =
            r.status === "imported"
              ? `${r.rows} rows${r.files.length ? ` from ${r.files.join(", ")}` : ""}`
              : r.status === "failed"
                ? r.error
                : r.status === "skipped"
                  ? "fetched recently (--force to fetch now)"
                  : "nothing new";
          console.log(`${r.source}: ${r.status}${detail ? `, ${detail}` : ""}`);
        }
        if (results.some((r) => r.status === "failed")) process.exitCode = 1;
        break;
      }
      case "migrate":
        await runMigrations(h.db);
        console.log("migrations applied");
        break;
      case "link-sandbox": {
        const { plaid, cipher } = plaidDeps();
        const publicToken = await plaid.createSandboxPublicToken(
          arg ?? "ins_109508",
          DAYS_REQUESTED,
        );
        const id = await linkItem(h.db, plaid, cipher, await resolveUserId(h.db), publicToken);
        console.log(`linked sandbox item ${id}`);
        break;
      }
      case "simplefin": {
        const { plaid, cipher, simplefin } = plaidDeps();
        let token = arg;
        if (arg === "-") {
          const chunks: Buffer[] = [];
          for await (const c of process.stdin) chunks.push(c as Buffer);
          token = Buffer.concat(chunks).toString().trim();
        }
        const banks = await linkSimpleFin(
          h.db,
          cipher,
          simplefin,
          await resolveUserId(h.db),
          token || undefined,
        );
        if (banks.length === 0) console.log("No new banks at SimpleFIN Bridge.");
        for (const b of banks) {
          const r = await syncItem(h.db, plaid, cipher, b.itemId);
          const detail =
            r.status === "succeeded" ? `+${r.added} transactions` : `sync failed: ${r.error}`;
          console.log(`${b.added ? "linked" : "renewed"} ${b.name}: ${detail}`);
        }
        break;
      }
      case "sync":
        await syncAll(h);
        break;
      case "serve":
        await runServer(h);
        break;
      case "host":
        await runHost(h);
        break;
      case "invite":
        await runInvite(h, argv.slice(1).join(" ").trim());
        break;
      case "import-csv":
        await runImportCsv(h, argv.slice(1));
        break;
      case "misallocations":
        await runMisallocations(h);
        break;
      case "misallocation": {
        const id = argv[2];
        if ((arg !== "dismiss" && arg !== "undismiss") || !id)
          throw new Error(`usage: tidysum misallocation dismiss|undismiss <id>\n\n${USAGE}`);
        const ok = await setMisallocationState(
          h.db,
          await resolveUserId(h.db),
          id,
          arg === "dismiss" ? "dismissed" : "open",
          "cli",
        );
        console.log(
          ok ? `${arg}ed` : `no ${arg === "dismiss" ? "open" : "dismissed"} finding ${id}`,
        );
        break;
      }
      case "credit": {
        const userId = await resolveUserId(h.db);
        if (arg === "record") {
          const file = argv[2];
          if (!file) throw new Error(`credit record needs a JSON file or -\n\n${USAGE}`);
          let text: string;
          if (file === "-") {
            const chunks: Buffer[] = [];
            for await (const c of process.stdin) chunks.push(c as Buffer);
            text = Buffer.concat(chunks).toString();
          } else {
            text = await readFile(file, "utf8");
          }
          const report = z.object(reportShape).strict().parse(JSON.parse(text));
          const r = await recordCreditReport(ownerCredit(h.db, userId), report, today());
          console.log(JSON.stringify(r, null, 2));
          break;
        }
        if (arg) throw new Error(`unknown credit command ${arg}\n\n${USAGE}`);
        const catalog = await loadCardCatalogFile(cardsPath()).catch(() => undefined);
        console.log(
          JSON.stringify(await readCreditPicture(h.db.$client, today(), catalog, userId), null, 2),
        );
        break;
      }
      case "card-add":
      case "card-remove": {
        const [, id] = argv;
        if (!id) throw new Error(`${command} needs a card id\n\n${USAGE}`);
        const owner = ownerCards(h.db, await resolveUserId(h.db));
        const r =
          command === "card-add"
            ? await addCard(owner, await loadCardCatalogFile(cardsPath()), id)
            : await removeCard(owner, await loadCardCatalogFile(cardsPath()), id);
        console.log(JSON.stringify(r, null, 2));
        break;
      }
      case "bonus": {
        const owner = ownerBonuses(h.db, await resolveUserId(h.db));
        if (argv[1] === "state") {
          if (!argv[2]) throw new Error(`bonus state needs a two-letter state\n\n${USAGE}`);
          console.log(JSON.stringify(await setHomeState(owner, argv[2]), null, 2));
          break;
        }
        if (argv[1] !== "record") throw new Error(`unknown bonus command\n\n${USAGE}`);
        const { values, positionals } = parseArgs({
          args: argv.slice(2),
          allowPositionals: true,
          options: {
            started: { type: "string" },
            account: { type: "string" },
            deadline: { type: "string" },
            "keep-until": { type: "string" },
            "paid-on": { type: "string" },
            paid: { type: "string" },
            note: { type: "string" },
          },
        });
        const [offerId, state] = positionals;
        if (!offerId || !state)
          throw new Error(`bonus record needs an offer id and a state\n\n${USAGE}`);
        const r = await recordBonus(owner, await loadBonusCatalogFile(bonusesPath()), {
          offer_id: offerId,
          state: state as BonusState,
          account_id: values.account,
          started_on: values.started,
          deadline_on: values.deadline,
          keep_until: values["keep-until"],
          paid_on: values["paid-on"],
          paid_amount: values.paid,
          note: values.note,
        });
        console.log(JSON.stringify(r, null, 2));
        break;
      }
      case "card-set": {
        const [, accountId, cardId] = argv;
        if (!accountId || !cardId)
          throw new Error(`card-set needs an account id and card id\n\n${USAGE}`);
        const catalog = await loadCardCatalogFile(cardsPath());
        await setCardAssignment(
          h.db,
          catalog,
          await resolveUserId(h.db),
          accountId,
          cardId === "none" ? null : cardId,
        );
        console.log(cardId === "none" ? "cleared" : `${accountId} is now ${cardId}`);
        break;
      }
      case "status":
        await status(h);
        break;
      case "item": {
        const id = argv[2];
        if (arg !== "remove" || !id)
          throw new Error(`usage: tidysum item remove <item_id>\n\n${USAGE}`);
        const { plaid, cipher } = plaidDeps();
        const r = await removeItem(h.db, plaid, cipher, await resolveUserId(h.db), id, "cli");
        console.log(
          `removed ${r.institution_name ?? id}: ${r.accounts} account(s), ` +
            `${r.proposals_deleted} proposal(s) that named them, ${r.findings_withdrawn} finding(s) withdrawn`,
        );
        break;
      }
      case "policy":
        await runPolicy(h, argv.slice(1));
        break;
      case "instructions":
      case "plan":
        await runInstructions(h, argv.slice(1));
        break;
      case "account":
        await runAccountJob(h, argv.slice(1));
        break;
      case "agent":
        await runAgentDid(h, argv.slice(1));
        break;
      case "workplace":
        await runWorkplace(h, argv.slice(1));
        break;
      case "actions":
        await runActions(h);
        break;
      case "action": {
        const file = argv[2];
        if (arg === "start-now" && file) {
          const ok = await decideAction(
            h.db,
            await resolveUserId(h.db),
            file,
            "start_now",
            "owner",
            today(),
          );
          if (!ok) throw new Error(`no scheduled action ${file} that starts after today`);
          console.log(
            `${file} starts today. Once approved, Tidysum starts your agent on it at its next check.`,
          );
          break;
        }
        if (arg !== "schedule" || !file)
          throw new Error(
            `usage: tidysum action schedule <file> | tidysum action start-now <id>\n\n${USAGE}`,
          );
        const r = await scheduleAction(
          h.db,
          await resolveUserId(h.db),
          parseSchedule(JSON.parse(await readFile(file, "utf8"))),
          "owner",
          today(),
        );
        console.log(
          `scheduled ${r.id}: ${r.not_before ? `from ${r.not_before}` : ""}${r.not_before && r.due_by ? ", " : ""}${r.due_by ? `due by ${r.due_by}` : ""}. ${r.next}`,
        );
        break;
      }
      case "due":
        await runDue(h);
        break;
      case "upcoming":
        await runUpcoming(h, argv.slice(1));
        break;
      case "screens":
        await runScreens(h, argv.includes("--json"));
        break;
      case "preview":
        process.exitCode = await runPreview(h, argv.includes("--json"));
        break;
      case "problems":
        await runProblems(h, argv.slice(1));
        break;
      case "work":
        await runWork(h);
        break;
      case "ira":
        await runIra(h, argv.slice(1));
        break;
      case "research": {
        const dir = minerDir();
        if (!dir) throw new Error("set TIDYSUM_MINER_DIR to investment-miner's directory");
        if (argv[1] === "scan") {
          const product = argv[2] === "assets" ? "assets" : "institutional";
          const scanner = new ResearchScanner(
            httpMinerApi(minerUrl(), () => readMinerPassword(dir)),
            async () => {
              const r = await importResearch(h.db, cliMinerSource(dir));
              console.log(r.imported.length ? `imported ${r.imported.join(", ")}` : "nothing new");
              if (!r.ok) console.error(r.error);
            },
            5_000,
          );
          const started = await scanner.start(product);
          if (started.state === "unavailable") throw new Error(started.reason);
          console.log(`investment-miner is scanning the ${product} watchlists; waiting…`);
          await scanner.settled();
          const after = await scanner.status();
          if (after.state === "idle" && after.last?.status === "failed") {
            console.error(`the scan failed: ${after.last.error ?? "no reason given"}`);
            process.exitCode = 1;
          }
          break;
        }
        const r = await importResearch(h.db, cliMinerSource(dir));
        for (const a of r.attempts) {
          const used = a.current ? `using ${a.current}` : "no current run";
          console.log(
            `${a.watchlist}: newest ${a.newest.run_id} (${a.newest.status}), ${used}${a.error ? `: ${a.error}` : ""}`,
          );
        }
        console.log(r.imported.length ? `imported ${r.imported.join(", ")}` : "nothing new");
        if (!r.ok) {
          console.error(r.error);
          process.exitCode = 1;
        }
        break;
      }
      case "manual": {
        const { values, positionals } = parseArgs({
          args: argv.slice(1),
          allowPositionals: true,
          options: {
            class: { type: "string" },
            value: { type: "string" },
            "as-of": { type: "string" },
          },
        });
        const [sub, name] = positionals;
        const userId = await resolveUserId(h.db);
        if (sub === "set" && name && values.class && values.value) {
          await setManualHolding(h.db, await loadSecurityCatalogFile(securitiesPath()), userId, {
            name,
            assetClass: values.class,
            value: values.value,
            asOf: values["as-of"] ?? today(),
          });
          console.log(`saved ${name}`);
        } else if (sub === "remove" && name) {
          console.log((await removeManualHolding(h.db, userId, name)) ? "removed" : "not found");
        } else if (sub === "list") {
          for (const m of await listManualHoldings(h.db, userId)) {
            console.log(`${m.name}  ${m.assetClass}  as of ${m.asOf}`);
          }
        } else {
          throw new Error(
            `usage: tidysum manual set <name> --class <class> --value <n> [--as-of <date>] | manual remove <name> | manual list\n\n${USAGE}`,
          );
        }
        break;
      }
      case "users":
        for (const u of await h.db.select().from(appUser).orderBy(appUser.createdAt)) {
          console.log(
            `${u.id}  ${u.displayName}  ${u.country}${u.investingEnabled ? "  (investing)" : ""}`,
          );
        }
        break;
      case "user": {
        const { values, positionals } = parseArgs({
          args: argv.slice(1),
          allowPositionals: true,
          options: {
            investing: { type: "boolean", default: false },
            yes: { type: "boolean", default: false },
            country: { type: "string", default: "US" },
          },
        });
        const [sub, name] = positionals;
        if (sub === "country") {
          const userId = await resolveUserId(h.db);
          const region = name
            ? await setCountry(h.db, userId, name)
            : await readRegion(h.db, userId);
          console.log(
            `${COUNTRIES[region.country].name} (${region.country}), amounts in ${region.currency}`,
          );
          break;
        }
        if (sub === "delete" && name) {
          if (!values.yes) throw new Error("this deletes all of the user's data; pass --yes");
          const { plaid, cipher } = plaidDeps();
          const r = await deleteUser(h.db, plaid, cipher, name, "cli");
          console.log(`deleted user ${name} and ${r.items} Item(s); the audit log is kept`);
          break;
        }
        if (sub !== "add" || !name) {
          throw new Error(
            `usage: tidysum user add <name> [--investing] [--country <code>] | user country [<code>] | user delete <user_id> --yes\n\n${USAGE}`,
          );
        }
        console.log(await createUser(h.db, name, values.investing, values.country));
        break;
      }
      default:
        console.error(`unknown command: ${command}\n\n${USAGE}`);
        process.exitCode = 2;
    }
  } finally {
    await h.close();
  }
}

// `tidysum status | grep -q ...` closes the pipe at the first match: that's a reader done, not an
// error. The command still finishes and keeps its own exit code.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") throw err;
});

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});

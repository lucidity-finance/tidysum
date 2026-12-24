import { open, readFile, realpath, rename, rm } from "node:fs/promises";
import { withEnvValues } from "../agentWake.js";
import type { PlaidConfig } from "../config.js";
import { PlaidApiError, type PlaidGateway } from "./gateway.js";
import { PlaidApiGateway } from "./plaidApiGateway.js";
import { unconfiguredPlaid } from "./unconfigured.js";

export type PlaidKeyPair = Omit<PlaidConfig, "TIDYSUM_TOKEN_KEY">;

/** Why the keys weren't saved, in words for the person who pasted them. Never holds a key. */
export class PlaidKeysRefused extends Error {
  override name = "PlaidKeysRefused";
}

type CheckedGateway = PlaidGateway & Pick<PlaidApiGateway, "checkKeys">;

/** Plaid's keys are plain letters and digits. Anything else could also break the .env line. */
const KEY = /^[A-Za-z0-9_-]{8,128}$/;

const COPY_AGAIN = "Copy the client ID and the Production secret again from Plaid's Keys page.";

/**
 * Plaid's keys, which a running `serve` can be given on the Accounts page (decision 0044):
 * `gateway` fails with "not set up" until there are keys and reaches Plaid from then on, so nothing
 * restarts. Keys are only ever added here: once some are in use the page can't replace them, since
 * linked banks belong to the Plaid account they came from.
 */
export class PlaidKeys {
  private current: PlaidGateway;
  private set: boolean;
  /** Passes each call on to whichever gateway is current. */
  readonly gateway: PlaidGateway;

  constructor(
    config: PlaidKeyPair | undefined,
    /** The .env file the next start reads. */
    private readonly file: string,
    private readonly connect: (keys: PlaidKeyPair) => CheckedGateway = (keys) =>
      new PlaidApiGateway(keys),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.set = config !== undefined;
    this.current = config ? connect(config) : unconfiguredPlaid();
    this.gateway = new Proxy({} as PlaidGateway, {
      get: (_target, name) => {
        const value: unknown = Reflect.get(this.current, name);
        return typeof value === "function" ? value.bind(this.current) : value;
      },
    });
  }

  get configured(): boolean {
    return this.set;
  }

  /** Checks the keys with Plaid, writes them to .env and starts using them. */
  async save(clientId: string, secret: string): Promise<void> {
    if (!KEY.test(clientId) || !KEY.test(secret)) {
      throw new PlaidKeysRefused(`Those don't look like Plaid's keys. ${COPY_AGAIN}`);
    }
    const keys = { PLAID_CLIENT_ID: clientId, PLAID_SECRET: secret, PLAID_ENV: "production" };
    const gateway = await this.checked(keys as PlaidKeyPair);
    // Two saves at once: the first to pass the check wins.
    if (this.set) throw new PlaidKeysRefused("Plaid is already set up.");
    this.set = true;
    try {
      await writeKeys(this.file, keys);
    } catch (err) {
      this.set = false;
      const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
      throw new PlaidKeysRefused(`Couldn't write the keys to ${this.file} (${code}).`);
    }
    // What this process starts inherits its environment, which wins over the file.
    Object.assign(this.env, keys);
    this.current = gateway;
  }

  private async checked(keys: PlaidKeyPair): Promise<CheckedGateway> {
    const gateway = this.connect(keys);
    try {
      await gateway.checkKeys();
      return gateway;
    } catch (err) {
      if (!(err instanceof PlaidApiError)) {
        throw new PlaidKeysRefused("Couldn't reach Plaid. Check your connection and try again.");
      }
      if (err.errorType === "API_ERROR" || err.errorType === "RATE_LIMIT_EXCEEDED") {
        throw new PlaidKeysRefused("Plaid can't check keys right now. Try again in a few minutes.");
      }
      if (err.errorCode === "UNAUTHORIZED_ENVIRONMENT") {
        throw new PlaidKeysRefused(
          "Plaid hasn't approved your account for real banks yet. Finish the profile it asks for, then try again.",
        );
      }
      // INVALID_FIELD: the client ID isn't even in Plaid's format.
      if (err.errorCode !== "INVALID_API_KEYS" && err.errorCode !== "INVALID_FIELD") {
        throw new PlaidKeysRefused(`Plaid refused with ${err.errorCode}. Nothing was saved.`);
      }
      if (await this.isSandbox(keys)) {
        throw new PlaidKeysRefused(
          "That's the Sandbox secret, which only reaches test banks. Copy the Production one from the same page.",
        );
      }
      throw new PlaidKeysRefused(`Plaid doesn't recognize these keys. ${COPY_AGAIN}`);
    }
  }

  /** The usual mistake: the Keys page lists the Sandbox secret next to the Production one. */
  private isSandbox(keys: PlaidKeyPair): Promise<boolean> {
    return this.connect({ ...keys, PLAID_ENV: "sandbox" })
      .checkKeys()
      .then(
        () => true,
        () => false,
      );
  }
}

/**
 * Writes the keys into the .env file, readable by its owner only. The file also holds the key that
 * decrypts every stored token, so it is replaced whole: a crash midway leaves the old one.
 */
async function writeKeys(file: string, keys: Record<string, string>): Promise<void> {
  let target = file;
  let text = "";
  try {
    target = await realpath(file);
    text = await readFile(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(withEnvValues(text, keys, "Plaid, from the Accounts page."));
      // On disk before it takes the old file's place, or a power cut could leave it empty.
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

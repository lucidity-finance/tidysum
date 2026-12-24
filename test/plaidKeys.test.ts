import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlaidApiError, type PlaidGateway } from "../src/plaid/gateway.js";
import { type PlaidKeyPair, PlaidKeys, PlaidKeysRefused } from "../src/plaid/keys.js";
import { PlaidApiGateway } from "../src/plaid/plaidApiGateway.js";

const CLIENT = "made0up0client0id0000001";
const SECRET = "made0up0production0secret00001";

let dir: string;
let file: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tidysum-keys-"));
  file = join(dir, ".env");
  env = {};
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Plaid, accepting only what `accepts` says; `getLinkSessionPublicTokens` names the keys used. */
function plaidKeys(accepts: (k: PlaidKeyPair) => unknown, config?: PlaidKeyPair, at = file) {
  const asked: PlaidKeyPair[] = [];
  const connect = (keys: PlaidKeyPair) =>
    ({
      checkKeys: async () => {
        asked.push(keys);
        const failure = accepts(keys);
        if (failure) throw failure;
      },
      getLinkSessionPublicTokens: async () => [keys.PLAID_SECRET],
    }) as unknown as PlaidGateway & { checkKeys(): Promise<void> };
  return { keys: new PlaidKeys(config, at, connect, env), asked };
}
const wrong = () => new PlaidApiError("INVALID_INPUT", "INVALID_API_KEYS", "invalid client_id");
const refusal = async (p: Promise<void>) => {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PlaidKeysRefused);
  return (err as Error).message;
};

describe("PlaidKeys", () => {
  it("starts using keys as soon as they're saved, through the wrappers built around it", async () => {
    await writeFile(
      file,
      "# mine\nPLAID_CLIENT_ID=\nPLAID_SECRET=\nPLAID_ENV=sandbox\nTOKEN=a=b\n",
    );
    await chmod(file, 0o644);
    const { keys } = plaidKeys(() => null);
    const wrapped = Object.create(keys.gateway) as PlaidGateway;
    expect(keys.configured).toBe(false);
    await expect(wrapped.getLinkSessionPublicTokens("t")).rejects.toMatchObject({
      errorCode: "PLAID_NOT_CONFIGURED",
    });

    await keys.save(CLIENT, SECRET);

    expect(keys.configured).toBe(true);
    expect(await wrapped.getLinkSessionPublicTokens("t")).toEqual([SECRET]);
    const text = await readFile(file, "utf8");
    expect(text).toMatch(/^# mine\n/);
    const saved = { PLAID_CLIENT_ID: CLIENT, PLAID_SECRET: SECRET, PLAID_ENV: "production" };
    expect(parseEnv(text)).toEqual({ ...saved, TOKEN: "a=b" });
    expect(env).toEqual(saved);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("makes the file when there is none, and writes through a link to the real one", async () => {
    await plaidKeys(() => null).keys.save(CLIENT, SECRET);
    expect(parseEnv(await readFile(file, "utf8"))).toMatchObject({ PLAID_SECRET: SECRET });

    const link = join(dir, "link.env");
    await writeFile(file, "A=1\n");
    await symlink(file, link);
    await plaidKeys(() => null, undefined, link).keys.save(CLIENT, SECRET);
    expect(parseEnv(await readFile(file, "utf8"))).toMatchObject({ A: "1", PLAID_SECRET: SECRET });
  });

  it("saves nothing Plaid doesn't accept, and says what's wrong without repeating the keys", async () => {
    await writeFile(file, "PLAID_SECRET=\n");
    const cases: [(k: PlaidKeyPair) => unknown, RegExp][] = [
      [wrong, /doesn't recognize these keys/],
      [(k) => (k.PLAID_ENV === "sandbox" ? null : wrong()), /Sandbox secret/],
      [() => new PlaidApiError("INVALID_INPUT", "UNAUTHORIZED_ENVIRONMENT", ""), /hasn't approved/],
      [() => new PlaidApiError("API_ERROR", "INTERNAL_SERVER_ERROR", ""), /right now/],
      [() => new PlaidApiError("INVALID_INPUT", "SOMETHING_NEW", ""), /refused with SOMETHING_NEW/],
      [() => new PlaidApiError("INVALID_REQUEST", "INVALID_FIELD", ""), /doesn't recognize/],
      [() => new Error(`no network, ${SECRET}`), /Couldn't reach Plaid/],
    ];
    for (const [accepts, message] of cases) {
      const { keys } = plaidKeys(accepts);
      const said = await refusal(keys.save(CLIENT, SECRET));
      expect(said).toMatch(message);
      expect(said).not.toContain(SECRET);
      expect(keys.configured).toBe(false);
    }
    expect(await readFile(file, "utf8")).toBe("PLAID_SECRET=\n");
    expect(env).toEqual({});
  });

  it("refuses what could break the .env line, without asking Plaid", async () => {
    const { keys, asked } = plaidKeys(() => null);
    for (const bad of ["", "short", `${SECRET}'\nPORT=1`, `${SECRET} x`, "•".repeat(30)]) {
      expect(await refusal(keys.save(CLIENT, bad))).toMatch(/don't look like Plaid's keys/);
      await refusal(keys.save(bad, SECRET));
    }
    expect(asked).toEqual([]);
  });

  it("never replaces keys in use", async () => {
    const config: PlaidKeyPair = {
      PLAID_CLIENT_ID: "old",
      PLAID_SECRET: "old",
      PLAID_ENV: "production",
    };
    const { keys } = plaidKeys(() => null, config);
    expect(await refusal(keys.save(CLIENT, SECRET))).toBe("Plaid is already set up.");
    expect(await keys.gateway.getLinkSessionPublicTokens("t")).toEqual(["old"]);
  });

  it("stays without keys when they can't be written", async () => {
    const { keys } = plaidKeys(() => null, undefined, join(dir, "missing", ".env"));
    expect(await refusal(keys.save(CLIENT, SECRET))).toMatch(/Couldn't write the keys .*ENOENT/);
    expect(keys.configured).toBe(false);
    expect(env).toEqual({});
  });
});

it("a failed Plaid call never carries the secret into a log", async () => {
  const g = new PlaidApiGateway({
    PLAID_CLIENT_ID: CLIENT,
    PLAID_SECRET: SECRET,
    PLAID_ENV: "production",
  });
  const axiosError = Object.assign(new Error("connect ECONNREFUSED"), {
    config: { url: "https://production.plaid.com/item/get", headers: { "PLAID-SECRET": SECRET } },
  });
  Object.assign((g as unknown as { api: object }).api, {
    institutionsGet: () => Promise.reject(axiosError),
  });
  const err = (await g.checkKeys().catch((e: unknown) => e)) as Error;
  expect(err.message).toBe("connect ECONNREFUSED");
  expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(SECRET);
});

import { readFile, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { postWake, type WakeHook } from "./actions/schedule.js";
import { agentCommand, agentWake, agentWakeCommand, envFile, wakeUrlProblem } from "./config.js";

const URL_KEY = "TIDYSUM_AGENT_WAKE_URL";
const TOKEN_KEY = "TIDYSUM_AGENT_WAKE_TOKEN";
const COMMAND_KEY = "TIDYSUM_AGENT_WAKE_COMMAND";
const COMMAND_WINS =
  "TIDYSUM_AGENT_WAKE_COMMAND is set too, and Tidysum uses it instead of the address.";

/**
 * Sets keys in a .env file's text: replaces each key's lines (with a key there twice, the last one
 * counts, so every line goes), or adds it at the end under `comment`. An empty value stays as an
 * empty line rather than going away: `serve` loaded the file when it started, and a key missing
 * from the file would leave that old value in force until a restart (liveEnv reads only what's in
 * the file).
 */
export function withEnvValues(
  text: string,
  values: Record<string, string>,
  comment: string,
): string {
  let out = text;
  const added: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const line = value === "" ? `${key}=` : `${key}='${value}'`;
    const lines = new RegExp(`^${key}=.*$`, "gm");
    if (out.match(lines)) out = out.replace(lines, () => line);
    else added.push(line);
  }
  if (!added.length) return out;
  const sep = out === "" || out.endsWith("\n") ? "" : "\n";
  return `${out}${sep}# ${comment}\n${added.join("\n")}\n`;
}

/** A wake address Tidysum will POST to: https, or http only to this computer. */
export function checkWakeUrl(raw: string): string {
  const problem = wakeUrlProblem(raw);
  if (problem) throw new Error(problem);
  return new URL(raw).toString();
}

/** Where the address points, without a path or query that may carry a secret. */
const shown = (url: string) => new URL(url).origin;

export interface WakeCliDeps {
  file?: string;
  /** The token, asked without echoing it; empty for none. */
  askToken: () => Promise<string>;
  hook?: WakeHook;
  log?: (line: string) => void;
}

/**
 * `tidysum agent wake <address> | off | test` (decision 0032): the address Tidysum wakes an agent
 * on its own schedule at, a few minutes after the owner approves something. The token is asked
 * for, never taken on the command line, where shell history would keep it.
 */
export async function runAgentWake(args: string[], deps: WakeCliDeps): Promise<void> {
  const file = deps.file ?? envFile();
  const log = deps.log ?? ((line: string) => console.log(line));
  const [arg, ...rest] = args;
  if (rest.length) throw new Error("usage: tidysum agent wake <address> | off | test");
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch {
    if (arg && arg !== "test") {
      throw new Error(`no ${file} yet; run Tidysum's setup first, then this again`);
    }
  }
  const current = agentWake({ ...(parseEnv(text) as Record<string, string>) });
  if (!arg) {
    if (agentWakeCommand(parseEnv(text) as Record<string, string>)) {
      log(
        "Tidysum starts your agent with TIDYSUM_AGENT_WAKE_COMMAND a few minutes after you approve something (it comes before any address).",
      );
      return;
    }
    log(
      current
        ? `Tidysum wakes your agent at ${shown(current.url)} a few minutes after you approve something${current.token ? " (with a token)" : ""}.`
        : `Tidysum doesn't wake your agent when you approve something. Set an address with: tidysum agent wake <address>`,
    );
    return;
  }
  if (arg === "off") {
    await writeFile(
      file,
      withEnvValues(
        text,
        { [URL_KEY]: "", [TOKEN_KEY]: "", [COMMAND_KEY]: "" },
        "Tidysum doesn't wake your agent when you approve (tidysum agent wake off).",
      ),
    );
    log(
      `Tidysum no longer wakes your agent when you approve something (${URL_KEY} and ${COMMAND_KEY} in ${file}).`,
    );
    return;
  }
  const hasCommand = !!agentWakeCommand(parseEnv(text) as Record<string, string>);
  if (arg === "test") {
    if (!current) throw new Error("no wake address yet: tidysum agent wake <address>");
    if (hasCommand) log(COMMAND_WINS);
    let status: number;
    try {
      status = await (deps.hook ?? postWake)(current, {
        text: "Tidysum: a test from `tidysum agent wake test`. Nothing is waiting for you; reply that you were woken and stop.",
        reason: "test",
        action_ids: [],
      });
    } catch (err) {
      // Only the kind of failure: fetch's own message can quote the whole address.
      const kind = (err as { cause?: { code?: string } }).cause?.code ?? "no answer";
      throw new Error(`couldn't reach your agent's address (${kind}); check it and try again`);
    }
    const ok = status >= 200 && status < 300;
    log(
      ok
        ? `Your agent's address answered ${status}: it works.`
        : `Your agent's address answered ${status}. Check the address and token (tidysum agent wake <address> sets both again).`,
    );
    if (!ok) process.exitCode = 1;
    return;
  }
  const url = checkWakeUrl(arg);
  const token = (await deps.askToken()).trim();
  // Spaces, quotes or control characters (an arrow key, say) would break the .env line.
  if (/[\s'"\p{Cc}]/u.test(token)) {
    throw new Error("that token has spaces, quotes or other stray characters in it; copy it again");
  }
  await writeFile(
    file,
    withEnvValues(
      text,
      { [URL_KEY]: url, [TOKEN_KEY]: token },
      "Where Tidysum wakes your agent a few minutes after you approve something (tidysum agent wake).",
    ),
  );
  log(
    `Tidysum wakes your agent at ${shown(url)} a few minutes after you approve something${token ? ", with your token" : ""} (${file}). Try it: tidysum agent wake test`,
  );
  if (hasCommand) log(COMMAND_WINS);
  if (agentCommand(parseEnv(text) as Record<string, string>)) {
    log(
      "While TIDYSUM_AGENT_COMMAND is set, Tidysum starts your agent itself and doesn't use this address. Set it to off if your agent runs on its own schedule.",
    );
  }
}

/** Reads a line from the terminal without showing it, or all of stdin when it isn't a terminal. */
export async function askHidden(prompt: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    let all = "";
    for await (const chunk of input) all += chunk;
    return all.split("\n")[0] ?? "";
  }
  process.stderr.write(prompt);
  input.setRawMode(true);
  input.resume();
  input.setEncoding("utf8");
  return await new Promise<string>((resolve, reject) => {
    let typed = "";
    const done = (fn: () => void) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(typed));
        if (ch === "\u0003") return done(() => reject(new Error("cancelled")));
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    input.on("data", onData);
  });
}

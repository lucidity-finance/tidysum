import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readBankFile } from "../src/importTools.js";

const dir = () => mkdtemp(join(tmpdir(), "bank-file-"));

it("reads a bank's CSV where it is, in whatever the bank saved it as", async () => {
  const d = await dir();
  await writeFile(join(d, "a.CSV"), "Date,Amount");
  await writeFile(join(d, "b.csv"), Buffer.from("\ufeffDate,Café", "utf16le"));
  await writeFile(join(d, "c.csv"), Buffer.from("Café", "latin1"));
  expect(await readBankFile(join(d, "a.CSV"))).toBe("Date,Amount");
  expect(await readBankFile(join(d, "b.csv"))).toBe("Date,Café");
  expect(await readBankFile(join(d, "c.csv"))).toBe("Café");
});

it("opens nothing else, and says what to do instead", async () => {
  const d = await dir();
  await writeFile(join(d, "secret.txt"), "key");
  await symlink(join(d, "secret.txt"), join(d, "link.csv"));
  await mkdir(join(d, "folder.csv"));
  await writeFile(join(d, "big.csv"), Buffer.alloc(4 * 1024 * 1024 + 1, "a"));
  const no = (path: string, why: RegExp) => expect(readBankFile(path), path).rejects.toThrow(why);
  await no(join(d, "secret.txt"), /isn't a CSV/);
  await no(join(d, "link.csv"), /isn't a CSV/);
  await no(join(d, "folder.csv"), /isn't a file/);
  await no(join(d, "big.csv"), /over 4 MB/);
  await no(join(d, "gone.csv"), /pass its text as csv/);
  await no("activity.csv", /full path/);
  await no(`~/no-such-folder-${Date.now()}/x.csv`, /no file there/);
});

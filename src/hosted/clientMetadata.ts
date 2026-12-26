import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";

// An agent can name itself by a web address (OAuth Client ID Metadata Documents, what the MCP
// specification prefers): Tidysum reads the document there for its name and where to send people
// back. Anyone can put any address in, so it only ever reaches public hosts, over https, without
// following redirects, and reads little.

const MAX_BYTES = 16 * 1024;
const TIMEOUT_MS = 5000;

const notPublic = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  notPublic.addSubnet(net, bits, "ipv4");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
// Ranges inside 2000::/3 that carry an IPv4 address or are set aside.
const specialV6 = new BlockList();
specialV6.addSubnet("2001::", 23, "ipv6");
specialV6.addSubnet("2001:db8::", 32, "ipv6");
specialV6.addSubnet("2002::", 16, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !notPublic.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !specialV6.check(address, "ipv6");
  return false;
}

/** A client id that is a metadata address: https, a path, and nothing that hides where it goes. */
export function isMetadataUrl(clientId: string): boolean {
  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.href === clientId &&
    u.pathname !== "/" &&
    !u.username &&
    !u.password &&
    !u.hash &&
    !u.port &&
    u.hostname.includes(".") &&
    !isIP(u.hostname)
  );
}

export type FetchMetadata = (url: string) => Promise<unknown>;

export const fetchClientMetadata: FetchMetadata = async (url) => {
  const { hostname } = new URL(url);
  const addresses: LookupAddress[] = await lookup(hostname, { all: true });
  const first = addresses[0];
  if (!first || !addresses.every((a) => isPublicAddress(a.address))) {
    throw new Error("not a public address");
  }
  return new Promise((resolve, reject) => {
    const req = get(
      url,
      {
        // Connects to the address just checked, so the name can't answer differently in between.
        lookup: (_host, opts, cb) =>
          opts.all ? cb(null, [first]) : cb(null, first.address, first.family),
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new Error(`answered ${res.statusCode}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) {
            res.destroy();
            reject(new Error("too long"));
          } else chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
  });
};

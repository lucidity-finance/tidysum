import type { Snapshot } from "./snapshot.js";

// What counts as crypto when the owner's rules leave it out (policy `preferences.no_crypto`,
// decision 0022): coins themselves, and funds that hold coins or coin futures. Shares of companies
// in the crypto business are stocks and aren't on this list.

/**
 * US-listed funds holding bitcoin, ether or their futures, and the coins' own symbols as brokers
 * like Robinhood list them. Plaid's security type covers holdings it reports as crypto.
 */
const CRYPTO_SYMBOLS = new Set([
  // Coins.
  "BTC",
  "ETH",
  "SOL",
  "DOGE",
  "XRP",
  "ADA",
  "LTC",
  "BCH",
  "AVAX",
  "SHIB",
  "LINK",
  "DOT",
  "USDC",
  "USDT",
  // Spot bitcoin funds.
  "IBIT",
  "FBTC",
  "GBTC",
  "BITB",
  "ARKB",
  "HODL",
  "BTCO",
  "BRRR",
  "EZBC",
  "BTCW",
  "DEFI",
  // Spot ether funds.
  "ETHA",
  "FETH",
  "ETHE",
  "ETHW",
  "EZET",
  "QETH",
  "CETH",
  "ETHV",
  // Futures and leveraged funds.
  "BITO",
  "BITX",
  "BITI",
  "XBTF",
  "BTF",
  "EETH",
  "ETHU",
]);

/** Whether a symbol is a coin or a crypto fund, by the list above or a holding's reported type. */
export function isCrypto(symbol: string, snapshot?: Pick<Snapshot, "holdings">): boolean {
  const s = symbol.trim().toUpperCase().replace(/-USD$/, "");
  if (CRYPTO_SYMBOLS.has(s)) return true;
  return !!snapshot?.holdings.some(
    (h) => h.ticker_symbol?.toUpperCase() === s && h.security_type === "cryptocurrency",
  );
}

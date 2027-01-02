// How a payee is named and told apart, whatever the bank writes around its name.

/**
 * "Netflix.com #123" and "NETFLIX" are one payee: lowercased words, no numbers, payment
 * references or web suffix.
 */
export function merchantKey(payee: string): string {
  const words = payee
    .toLowerCase()
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !/^\d+$/.test(w) && !["com", "www", "inc", "llc", "ltd"].includes(w))
    .filter((w, i) => i === 0 || !isReference(w));
  return words.slice(0, 4).join("-") || "unknown";
}

/**
 * A bank's reference for one payment, new each time ("CA07FD43CF21C18" in "CAPITAL ONE CRCARDPMT
 * CA07FD43CF21C18"): letters and digits switching back and forth. A name with a number in it
 * ("Forever21", "23andMe", "Hotel1888") switches once or twice.
 */
function isReference(word: string): boolean {
  if (word.length < 7) return false;
  let switches = 0;
  for (let i = 1; i < word.length; i++) {
    if (/\d/.test(word[i] as string) !== /\d/.test(word[i - 1] as string)) switches++;
  }
  return switches >= 3;
}

/** A payee's words without the day or the reference of one payment, which change each time. */
export function withoutReferences(payee: string): string {
  const words = payee
    .split(" ")
    .filter((w, i) => i === 0 || !(/^\d\d\/\d\d$/.test(w) || isReference(w)));
  return words.join(" ");
}

/**
 * A payee as a person would name it: "CHASE CREDIT CRD AUTOPAY PPD ID: 1234567890" is "Chase
 * Credit CRD Autopay". Drops the bank's reference ids and long numbers, and tames all capitals.
 */
export function cleanPayee(payee: string): string {
  const s = payee
    .replace(/\b(?:PPD|WEB|CCD|TEL|ACH|POS|ARC)\s+ID:?\s*\S+/gi, " ")
    .replace(/\b(?:ID|REF|CONF|TRN|TRACE)\s*(?:#|NO\.?|:)\s*\S+/gi, " ")
    .replace(/\S*\d{5,}\S*/g, " ")
    .replace(/[\s:#*-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return payee.trim();
  if (/[a-z]/.test(s)) return s;
  return (
    s
      .split(" ")
      // Short words without a vowel are abbreviations (PMT, CRD); the rest read as words.
      .map((w) => (w.length <= 3 && !/[AEIOUY]/.test(w) ? w : w[0] + w.slice(1).toLowerCase()))
      .join(" ")
  );
}

/** What a bank puts before the shop on a card purchase: "RECURRING PAYMENT AUTHORIZED ON 12/01". */
const PURCHASE_PREFIX =
  /^(?:(?:recurring |card )?(?:payment|purchase) authorized on \d\d\/\d\d\s+|(?:(?:pos|dda|pin|signature|recurring|visa|mastercard|debit|check ?card|card|purchase)\s+){2,}(?:\d\d\/\d\d\s+)?)(?=.*\p{L}{3})/iu;

/** A payee without the words a bank puts before every card purchase. */
export const withoutPrefix = (payee: string) => payee.replace(PURCHASE_PREFIX, "");

/** Card issuers as their payments name them, and as a person says them. First match wins. */
const ISSUERS: [RegExp, string][] = [
  [/\bgemini\b/i, "Gemini"],
  [/\bamex\b|american\s*express/i, "American Express"],
  [/capital\s*one|\bcap\s*one\b|\bcapone\b/i, "Capital One"],
  [/\bapple\s*card\b|\bgs\s*bank\b|goldman/i, "Apple"],
  [/\bchase\b/i, "Chase"],
  [/\bciti(?:bank|cards?)?\b/i, "Citi"],
  [/\bdiscover\b/i, "Discover"],
  [/wells\s*fargo/i, "Wells Fargo"],
  [/bank\s*of\s*america|\bbk\s*of\s*amer|\bboa\b/i, "Bank of America"],
  [/barclay/i, "Barclays"],
  [/synchrony|\bsyncb\b/i, "Synchrony"],
  [/\bu\.?\s?s\.?\s*bank\b|\busbank\b/i, "U.S. Bank"],
  [/\bbilt\b/i, "Bilt"],
  [/\bpaypal\b/i, "PayPal"],
  [/\brobinhood\b/i, "Robinhood"],
  [/\bfidelity\b|\belan\b/i, "Fidelity"],
];

/** The card issuer a payment names ("Gemini" for "GEMINI CARDPYMT"), or null. */
export function cardIssuer(payee: string): string | null {
  return ISSUERS.find(([re]) => re.test(payee))?.[1] ?? null;
}

/**
 * A card's payment as a person would name it ("Gemini card payment"), from what the bank calls it
 * ("GEMINI CARDPYMT", "Payment to Chase card ending in 1882"), with its last digits when given.
 * Unknown issuers keep the bank's words.
 */
export function cardPaymentName(payee: string): string {
  const issuer = cardIssuer(payee);
  if (!issuer) return payee;
  const digits = /(?:ending\s+(?:in\s+)?|[x*•]{2,}\s*)(\d{4})\b/i.exec(payee)?.[1];
  const name = issuer === "Apple" ? "Apple Card payment" : `${issuer} card payment`;
  return digits ? `${name} (••${digits})` : name;
}

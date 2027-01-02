// Reading a CSV file: its cells, and the money and dates in them. Money never goes through a JS number.

/** RFC 4180: quoted fields, doubled quotes, commas and newlines inside quotes, CRLF or LF. */
export function parseCsv(text: string, separator = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === separator) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error("unterminated quoted field");
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

/** "$1,234.56", "-12.30", "(12.30)" → a decimal string. Never goes through a JS number. */
export function parseAmount(raw: string): string {
  let s = raw.trim().replace(/[$,\s]/g, "");
  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(s) && !/^\.\d+$/.test(s)) throw new Error(`not an amount: ${raw}`);
  if (s.startsWith(".")) s = `0${s}`;
  const zero = /^0+(\.0+)?$/.test(s);
  return negative && !zero ? `-${s}` : s;
}

export function negate(amount: string): string {
  if (/^0+(\.0+)?$/.test(amount)) return amount;
  return amount.startsWith("-") ? amount.slice(1) : `-${amount}`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * YYYY-MM-DD, "Jan 5, 2026", "5 Jan 2026", or numbers in the order given: month first (MM/DD/YYYY,
 * M/D/YY), day first (DD/MM/YYYY), or `either`, only to tell whether it is a date at all.
 */
export function parseDate(raw: string, order: "mdy" | "dmy" | "either" = "mdy"): string {
  const s = raw.trim();
  let y: number;
  let m: number;
  let d: number;
  // A time after the day is left off.
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=$|[T\s])/.exec(s);
  const numbers = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?=$|[T\s,])/.exec(s);
  const monthFirst = /^([a-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/i.exec(s);
  const dayFirst = /^(\d{1,2})[ -]([a-z]{3})[a-z]*\.?[ -](\d{4}|\d{2})$/i.exec(s);
  const month = (name: string | undefined) => MONTHS.indexOf((name ?? "").toLowerCase()) + 1;
  if (iso) {
    [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else if (numbers) {
    [m, d, y] = [Number(numbers[1]), Number(numbers[3]), Number(numbers[4])];
    if (order === "dmy" || (order === "either" && m > 12)) [m, d] = [d, m];
  } else if (monthFirst) {
    [m, d, y] = [month(monthFirst[1]), Number(monthFirst[2]), Number(monthFirst[3])];
  } else if (dayFirst) {
    [d, m, y] = [Number(dayFirst[1]), month(dayFirst[2]), Number(dayFirst[3])];
  } else {
    throw new Error(`not a date: ${raw}`);
  }
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new Error(`not a date: ${raw}`);
  }
  return date.toISOString().slice(0, 10);
}

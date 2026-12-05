import { cleanPayee, merchantKey } from "./spending.js";

/**
 * A paycheck, in SQL over a transaction aliased `t`. Plaid's first category set calls one
 * INCOME_WAGES; its second calls it INCOME_SALARY, and a bank linked later can get the newer one,
 * so the same paycheck can come under either.
 */
export const PAYCHECK_SQL = "t.category_detailed in ('INCOME_WAGES', 'INCOME_SALARY')";

/**
 * Who pays a paycheck, the same whichever bank it lands in: one bank writes "Acme PAYROLL PPD ID:
 * 123", another just "Acme". The bank's reference ids and the words for a paycheck are dropped.
 */
export function payerKey(payee: string): string {
  const name = cleanPayee(payee)
    // Bank of America style: "ACME DES:PAYROLL ID:123 INDN:DOE JANE CO ID:456 PPD".
    .replace(/\b(INDN|CO\s+ID|ID):.*$/i, " ")
    .replace(/\bDES:\S*/gi, " ")
    .replace(
      /\b(payroll|salary|wages?|direct\s+dep(osit)?|dir\s+dep|deposit|ach|ppd|pay|credit|from)\b/gi,
      " ",
    )
    .trim();
  return merchantKey(name || payee);
}

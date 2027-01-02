import { type Category, categorize } from "../simplefin/categories.js";

// A bank's file says what a purchase was in the bank's own words ("Dining", "Supermarkets",
// "Merchandise & Supplies-Groceries"); Tidysum's checks read Plaid's categories. What the
// description makes plain (a card payment, a transfer, interest) wins, then the bank's word. A
// word that could mean several things is left out: the purchase stays uncategorised.

const cat = (detailed: string, primary: string): Category => ({ primary, detailed });

/** First match wins, so the narrow words come before the broad ones. */
const WORDS: [RegExp, Category][] = [
  [/grocer|supermarket/, cat("FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK")],
  [/restaurant|dining|food (&|and) drink/, cat("FOOD_AND_DRINK_RESTAURANT", "FOOD_AND_DRINK")],
  [/warehouse club/, cat("GENERAL_MERCHANDISE_SUPERSTORES", "GENERAL_MERCHANDISE")],
  [/\bgas\b(?!.*(electric|utilit))|gasoline|\bfuel\b/, cat("TRANSPORTATION_GAS", "TRANSPORTATION")],
  [/airline|airfare|\bflights?\b/, cat("TRAVEL_FLIGHTS", "TRAVEL")],
  [/lodging|hotel/, cat("TRAVEL_LODGING", "TRAVEL")],
  [/car rental|rental car/, cat("TRAVEL_RENTAL_CARS", "TRAVEL")],
  [/travel/, cat("TRAVEL_OTHER_TRAVEL", "TRAVEL")],
  [
    /transportation|transit|parking|tolls/,
    cat("TRANSPORTATION_OTHER_TRANSPORTATION", "TRANSPORTATION"),
  ],
  [/automotive/, cat("GENERAL_SERVICES_AUTOMOTIVE", "GENERAL_SERVICES")],
  [/insurance/, cat("GENERAL_SERVICES_INSURANCE", "GENERAL_SERVICES")],
  [/education|tuition/, cat("GENERAL_SERVICES_EDUCATION", "GENERAL_SERVICES")],
  [/^(mortgage & )?rent$/, cat("RENT_AND_UTILITIES_RENT", "RENT_AND_UTILITIES")],
  [/phone|cable|telecom/, cat("RENT_AND_UTILITIES_TELEPHONE", "RENT_AND_UTILITIES")],
  [/internet/, cat("RENT_AND_UTILITIES_INTERNET_AND_CABLE", "RENT_AND_UTILITIES")],
  [/utilit/, cat("RENT_AND_UTILITIES_OTHER_UTILITIES", "RENT_AND_UTILITIES")],
  [/health|medical|pharmac|drug ?store/, cat("MEDICAL_OTHER_MEDICAL", "MEDICAL")],
  [/home improvement|^home$/, cat("HOME_IMPROVEMENT_OTHER_HOME_IMPROVEMENT", "HOME_IMPROVEMENT")],
  [/^personal( care)?$/, cat("PERSONAL_CARE_OTHER_PERSONAL_CARE", "PERSONAL_CARE")],
  [/entertainment/, cat("ENTERTAINMENT_OTHER_ENTERTAINMENT", "ENTERTAINMENT")],
  [/donation|charit/, cat("GOVERNMENT_AND_NON_PROFIT_DONATIONS", "GOVERNMENT_AND_NON_PROFIT")],
  [
    /government/,
    cat("GOVERNMENT_AND_NON_PROFIT_OTHER_GOVERNMENT_AND_NON_PROFIT", "GOVERNMENT_AND_NON_PROFIT"),
  ],
  [
    /professional services|^services$|business services/,
    cat("GENERAL_SERVICES_OTHER_GENERAL_SERVICES", "GENERAL_SERVICES"),
  ],
  [
    /shopping|merchandise|department stores?|clothing|apparel/,
    cat("GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE"),
  ],
];

export interface BankRow {
  description: string;
  /** The bank's own category, when the file has one. */
  category?: string | undefined;
  /** The bank's kind of transaction ("Sale", "Payment"), when the file has one. */
  kind?: string | undefined;
  /** True for money leaving the account. */
  out: boolean;
  accountType: string;
}

// A card's bill as a checking account's file names it. Wells Fargo words a purchase "Recurring
// Payment authorized on ... Card 1234", so a card named after a payment counts only as what it's to.
const CARD_BILL = [
  /\bcrcardpmt\b|\bccpymt\b|\bcardmember serv|\bbarclaycard us creditcard\b/,
  /\b(payment|pymt|pmt)\s+to\b.*\b(card|crd)\b/,
  /\b(applecard|gsbank|american express|amex|capital one|discover|citi|chase|barclay(card|s)?( us)?|synchrony|credit ?card)\b.*\b(e-?pay(ment)?|payment|pymt|pmt|autopay)\b/,
];
const NOT_CARD_BILL =
  /\bauthorized on\b|\b(purchase|debit ?card|pos|zelle|quickpay)\b|\b(auto|car|home|student|personal)\b|\b(loan|mortgage|mtg)\b/;

/** The Plaid category a row from a bank's file would most likely have had, or null. */
export function fileCategory(r: BankRow): Category | null {
  const plain = categorize({ text: r.description, out: r.out, accountType: r.accountType });
  if (plain) return plain;
  const text = r.description.toLowerCase();
  if (
    r.accountType === "depository" &&
    r.out &&
    CARD_BILL.some((re) => re.test(text)) &&
    !NOT_CARD_BILL.test(text)
  ) {
    return cat("LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS");
  }
  const said = (r.category ?? "").trim().toLowerCase();
  const kind = (r.kind ?? "").trim().toLowerCase();
  if (r.accountType === "credit") {
    // "Payment", "Payment/Credit", "Payments and Credits": a credit that isn't called a refund.
    if (!r.out && (/^payments?\b/.test(kind) || /^payments?\b/.test(said))) {
      return cat("LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS");
    }
    if (r.out && /\binterest\b/.test(said) && !/fee/.test(said)) {
      return cat("BANK_FEES_INTEREST_CHARGE", "BANK_FEES");
    }
  }
  if (r.out && /^fees?\b/.test(said || kind)) return cat("BANK_FEES_OTHER_BANK_FEES", "BANK_FEES");
  return WORDS.find(([re]) => re.test(said))?.[1] ?? null;
}

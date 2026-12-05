// What an agent writes onto Tidysum's pages carries no figures (the owner's choice, 2026-12-05):
// a dollar amount or a percent typed into a sentence is right the day it's written and wrong
// once the money moves, while the pages work out every figure when they open. So text that
// describes how things stand now (an account's job, what a paused action waits for, what the
// agent found about an owner's note) names the fact ("keeps what Chase needs to waive its fee")
// and the page shows the number. Records of what was done on a day (finish_action, log_work) and
// the owner's own words (save_owner_note) and why an agent stopped keep theirs: those record a
// moment and don't go out of date.

/** A money amount or a percent: "$1,500", "1,500 dollars", "3.3%", "12 percent", "$2k". */
const FIGURE =
  /[$£€¥]\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|dollars?\b|usd\b|eur\b|gbp\b|cad\b|bucks\b)|\b(?:USD|EUR|GBP|CAD)\s?\d/i;

export function hasFigures(text: string): boolean {
  return FIGURE.test(text);
}

export const NO_FIGURES =
  "Leave out dollar amounts and percents: Tidysum shows today's figures itself, and a number " +
  "written into a sentence goes out of date. Name the fact instead, like “keeps what the bank " +
  "needs to waive its fee” or “the spare cash above the buffer”.";

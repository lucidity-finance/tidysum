# 0047: What counts as spending is decided once, can be corrected, and says what's missing

Date: 2027-01-02
Status: accepted (from a tester's feedback; the owner asked for all of it to be fixed)

## Context

The Spending page could be wrong without looking it:

- Purchases without a category (a file, a bank that sends none) were dropped. SQL's `not (null and
  null)` is null, so the filter meant to drop transfers dropped them too. The cards section counted
  the same purchases, so one page disagreed with itself, and the cash buffer was short.
- A bounced payment counted in full: the bank filed the credit that returned it as a bank fee.
- A card whose bank shares 90 days showed a quarter of its year, and a card that isn't linked
  nothing, though both were paid from a bank account the page reads.
- A payee the bank filed wrong stayed wrong, and rent by Zelle could never count.
- Nothing on the page said what had been left out.

## Decision

1. **One reader** (`src/spending/counts.ts`) says of every posted transaction whether it is
   spending and, if not, why. The Spending page, the buffer's months, repeating payments and the
   card math all read it. Nothing else filters categories to find spending.
2. **No category means spending, unless the description plainly says otherwise.** Money into a bank
   account without a category is pay or a deposit unless that payee was paid at least as much
   before: counted as a refund, one paycheck would hide a month of spending. "Other" says as little
   as none: a card's cash back paid into checking was taken off the year's spending.
3. **Returned payments cancel in pairs**: same account, same amount, the credit after the payment.
   The credit has to say it's a return (up to 60 days), or be filed as a bank fee (up to 10 days)
   of $10 or more without an equal fee before it. A fee given back is never taken for a payment returned.
4. **The owner files payees** (table `payee_category`), by payee and not by transaction, so it holds
   for the past and after every sync. The category stands in for the bank's everywhere, with two
   exceptions: whether something was bought in person, and what a card earns on a shop, since the
   issuer pays by its own category. Agents may file one, never over the owner's. What the
   bank says paid off a card can't be filed: its purchases would count twice.
5. **Transfers stay out until someone files the payee.** Counting every Venmo or Zelle payment would
   count money sent to the owner's own accounts and lent to friends. They are listed with totals, by
   person where the bank names them, one click from counting.
6. **Missing history is proven by card payments.** A late first transaction alone may be a new card.
   Paid from the bank before its history begins, it isn't new, and a card paid but not linked has
   purchases nobody sees. Those payments count, in the totals and the buffer's months, as a category
   of their own ("Purchases not shown here"), and the page names the card. They are about what was
   bought: interest or a balance from before can be in them, so the headline says "about". A payment
   that matches one arriving on a linked card, or may be to a linked card that doesn't show its
   payments, isn't counted. Every other account that starts late is listed with its first day.

7. **No category "moved" while some of it can't be seen.** Leaving short accounts out of the
   comparison made shopping that went to another card read as $0 a month. Now the note is left out
   instead, for that category, or for all of them while a card's purchases aren't here.

## Not chosen

- **Scaling a short card up to a year.** Built first, and wrong on real data: one large payment in the
  months a card did show was counted several times over. The payments are real figures.
- **Only saying what's missing.** With one card not linked, the total read a quarter too low and
  the buffer with it.
- **Changing one transaction's category** as the only way. The next one would be wrong again.
  (Added beside filing a payee in 0050, for payees that cover different things.)

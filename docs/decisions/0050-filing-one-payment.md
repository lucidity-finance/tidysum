# 0050: One payment can be filed by itself

Date: 2027-01-02
Status: accepted (the owner asked for it)

## Context

Filing goes by payee (decision 0047), so it holds for the past and the next payment. Some banks
call everything paid through an app by the app's name: rent to a friend, a couch and a haircut are
all "Venmo". Filing that payee put them all in one category, so the only choices were a wrong
category or leaving the money out of spending.

## Decision

1. **One payment can be filed by itself** (table `payment_category`, by transaction). It wins over
   what its payee is filed under, and filing the payee later doesn't move it.
2. **Same place, same dialog.** Change beside a payee asks which: every payment, or one of them.
   There is no second list of transactions to manage.
3. **It can say who it went to.** The owner's agent can read a receipt the bank doesn't send. With a
   name, the page lists the payment under that person, as it does where the bank names them.
4. **The owner's word wins.** An agent files one with `set_payment_category`, never over one the
   owner filed, nor out of a payee the owner filed whole.
5. **What repeats still goes by the payee.** One month of a bill filed elsewhere doesn't end the
   bill or move it out of the upcoming money. So rent filed one payment at a time counts as rent,
   but isn't expected next month: file the payee for that.
6. A shop's refund of the whole payment follows it, or the refund would come off other spending.
7. Only money out can be filed this way, and not what paid off a card or came back (0047).

## Known gap

A filing goes with its transaction. A bank that takes a posted transaction back and sends it again
under a new id loses it, and the payment returns to its payee's category.

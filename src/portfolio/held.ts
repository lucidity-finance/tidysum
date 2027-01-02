// What every account holds, whichever way Tidysum knows it: positions a bank's link reports, and
// what the owner entered for an account they added themselves (decision 0048). One subquery, so the
// investment mix, fund fees and the agent's tools all see the same holdings.

/**
 * Use as `from ${HELD} h`. An entered holding has a `manual:<id>` security id, no quantity, price or
 * cost, and its asset class when the owner said it. A stable value fund is a choice, not cash
 * waiting to be invested, so only what's named as cash counts as that.
 */
export const HELD = `(
  select h.account_id, h.security_id, s.ticker_symbol, s.name as security_name,
    s.is_cash_equivalent, s.type as security_type, h.quantity, h.institution_price,
    h.institution_value, h.cost_basis, h.currency, h.as_of, null::text as asset_class
  from holding h join security s on s.id = h.security_id
  union all
  select m.account_id, 'manual:' || m.id, m.ticker, m.name, 
    m.asset_class = 'cash' and m.name ~* '\\m(cash|sweep|settlement)\\M', 'manual',
    null, null, m.value, null, a.currency, m.as_of::timestamptz, m.asset_class
  from manual_holding m join account a on a.id = m.account_id
)`;

/**
 * When a payment on `l` (liability) is next due. Its bank moves the date on for a linked account
 * (`i`, its item). On one the owner added, the day they gave comes round every month.
 */
export const nextDue = (today: string) => `case
  when i.source = 'csv' and l.next_payment_due_date < ${today}::date then (
    select (l.next_payment_due_date + make_interval(months => n::int))::date
    from generate_series(0, 1200) n
    where (l.next_payment_due_date + make_interval(months => n::int))::date >= ${today}::date
    order by n limit 1)
  else l.next_payment_due_date end`;

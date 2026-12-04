ALTER TABLE "proposal_action" ADD COLUMN "sell_all" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- A waiting or approved sale written before sell_all, asking for at least what its position is
-- worth now or leaving less than $10 of it, was meant to sell all of it: say so, so a price that
-- recovers doesn't turn it into a partial sale.
UPDATE "proposal_action" a SET "sell_all" = true
 WHERE a.kind = 'trade' AND a.side = 'sell'
   AND EXISTS (SELECT 1 FROM "proposal" p
                WHERE p.id = a.proposal_id AND p.state IN ('proposed', 'blocked', 'approved'))
   AND a.amount + 10 > (SELECT sum(h.institution_value) FROM "holding" h
                      JOIN "security" s ON s.id = h.security_id
                     WHERE h.account_id = coalesce(a.from_account_id, a.to_account_id)
                       AND upper(s.ticker_symbol) = upper(a.symbol));

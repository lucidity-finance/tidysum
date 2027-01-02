-- Accounts the owner adds themselves (decision 0048). Any other loan has a kind of its own, and a
-- holding entered by hand says what it is: on its own it needs an asset class; inside an account
-- its ticker or its name can say it.
ALTER TABLE liability DROP CONSTRAINT liability_kind_check;
--> statement-breakpoint
ALTER TABLE liability ADD CONSTRAINT liability_kind_check
  CHECK (kind IN ('credit', 'mortgage', 'student', 'loan'));
--> statement-breakpoint
ALTER TABLE manual_holding ADD CONSTRAINT manual_holding_says_what_check
  CHECK (account_id IS NOT NULL OR (asset_class IS NOT NULL AND ticker IS NULL));
--> statement-breakpoint
ALTER TABLE manual_holding ADD CONSTRAINT manual_holding_ticker_check
  CHECK (ticker ~ '^[A-Z0-9.-]{1,12}$');

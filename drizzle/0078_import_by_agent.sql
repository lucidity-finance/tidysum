ALTER TABLE "balance_snapshot" ADD COLUMN "import_id" uuid;--> statement-breakpoint
ALTER TABLE "transaction" ADD COLUMN "import_id" uuid;--> statement-breakpoint
CREATE INDEX "transaction_import_idx" ON "transaction" USING btree ("import_id") WHERE "transaction"."import_id" is not null;--> statement-breakpoint
-- The owner's agent can add a bank's file of transactions, to an account they added or a linked
-- one, and take an import back (decision 0051). A linked account keeps everything its link sent:
-- an agent adds only rows marked as from a file, and deletes only those.
GRANT INSERT, DELETE ON transaction TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY transaction_agent_insert ON transaction AS RESTRICTIVE FOR INSERT TO tidysum_proposer
  WITH CHECK (import_id IS NOT NULL AND csv_fingerprint IS NOT NULL
    AND plaid_transaction_id IS NULL AND pending_transaction_id IS NULL
    AND removed_at IS NULL AND NOT pending
    AND EXISTS (SELECT 1 FROM account a
      WHERE a.id = account_id AND a.type IN ('depository', 'credit')));--> statement-breakpoint
CREATE POLICY transaction_agent_delete ON transaction AS RESTRICTIVE FOR DELETE TO tidysum_proposer
  USING (import_id IS NOT NULL AND plaid_transaction_id IS NULL);--> statement-breakpoint
-- It can also take back a balance, rename and remove, for accounts with no link only.
GRANT UPDATE (import_id) ON balance_snapshot TO tidysum_proposer;--> statement-breakpoint
GRANT DELETE ON balance_snapshot, account, item TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY balance_snapshot_agent_delete ON balance_snapshot AS RESTRICTIVE
  FOR DELETE TO tidysum_proposer
  USING (EXISTS (SELECT 1 FROM account a JOIN item i ON i.id = a.item_id
    WHERE a.id = account_id AND i.source = 'csv'));--> statement-breakpoint
CREATE POLICY account_agent_delete ON account AS RESTRICTIVE FOR DELETE TO tidysum_proposer
  USING (EXISTS (SELECT 1 FROM item i WHERE i.id = item_id AND i.source = 'csv'));--> statement-breakpoint
CREATE POLICY item_agent_delete ON item AS RESTRICTIVE FOR DELETE TO tidysum_proposer
  USING (source = 'csv' AND NOT EXISTS (SELECT 1 FROM account a WHERE a.item_id = item.id));--> statement-breakpoint
-- A function, as for the rate (0076): the rule on jobs the owner wrote covers every update.
CREATE FUNCTION tidysum_rename_added_account(account_id uuid, new_name text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.account a SET name = new_name, updated_at = now()
  FROM public.item i
  WHERE a.id = $1 AND a.user_id = public.tidysum_session_user()
    AND i.id = a.item_id AND i.source = 'csv';
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION tidysum_rename_added_account(uuid, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tidysum_rename_added_account(uuid, text) TO tidysum_proposer;

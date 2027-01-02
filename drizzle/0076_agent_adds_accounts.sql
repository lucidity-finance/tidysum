-- The owner's agent can write down an account the owner told it about, and bring one up to date
-- (decision 0049). It reaches only accounts with no link (an item whose source is csv): never a
-- linked one, its balances or its debts. It can't remove an account, take back a balance, or
-- rename anything; every change is in the audit log under the agent's name.
GRANT INSERT (user_id, source, institution_name), UPDATE (last_synced_at) ON item TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY item_agent_insert ON item AS RESTRICTIVE FOR INSERT TO tidysum_proposer
  WITH CHECK (source = 'csv');--> statement-breakpoint
CREATE POLICY item_agent_update ON item AS RESTRICTIVE FOR UPDATE TO tidysum_proposer
  USING (source = 'csv') WITH CHECK (source = 'csv');--> statement-breakpoint
GRANT INSERT ON account TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY account_agent_insert ON account AS RESTRICTIVE FOR INSERT TO tidysum_proposer
  WITH CHECK (plaid_account_id IS NULL AND job IS NULL AND keep IS NULL
    AND EXISTS (SELECT 1 FROM item i WHERE i.id = item_id AND i.source = 'csv'));--> statement-breakpoint
GRANT INSERT, UPDATE (current, currency) ON balance_snapshot TO tidysum_proposer;--> statement-breakpoint
GRANT USAGE ON SEQUENCE balance_snapshot_id_seq TO tidysum_proposer;--> statement-breakpoint
GRANT INSERT, UPDATE (kind, apr_percentage, minimum_payment, next_payment_due_date, as_of)
  ON liability TO tidysum_proposer;--> statement-breakpoint
GRANT INSERT, UPDATE (ticker, asset_class, value, as_of, updated_at), DELETE
  ON manual_holding TO tidysum_proposer;--> statement-breakpoint
DO $$
DECLARE
  t text;
  added text := 'EXISTS (SELECT 1 FROM account a JOIN item i ON i.id = a.item_id'
    || ' WHERE a.id = account_id AND i.source = ''csv'')';
BEGIN
  FOREACH t IN ARRAY ARRAY['balance_snapshot', 'liability', 'manual_holding'] LOOP
    EXECUTE format('CREATE POLICY %I ON %I AS RESTRICTIVE FOR INSERT TO tidysum_proposer '
      || 'WITH CHECK (%s)', t || '_agent_insert', t, added);
    EXECUTE format('CREATE POLICY %I ON %I AS RESTRICTIVE FOR UPDATE TO tidysum_proposer '
      || 'USING (%s) WITH CHECK (%s)', t || '_agent_update', t, added, added);
  END LOOP;
  EXECUTE format('CREATE POLICY manual_holding_agent_delete ON manual_holding AS RESTRICTIVE '
    || 'FOR DELETE TO tidysum_proposer USING (%s)', added);
END
$$;--> statement-breakpoint
-- What a bank account the owner added pays. A function, because the rule that keeps agents off a
-- job the owner wrote covers every update an agent makes to that row.
CREATE FUNCTION tidysum_set_entered_rate(account_id uuid, rate numeric)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.account a SET apy = rate, updated_at = now()
  FROM public.item i
  WHERE a.id = $1 AND a.user_id = public.tidysum_session_user() AND a.type = 'depository'
    AND i.id = a.item_id AND i.source = 'csv';
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION tidysum_set_entered_rate(uuid, numeric) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tidysum_set_entered_rate(uuid, numeric) TO tidysum_proposer;

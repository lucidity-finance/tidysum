-- tidysum_tenant (decision 0045): what one signed-in person's pages run as when several people
-- share a server. It reads and writes that person's rows and nobody else's: the same row-level
-- security as the agent roles, on every table of personal data. Sign-in, OAuth, syncing and public
-- facts stay on the owner connection. The hosted_* and oauth_* tables are granted to no role.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tidysum_tenant') THEN
    CREATE ROLE tidysum_tenant NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
-- A bank token belongs to whoever owns its connection. No agent role is granted this table.
ALTER TABLE item_secret ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON item_secret
  USING (EXISTS (SELECT 1 FROM item i
    WHERE i.id = item_id AND i.user_id = tidysum_session_user()))
  WITH CHECK (EXISTS (SELECT 1 FROM item i
    WHERE i.id = item_id AND i.user_id = tidysum_session_user()));
--> statement-breakpoint
-- An agent's fact check counts for its own user only. They used to be shared, which on a server
-- with several people would let one person's agent change the rates everyone is advised on.
DROP POLICY fact_check_read ON fact_check;
--> statement-breakpoint
CREATE POLICY fact_check_read ON fact_check FOR SELECT
  USING (user_id = tidysum_session_user());
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['item', 'item_secret', 'account', 'balance_snapshot', 'transaction',
    'holding', 'liability', 'sync_run', 'policy_version', 'proposal', 'proposal_action',
    'misallocation', 'card_assignment', 'added_card', 'removed_card', 'recurring_review',
    'autopay_source', 'planned_money', 'deposit_choice', 'manual_holding', 'workplace_plan',
    'ira_year', 'financial_plan', 'action_order', 'bonus_claim', 'bonus_profile',
    'credit_report', 'credit_tradeline']
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO tidysum_tenant', t);
  END LOOP;
END
$$;
--> statement-breakpoint
-- Their own profile, but not investing_enabled, which only the operator sets.
GRANT SELECT, UPDATE (phone_number, plaid_user_id, country, show_investment_amounts)
  ON app_user TO tidysum_tenant;
--> statement-breakpoint
-- Append-only for them too.
GRANT SELECT, INSERT ON audit_event, fact_check TO tidysum_tenant;
--> statement-breakpoint
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO tidysum_tenant;
--> statement-breakpoint
-- Public data, the same for everyone.
GRANT SELECT ON security, market_reading, fund_fee, card_terms, fact_import, research_run,
  research_candidate, research_import TO tidysum_tenant;

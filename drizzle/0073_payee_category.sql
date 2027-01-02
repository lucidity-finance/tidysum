CREATE TABLE "payee_category" (
	"user_id" uuid NOT NULL,
	"payee_key" text NOT NULL,
	"payee" text NOT NULL,
	"category" text NOT NULL,
	"set_by" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payee_category_user_id_payee_key_pk" PRIMARY KEY("user_id","payee_key")
);
--> statement-breakpoint
ALTER TABLE "payee_category" ADD CONSTRAINT "payee_category_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Where a payee belongs on the Spending page (decision 0047), by the owner or their agent.
ALTER TABLE "payee_category" ADD CONSTRAINT "payee_category_by_check"
  CHECK ("set_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "payee_category" ADD CONSTRAINT "payee_category_category_check"
  CHECK ("category" IN ('rent', 'bills', 'groceries', 'eating_out', 'shopping', 'home', 'health',
    'personal_care', 'services', 'giving', 'transport', 'travel', 'entertainment', 'other',
    'not_spending'));--> statement-breakpoint
ALTER TABLE "payee_category" ADD CONSTRAINT "payee_category_length"
  CHECK (char_length("payee_key") between 1 and 200 AND char_length("payee") between 1 and 200);--> statement-breakpoint
ALTER TABLE payee_category ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON payee_category USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON payee_category TO tidysum_agent;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON payee_category TO tidysum_tenant;--> statement-breakpoint
-- The proposer writes what the owner's agent files, always marked as the agent's, and can change
-- or take back only its own: what the owner filed stays theirs.
GRANT INSERT (user_id, payee_key, payee, category, set_by, set_at),
  UPDATE (payee, category, set_by, set_at), DELETE
  ON payee_category TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY payee_category_agent_insert ON payee_category AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY payee_category_agent_update ON payee_category AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (set_by = 'agent') WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY payee_category_agent_delete ON payee_category AS RESTRICTIVE FOR DELETE
  TO tidysum_proposer USING (set_by = 'agent');

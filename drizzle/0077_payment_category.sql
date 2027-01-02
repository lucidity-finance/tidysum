CREATE TABLE "payment_category" (
	"user_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"category" text NOT NULL,
	"paid_to" text,
	"set_by" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_category_user_id_transaction_id_pk" PRIMARY KEY("user_id","transaction_id")
);
--> statement-breakpoint
ALTER TABLE "payment_category" ADD CONSTRAINT "payment_category_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_category" ADD CONSTRAINT "payment_category_transaction_id_transaction_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transaction"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_category_transaction_idx" ON "payment_category" USING btree ("transaction_id");--> statement-breakpoint
-- One payment filed by itself (decision 0050), by the owner or their agent.
ALTER TABLE "payment_category" ADD CONSTRAINT "payment_category_by_check"
  CHECK ("set_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "payment_category" ADD CONSTRAINT "payment_category_category_check"
  CHECK ("category" IN ('rent', 'bills', 'groceries', 'eating_out', 'shopping', 'home', 'health',
    'personal_care', 'services', 'giving', 'transport', 'travel', 'entertainment', 'other',
    'not_spending'));--> statement-breakpoint
ALTER TABLE "payment_category" ADD CONSTRAINT "payment_category_length"
  CHECK (char_length("paid_to") between 1 and 100);--> statement-breakpoint
ALTER TABLE payment_category ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON payment_category USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON payment_category TO tidysum_agent;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_category TO tidysum_tenant;--> statement-breakpoint
-- As for payees (0073): the proposer writes only the agent's own, never over the owner's.
GRANT INSERT (user_id, transaction_id, category, paid_to, set_by, set_at),
  UPDATE (category, paid_to, set_by, set_at), DELETE
  ON payment_category TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY payment_category_agent_insert ON payment_category AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY payment_category_agent_update ON payment_category AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (set_by = 'agent') WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY payment_category_agent_delete ON payment_category AS RESTRICTIVE FOR DELETE
  TO tidysum_proposer USING (set_by = 'agent');

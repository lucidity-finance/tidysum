CREATE TABLE "autopay_source" (
	"user_id" uuid NOT NULL,
	"merchant" text NOT NULL,
	"account_id" uuid,
	"by_hand" boolean DEFAULT false NOT NULL,
	"set_by" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "autopay_source_user_id_merchant_pk" PRIMARY KEY("user_id","merchant")
);
--> statement-breakpoint
ALTER TABLE "autopay_source" ADD CONSTRAINT "autopay_source_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopay_source" ADD CONSTRAINT "autopay_source_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Where an autopay is paid from when the transactions can't show it (decision 0024). Either an
-- account, or paid by hand (with or without the account it comes from).
ALTER TABLE "autopay_source" ADD CONSTRAINT "autopay_source_by_check"
  CHECK ("set_by" IN ('owner', 'agent', 'tidysum'));--> statement-breakpoint
ALTER TABLE "autopay_source" ADD CONSTRAINT "autopay_source_from_check"
  CHECK ("account_id" IS NOT NULL OR "by_hand");--> statement-breakpoint
ALTER TABLE "autopay_source" ADD CONSTRAINT "autopay_source_merchant_length"
  CHECK (char_length("merchant") between 1 and 200);--> statement-breakpoint
ALTER TABLE autopay_source ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON autopay_source USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON autopay_source TO tidysum_agent;--> statement-breakpoint
-- The proposer writes what the owner's agent records, always marked as the agent's, and never
-- over what the owner said.
GRANT INSERT (user_id, merchant, account_id, by_hand, set_by, set_at),
  UPDATE (account_id, by_hand, set_by, set_at)
  ON autopay_source TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY autopay_source_agent_insert ON autopay_source AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY autopay_source_agent_update ON autopay_source AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (set_by <> 'owner') WITH CHECK (set_by = 'agent');

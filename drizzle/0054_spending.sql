CREATE TABLE "recurring_review" (
	"user_id" uuid NOT NULL,
	"merchant" text NOT NULL,
	"verdict" text NOT NULL,
	"reason" text NOT NULL,
	"annual_saving" numeric(19, 4),
	"amount" numeric(19, 4),
	"reviewed_by" text NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recurring_review_user_id_merchant_pk" PRIMARY KEY("user_id","merchant")
);
--> statement-breakpoint
ALTER TABLE "recurring_review" ADD CONSTRAINT "recurring_review_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Spending (decision 0018): findings and actions about repeating charges get their own category.
ALTER TABLE misallocation DROP CONSTRAINT misallocation_category_check;--> statement-breakpoint
ALTER TABLE misallocation ADD CONSTRAINT misallocation_category_check
  CHECK (category IN ('cash', 'card', 'debt', 'securities', 'spending'));--> statement-breakpoint
ALTER TABLE proposal DROP CONSTRAINT proposal_category_check;--> statement-breakpoint
ALTER TABLE proposal ADD CONSTRAINT proposal_category_check
  CHECK (category IN ('cash', 'card', 'debt', 'securities', 'spending'));--> statement-breakpoint
-- The owner's agent says what a repeating charge is worth to the owner. Agents read reviews for
-- their own user only; the proposer role, which writes everything an agent sends, writes them,
-- always marked as the agent's.
ALTER TABLE "recurring_review" ADD CONSTRAINT "recurring_review_verdict_check"
  CHECK ("verdict" IN ('keep', 'cancel', 'cheaper'));--> statement-breakpoint
ALTER TABLE "recurring_review" ADD CONSTRAINT "recurring_review_by_check"
  CHECK ("reviewed_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "recurring_review" ADD CONSTRAINT "recurring_review_reason_length"
  CHECK (char_length("reason") between 1 and 500);--> statement-breakpoint
ALTER TABLE "recurring_review" ADD CONSTRAINT "recurring_review_merchant_length"
  CHECK (char_length("merchant") between 1 and 200);--> statement-breakpoint
ALTER TABLE "recurring_review" ADD CONSTRAINT "recurring_review_saving_check"
  CHECK ("verdict" = 'cheaper' AND "annual_saving" > 0
    OR "verdict" <> 'cheaper' AND "annual_saving" IS NULL);--> statement-breakpoint
ALTER TABLE recurring_review ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON recurring_review USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON recurring_review TO tidysum_agent;--> statement-breakpoint
GRANT INSERT (user_id, merchant, verdict, reason, annual_saving, amount, reviewed_by, reviewed_at),
  UPDATE (verdict, reason, annual_saving, amount, reviewed_by, reviewed_at)
  ON recurring_review TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY recurring_review_agent_insert ON recurring_review AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (reviewed_by = 'agent');--> statement-breakpoint
CREATE POLICY recurring_review_agent_update ON recurring_review AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (true) WITH CHECK (reviewed_by = 'agent');

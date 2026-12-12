CREATE TABLE "planned_money" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"date" date NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"direction" text NOT NULL,
	"account_id" uuid,
	"label" text NOT NULL,
	"added_by" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "planned_money" ADD CONSTRAINT "planned_money_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_money" ADD CONSTRAINT "planned_money_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Money expected on a day no schedule shows (decision 0040), written by the owner or their agent.
ALTER TABLE "planned_money" ADD CONSTRAINT "planned_money_by_check"
  CHECK ("added_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "planned_money" ADD CONSTRAINT "planned_money_direction_check"
  CHECK ("direction" IN ('in', 'out'));--> statement-breakpoint
ALTER TABLE "planned_money" ADD CONSTRAINT "planned_money_amount_check"
  CHECK ("amount" > 0);--> statement-breakpoint
ALTER TABLE "planned_money" ADD CONSTRAINT "planned_money_label_length"
  CHECK (char_length("label") between 1 and 200);--> statement-breakpoint
ALTER TABLE planned_money ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON planned_money USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON planned_money TO tidysum_agent;--> statement-breakpoint
-- The proposer writes what the owner's agent records, always as the agent's, and can take back
-- only its own entries: what the owner wrote stays theirs.
GRANT INSERT (user_id, date, amount, direction, account_id, label, added_by),
  UPDATE (removed_at)
  ON planned_money TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY planned_money_agent_insert ON planned_money AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (added_by = 'agent');--> statement-breakpoint
CREATE POLICY planned_money_agent_update ON planned_money AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (added_by = 'agent') WITH CHECK (added_by = 'agent');

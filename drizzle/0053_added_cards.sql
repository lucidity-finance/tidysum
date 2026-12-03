CREATE TABLE "added_card" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"card_id" text NOT NULL,
	"added_by" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "added_card_user_card_unique" UNIQUE("user_id","card_id")
);
--> statement-breakpoint
CREATE TABLE "removed_card" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"removed_by" text NOT NULL,
	"removed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card_assignment" ADD COLUMN "set_by" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "added_card" ADD CONSTRAINT "added_card_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "removed_card" ADD CONSTRAINT "removed_card_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "removed_card" ADD CONSTRAINT "removed_card_account_fk" FOREIGN KEY ("account_id","user_id") REFERENCES "public"."account"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Cards the owner adds by hand and linked cards they removed (decision 0017). Agents read them,
-- for their own user only, and the proposer role, which writes everything an agent sends, may
-- add and remove cards and say which card a linked account is, always marked as the agent's.
ALTER TABLE "added_card" ADD CONSTRAINT "added_card_by_check" CHECK ("added_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "removed_card" ADD CONSTRAINT "removed_card_by_check" CHECK ("removed_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "card_assignment" ADD CONSTRAINT "card_assignment_set_by_check" CHECK ("set_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE added_card ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON added_card USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
ALTER TABLE removed_card ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON removed_card USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON added_card, removed_card TO tidysum_agent;--> statement-breakpoint
GRANT INSERT (user_id, card_id, added_by), DELETE ON added_card TO tidysum_proposer;--> statement-breakpoint
GRANT INSERT (account_id, user_id, removed_by), DELETE ON removed_card TO tidysum_proposer;--> statement-breakpoint
GRANT INSERT (account_id, user_id, card_id, set_at, set_by), UPDATE (card_id, set_at, set_by)
  ON card_assignment TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY added_card_agent ON added_card AS RESTRICTIVE FOR INSERT TO tidysum_proposer
  WITH CHECK (added_by = 'agent');--> statement-breakpoint
CREATE POLICY removed_card_agent ON removed_card AS RESTRICTIVE FOR INSERT TO tidysum_proposer
  WITH CHECK (removed_by = 'agent');--> statement-breakpoint
CREATE POLICY card_assignment_agent_insert ON card_assignment AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY card_assignment_agent_update ON card_assignment AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (true) WITH CHECK (set_by = 'agent');

CREATE TABLE "bonus_claim" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"offer_id" text NOT NULL,
	"state" text NOT NULL,
	"account_id" uuid,
	"started_on" date,
	"deadline_on" date,
	"keep_until" date,
	"paid_on" date,
	"paid_amount" numeric(19, 4),
	"note" text,
	"set_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bonus_claim_user_offer_unique" UNIQUE("user_id","offer_id")
);
--> statement-breakpoint
CREATE TABLE "bonus_profile" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"home_state" text,
	"set_by" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bonus_claim" ADD CONSTRAINT "bonus_claim_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_claim" ADD CONSTRAINT "bonus_claim_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_profile" ADD CONSTRAINT "bonus_profile_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Welcome bonuses (decision 0029). Agents read them for their own user only; the proposer role,
-- which writes what the owner's agent records, may record and update a claim and the owner's
-- state, always marked as the agent's, and never over what the owner said.
ALTER TABLE "bonus_claim" ADD CONSTRAINT "bonus_claim_state_check"
  CHECK ("state" IN ('started', 'met', 'paid', 'forfeited', 'closed', 'had_before'));--> statement-breakpoint
ALTER TABLE "bonus_claim" ADD CONSTRAINT "bonus_claim_by_check" CHECK ("set_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "bonus_claim" ADD CONSTRAINT "bonus_claim_offer_length"
  CHECK (char_length("offer_id") between 1 and 60);--> statement-breakpoint
ALTER TABLE "bonus_claim" ADD CONSTRAINT "bonus_claim_note_length"
  CHECK ("note" IS NULL OR char_length("note") <= 500);--> statement-breakpoint
ALTER TABLE "bonus_profile" ADD CONSTRAINT "bonus_profile_by_check" CHECK ("set_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "bonus_profile" ADD CONSTRAINT "bonus_profile_state_check"
  CHECK ("home_state" IS NULL OR "home_state" ~ '^[A-Z]{2}$');--> statement-breakpoint
ALTER TABLE bonus_claim ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON bonus_claim USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
ALTER TABLE bonus_profile ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON bonus_profile USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON bonus_claim, bonus_profile TO tidysum_agent;--> statement-breakpoint
GRANT SELECT,
  INSERT (user_id, offer_id, state, account_id, started_on, deadline_on, keep_until, paid_on,
    paid_amount, note, set_by, updated_at),
  UPDATE (state, account_id, started_on, deadline_on, keep_until, paid_on, paid_amount, note,
    set_by, updated_at)
  ON bonus_claim TO tidysum_proposer;--> statement-breakpoint
GRANT SELECT, INSERT (user_id, home_state, set_by, set_at), UPDATE (home_state, set_by, set_at)
  ON bonus_profile TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY bonus_claim_agent_insert ON bonus_claim AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY bonus_claim_agent_update ON bonus_claim AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (true) WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY bonus_profile_agent_insert ON bonus_profile AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (set_by = 'agent');--> statement-breakpoint
CREATE POLICY bonus_profile_agent_update ON bonus_profile AS RESTRICTIVE FOR UPDATE
  TO tidysum_proposer USING (set_by <> 'owner') WITH CHECK (set_by = 'agent');

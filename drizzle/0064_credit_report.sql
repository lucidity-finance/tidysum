CREATE TABLE "credit_report" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bureau" text NOT NULL,
	"pulled_on" date NOT NULL,
	"source" text NOT NULL,
	"score" integer,
	"score_model" text,
	"inquiries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recorded_by" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_report_user_bureau_day" UNIQUE("user_id","bureau","pulled_on"),
	CONSTRAINT "credit_report_id_user_unique" UNIQUE("id","user_id")
);
--> statement-breakpoint
CREATE TABLE "credit_tradeline" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"report_id" uuid NOT NULL,
	"creditor" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"opened_on" date,
	"closed_on" date,
	"credit_limit" numeric(19, 4),
	"balance" numeric(19, 4),
	"account_mask" text,
	"account_id" uuid,
	"late_payments" integer DEFAULT 0 NOT NULL,
	"no_limit" boolean DEFAULT false NOT NULL,
	"not_linked" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_report_fk" FOREIGN KEY ("report_id","user_id") REFERENCES "public"."credit_report"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Credit reports the owner's agent reads from a site they're signed in to (decision 0034). Agents
-- read them for their own user only; the proposer role, which writes what the agent records, may
-- record a report (and replace one recorded for the same bureau and day), always as the agent's.
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_bureau_check"
  CHECK ("bureau" IN ('equifax', 'experian', 'transunion'));--> statement-breakpoint
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_by_check"
  CHECK ("recorded_by" IN ('owner', 'agent'));--> statement-breakpoint
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_score_check"
  CHECK ("score" IS NULL OR "score" BETWEEN 250 AND 900);--> statement-breakpoint
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_source_length"
  CHECK (char_length("source") BETWEEN 1 AND 200);--> statement-breakpoint
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_model_length"
  CHECK ("score_model" IS NULL OR char_length("score_model") <= 40);--> statement-breakpoint
ALTER TABLE "credit_report" ADD CONSTRAINT "credit_report_inquiries_array"
  CHECK (jsonb_typeof("inquiries") = 'array' AND jsonb_array_length("inquiries") <= 100);--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_kind_check"
  CHECK ("kind" IN ('card', 'loan', 'mortgage', 'other'));--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_status_check"
  CHECK ("status" IN ('open', 'closed'));--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_creditor_length"
  CHECK (char_length("creditor") BETWEEN 1 AND 100);--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_mask_check"
  CHECK ("account_mask" IS NULL OR "account_mask" ~ '^[0-9]{1,4}$');--> statement-breakpoint
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_late_check"
  CHECK ("late_payments" BETWEEN 0 AND 999);--> statement-breakpoint
CREATE INDEX "credit_tradeline_report" ON "credit_tradeline" ("report_id");--> statement-breakpoint
-- A tradeline ties only to an account of the same user; deleting the account unties it.
ALTER TABLE "credit_tradeline" ADD CONSTRAINT "credit_tradeline_account_user_fk"
  FOREIGN KEY ("account_id", "user_id") REFERENCES "account"("id", "user_id")
  ON DELETE SET NULL ("account_id");--> statement-breakpoint
ALTER TABLE credit_report ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON credit_report USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
ALTER TABLE credit_tradeline ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON credit_tradeline USING (user_id = tidysum_session_user())
  WITH CHECK (user_id = tidysum_session_user());--> statement-breakpoint
GRANT SELECT ON credit_report, credit_tradeline TO tidysum_agent;--> statement-breakpoint
GRANT SELECT,
  INSERT (user_id, bureau, pulled_on, source, score, score_model, inquiries, recorded_by),
  DELETE
  ON credit_report TO tidysum_proposer;--> statement-breakpoint
GRANT SELECT,
  INSERT (user_id, report_id, creditor, kind, status, opened_on, closed_on, credit_limit, balance,
    account_mask, account_id, late_payments, no_limit, not_linked)
  ON credit_tradeline TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY credit_report_agent_insert ON credit_report AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer WITH CHECK (recorded_by = 'agent');--> statement-breakpoint
CREATE POLICY credit_report_agent_delete ON credit_report AS RESTRICTIVE FOR DELETE
  TO tidysum_proposer USING (recorded_by = 'agent');

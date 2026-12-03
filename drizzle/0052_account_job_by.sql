ALTER TABLE "account" ADD COLUMN "job_by" text;--> statement-breakpoint
-- Who wrote an account's job: the owner's agent fills them in by default, and the owner can
-- rewrite any. The jobs written so far were drafted for the owner, so they count as the agent's.
UPDATE "account" SET "job_by" = 'agent' WHERE "job" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_job_by_check"
  CHECK ("job_by" IN ('agent', 'owner') AND "job" IS NOT NULL OR "job_by" IS NULL AND "job" IS NULL);--> statement-breakpoint
-- The agent may write jobs, and nothing else on an account...
GRANT UPDATE ("job", "job_by") ON "account" TO tidysum_proposer;--> statement-breakpoint
-- ...and never over the owner's words: on top of tenant isolation, it may only touch a job that
-- is empty or its own, and only leave one marked as its own.
CREATE POLICY account_job_agent ON "account" AS RESTRICTIVE FOR UPDATE TO tidysum_proposer
  USING ("job_by" IS DISTINCT FROM 'owner')
  WITH CHECK ("job_by" = 'agent');

ALTER TABLE "account" ADD COLUMN "keep" numeric(19, 4);--> statement-breakpoint
-- What to leave in an everyday account kept open on purpose (its bank's fee waiver, the bills
-- drawn from it). It belongs to whoever wrote the account's job, so it needs one.
ALTER TABLE "account" ADD CONSTRAINT "account_keep_check"
  CHECK ("keep" IS NULL OR "keep" >= 0 AND "job" IS NOT NULL);--> statement-breakpoint
-- The agent writes it with the job, under the same rule: never over the owner's.
GRANT UPDATE ("keep") ON "account" TO tidysum_proposer;
--> statement-breakpoint
-- "null clears yours" never worked: the check only let the agent leave a job marked as its own,
-- and a cleared one is marked by nobody. It may now also leave one empty.
DROP POLICY account_job_agent ON "account";--> statement-breakpoint
CREATE POLICY account_job_agent ON "account" AS RESTRICTIVE FOR UPDATE TO tidysum_proposer
  USING ("job_by" IS DISTINCT FROM 'owner')
  WITH CHECK ("job_by" IS DISTINCT FROM 'owner');

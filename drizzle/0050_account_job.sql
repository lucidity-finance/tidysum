ALTER TABLE "account" ADD COLUMN "job" text;--> statement-breakpoint
-- The owner's words for what an account is for: one short line, or nothing.
ALTER TABLE "account" ADD CONSTRAINT "account_job_length" CHECK (char_length("job") between 1 and 200);

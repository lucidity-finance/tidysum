ALTER TABLE "liability" ADD COLUMN "last_statement_issue_date" date;--> statement-breakpoint
ALTER TABLE "liability" ADD COLUMN "last_payment_date" date;--> statement-breakpoint
ALTER TABLE "liability" ADD COLUMN "last_payment_amount" numeric(19, 4);
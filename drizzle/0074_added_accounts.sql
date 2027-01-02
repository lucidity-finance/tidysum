ALTER TABLE "manual_holding" DROP CONSTRAINT "manual_holding_user_name_unique";--> statement-breakpoint
ALTER TABLE "manual_holding" ALTER COLUMN "asset_class" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "account" ADD COLUMN "apy" numeric(7, 4);--> statement-breakpoint
ALTER TABLE "manual_holding" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "manual_holding" ADD COLUMN "ticker" text;--> statement-breakpoint
ALTER TABLE "manual_holding" ADD CONSTRAINT "manual_holding_account_fk" FOREIGN KEY ("account_id","user_id") REFERENCES "public"."account"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_holding" ADD CONSTRAINT "manual_holding_account_name_unique" UNIQUE NULLS NOT DISTINCT("user_id","account_id","name");
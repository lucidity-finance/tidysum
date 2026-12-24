-- The owner's agent may revise or withdraw an action it suggested, while the action still waits
-- for the owner: its words, what it does, what it's worth, and taking it back. Never the owner's
-- own actions, Tidysum's drafts, or anything already approved or decided, and it can never
-- approve one. Tenant isolation still applies on top.
GRANT UPDATE ("state", "decided_at", "steps", "category", "expected_annual_value", "validation",
  "policy_version_id") ON "proposal" TO tidysum_proposer;--> statement-breakpoint
GRANT DELETE ON "proposal_action" TO tidysum_proposer;--> statement-breakpoint
DROP POLICY proposal_reword_agent ON "proposal";--> statement-breakpoint
CREATE POLICY proposal_revise_agent ON "proposal" AS RESTRICTIVE FOR UPDATE TO tidysum_proposer
  USING ("state" IN ('proposed', 'blocked') AND "source" LIKE 'mcp:%')
  WITH CHECK ("source" LIKE 'mcp:%' AND (
    "state" IN ('proposed', 'blocked')
    OR ("state" = 'dismissed' AND "decided_at" IS NOT NULL)));--> statement-breakpoint
-- What an action does changes only while it waits, by the same rule.
CREATE POLICY proposal_action_add_agent ON "proposal_action" AS RESTRICTIVE FOR INSERT
  TO tidysum_proposer
  WITH CHECK (EXISTS (SELECT 1 FROM "proposal" p WHERE p."id" = "proposal_id"
    AND p."state" IN ('proposed', 'blocked') AND p."source" LIKE 'mcp:%'));--> statement-breakpoint
CREATE POLICY proposal_action_drop_agent ON "proposal_action" AS RESTRICTIVE FOR DELETE
  TO tidysum_proposer
  USING (EXISTS (SELECT 1 FROM "proposal" p WHERE p."id" = "proposal_id"
    AND p."state" IN ('proposed', 'blocked') AND p."source" LIKE 'mcp:%'));

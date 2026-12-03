-- The owner's agent may reword an action it suggested (its title and rationale, nothing else)
-- while the action still waits for the owner: never the owner's own actions, Tidysum's drafts,
-- or anything already approved or dismissed. Tenant isolation still applies on top.
GRANT UPDATE ("title", "rationale") ON "proposal" TO tidysum_proposer;--> statement-breakpoint
CREATE POLICY proposal_reword_agent ON "proposal" AS RESTRICTIVE FOR UPDATE TO tidysum_proposer
  USING ("state" IN ('proposed', 'blocked') AND "source" LIKE 'mcp:%')
  WITH CHECK ("state" IN ('proposed', 'blocked') AND "source" LIKE 'mcp:%');

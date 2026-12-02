-- The owner's agent puts their actions in order on its daily run (decision 0006, item 10), so
-- the proposer role, which writes everything an agent sends, may set places in action_order,
-- for its own user only (the table's tenant_isolation policy). It can't touch proposals.
GRANT SELECT (user_id, key), INSERT (user_id, key, position, set_at), UPDATE (position, set_at)
  ON action_order TO tidysum_proposer;

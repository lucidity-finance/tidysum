-- An approved action still waiting for its day or for calm markets was marked confirmed when its
-- finding went away, even on a sync that briefly missed a holding: Done said it took effect
-- though nobody had carried it out. Such an action now stays approved until the finding has
-- been gone a day, then is withdrawn (src/actions/actions.ts). One confirmed that way earlier,
-- with no step done and never marked done, is withdrawn now, with an audit row saying why.
WITH stray AS (
  SELECT p.id, p.user_id
    FROM proposal p
   WHERE p.state = 'confirmed'
     AND (p.wait_for IS NOT NULL OR p.not_before > (p.decided_at AT TIME ZONE 'UTC')::date)
     AND NOT EXISTS (
       SELECT 1 FROM audit_event e
        WHERE e.proposal_id = p.id
          AND e.event IN ('proposal.done', 'action.step_done', 'action.finished'))
), logged AS (
  INSERT INTO audit_event (user_id, actor, event, proposal_id, data)
  SELECT user_id, 'tidysum', 'proposal.withdrawn', id,
         jsonb_build_object(
           'was', 'confirmed',
           'note', 'it was never carried out',
           'why', 'It was still waiting when its finding went away, so it never took effect.')
    FROM stray
  RETURNING proposal_id
)
UPDATE proposal p
   SET state = 'dismissed'
  FROM logged
 WHERE p.id = logged.proposal_id;
--> statement-breakpoint
-- Finished actions read the finding's numbers as they were when done, from its audit rows.
CREATE INDEX IF NOT EXISTS audit_event_finding_key
  ON audit_event (user_id, (data ->> 'key'), at)
  WHERE event IN ('misallocation.found', 'misallocation.changed', 'misallocation.reopened');

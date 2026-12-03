-- Until 2026-12-03 an action still waiting for the owner's decision was marked confirmed when its
-- finding went away, so Done showed things the owner never approved or did (a card suggested for
-- a few hours while one they already had was counted as new, then taken off). An action is only
-- confirmed after the owner approved it or marked it done; any other confirmed one is withdrawn
-- now, as the fixed code withdraws it, with an audit row saying why.
WITH stray AS (
  SELECT p.id, p.user_id
    FROM proposal p
   WHERE p.state = 'confirmed'
     AND NOT EXISTS (
       SELECT 1 FROM audit_event e
        WHERE e.proposal_id = p.id AND e.event IN ('proposal.approved', 'proposal.done'))
), logged AS (
  INSERT INTO audit_event (user_id, actor, event, proposal_id, data)
  SELECT user_id, 'tidysum', 'proposal.withdrawn', id,
         jsonb_build_object(
           'was', 'confirmed',
           'why', 'It was never approved, so it wasn''t something you did.')
    FROM stray
  RETURNING proposal_id
)
UPDATE proposal p
   SET state = 'dismissed'
  FROM logged
 WHERE p.id = logged.proposal_id;

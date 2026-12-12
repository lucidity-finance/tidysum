-- A 401(k) rate action was confirmed when the plan's recorded percent changed, though it changed
-- to something else (the record corrected after a stale year-to-date): Done said a change was made
-- that nobody made. A rate change now counts as acted on only once the percent reaches what it
-- asked for (src/misallocation/ledger.ts). A raise confirmed that way earlier is withdrawn now,
-- with an audit row: nobody carried it out or checked it, and the plan's recorded percent still
-- falls short of the percent it was approved to set (from its draft, else its title).
WITH rate AS (
  SELECT p.id, p.user_id, m.id AS misallocation_id, m.key,
         coalesce(p.drafted_from -> 'inputs' ->> 'new_percent',
                  substring(p.title from 'contributions to ([0-9]+(?:\.[0-9]+)?)%')) AS target,
         (w.facts -> 'contributions' -> 'base' ->> 'pretax') AS pretax,
         coalesce(w.facts -> 'contributions' -> 'base' ->> 'roth', '0') AS roth
    FROM proposal p
    JOIN misallocation m ON m.user_id = p.user_id AND m.key = p.finding_key
    JOIN workplace_plan w ON w.user_id = p.user_id AND w.account_id = m.account_ids[1]
   WHERE p.state = 'confirmed'
     AND m.detector = 'retirement_rate'
     AND p.finding_key LIKE '%:raise'
     AND NOT EXISTS (
       SELECT 1 FROM audit_event e
        WHERE e.proposal_id = p.id
          AND (e.event IN ('proposal.done', 'action.step_done', 'action.finished',
                           'action.owner_did')
               OR (e.event = 'proposal.confirmed' AND e.data ? 'by_follow_up')))
), stray AS (
  SELECT * FROM rate
   WHERE target ~ '^[0-9]+(\.[0-9]+)?$'
     AND pretax ~ '^[0-9]+(\.[0-9]+)?$'
     AND roth ~ '^[0-9]+(\.[0-9]+)?$'
     AND pretax::numeric + roth::numeric < target::numeric
), logged AS (
  INSERT INTO audit_event (user_id, actor, event, proposal_id, data)
  SELECT user_id, 'tidysum', 'proposal.withdrawn', id,
         jsonb_build_object(
           'misallocation_id', misallocation_id,
           'finding_key', key,
           'was', 'confirmed',
           'note', 'it was never carried out',
           'why', 'The plan''s recorded percent changed to another one, so this change was never made.')
    FROM stray
  RETURNING proposal_id
)
UPDATE proposal p
   SET state = 'dismissed', decided_at = now()
  FROM logged
 WHERE p.id = logged.proposal_id;

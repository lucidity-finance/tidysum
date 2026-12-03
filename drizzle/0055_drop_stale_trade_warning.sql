-- Proposals used to warn that trades could only run in the Robinhood agentic account. Since
-- decision 0005 item 7 the owner's agent fills in any broker's order and the owner presses
-- Submit, so the warning was wrong; drop it from the stored verdicts the Actions page shows.
-- The audit log keeps the original verdicts.
update proposal
   set validation = jsonb_set(
         validation,
         '{warnings}',
         coalesce(
           (select jsonb_agg(w order by i)
              from jsonb_array_elements(validation -> 'warnings') with ordinality as t(w, i)
             where w #>> '{}' not like '%trades can only execute in the Robinhood agentic account%'),
           '[]'::jsonb))
 where jsonb_typeof(validation -> 'warnings') = 'array'
   and (validation -> 'warnings')::text like '%trades can only execute in the Robinhood agentic account%';

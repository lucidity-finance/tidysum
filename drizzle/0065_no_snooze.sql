-- "Not now" is gone from the Actions page (owner, 2026-12-11): an action the owner isn't ready for
-- just stays in the list, and "No thanks" is the clear no. Actions set aside with "Not now" come
-- back to the list now instead of staying hidden until their week runs out.
UPDATE proposal SET snoozed_until = NULL
 WHERE snoozed_until IS NOT NULL AND state IN ('proposed', 'blocked');

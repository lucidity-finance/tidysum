-- An agent writes down what the owner decided (decision 0046): one dated line at the end of "What
-- I decided" in the owner's instructions. Agents can't write financial_plan: this function is the
-- only way in, and all it can do is add a line, so nothing the owner wrote is ever changed or lost.
-- It keeps to the session's own user, as row-level security does, and says whether it was new: a
-- decision the newest line already holds isn't added twice. pg_temp comes last in its search path,
-- so nothing a session made for itself can stand in for what it calls.
CREATE FUNCTION tidysum_add_decision(decision text, decided_on date, decided_by text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  owner_id uuid := public.tidysum_session_user();
  said text := btrim(regexp_replace(decision, '\s+', ' ', 'g'));
  added text;
  old text;
  lines text[];
  kept text[];
  head int;
  stop int;
  newest text;
BEGIN
  IF owner_id IS NULL THEN RAISE EXCEPTION 'no user in this session'; END IF;
  IF said IS NULL OR said = '' OR length(said) > 1000 THEN
    RAISE EXCEPTION 'a decision is 1 to 1000 characters';
  END IF;
  IF decided_by IS NULL OR decided_by NOT LIKE 'mcp:%' THEN
    RAISE EXCEPTION 'an agent signs as mcp:<client>';
  END IF;
  added := '- ' || to_char(decided_on, 'YYYY-MM-DD') || ': ' || said;
  INSERT INTO public.financial_plan (user_id, markdown)
    VALUES (owner_id, '## What I decided' || E'\n\n' || added) ON CONFLICT (user_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT markdown INTO old FROM public.financial_plan WHERE user_id = owner_id FOR UPDATE;
    lines := string_to_array(old, E'\n');
    SELECT min(i) INTO head FROM generate_subscripts(lines, 1) i
      WHERE lower(btrim(lines[i])) = '## what i decided';
    IF head IS NULL THEN
      old := rtrim(old, E' \n') || E'\n\n## What I decided\n\n' || added;
    ELSE
      -- The section ends at the next heading of the same or a higher level, or with the text.
      SELECT coalesce(min(i), array_length(lines, 1) + 1) INTO stop
        FROM generate_subscripts(lines, 1) i WHERE i > head AND lines[i] ~ '^#{1,2} ';
      SELECT substring(btrim(lines[i]) FROM '^- \d{4}-\d{2}-\d{2}: (.*)$') INTO newest
        FROM generate_subscripts(lines, 1) i
        WHERE i > head AND i < stop AND btrim(lines[i]) ~ '^- \d{4}-\d{2}-\d{2}: '
        ORDER BY i DESC LIMIT 1;
      IF newest = said THEN RETURN false; END IF;
      kept := lines[1:stop - 1];
      WHILE array_length(kept, 1) > head AND btrim(kept[array_length(kept, 1)]) = '' LOOP
        kept := kept[1:array_length(kept, 1) - 1];
      END LOOP;
      IF array_length(kept, 1) = head THEN kept := kept || ''::text; END IF;
      kept := kept || added;
      IF stop <= array_length(lines, 1) THEN kept := kept || ''::text || lines[stop:]; END IF;
      old := array_to_string(kept, E'\n');
    END IF;
    -- As long as the Agent page lets them be saved (MAX_INSTRUCTIONS_LENGTH).
    IF length(old) > 100000 THEN RAISE EXCEPTION 'the instructions are full'; END IF;
    UPDATE public.financial_plan SET markdown = old, updated_at = now() WHERE user_id = owner_id;
  END IF;
  INSERT INTO public.audit_event (user_id, actor, event, proposal_id, data)
    VALUES (owner_id, decided_by, 'instructions.decision', NULL,
      jsonb_build_object('text', said, 'on', to_char(decided_on, 'YYYY-MM-DD')));
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tidysum_add_decision(text, date, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tidysum_add_decision(text, date, text) TO tidysum_proposer;
--> statement-breakpoint
-- Reminders and what was said on an action are read from the audit log each time a page opens, and
-- reminders every minute.
CREATE INDEX audit_event_user_event ON audit_event (user_id, event, id);
--> statement-breakpoint
CREATE INDEX audit_event_proposal ON audit_event (proposal_id, event, id) WHERE proposal_id IS NOT NULL;

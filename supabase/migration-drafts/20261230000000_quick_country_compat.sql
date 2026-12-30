-- Only Quick group reservations are affected. Leave the shared validator
-- and the single-source engine untouched. Mixed groups can keep a country
-- lookup that the installed recovery schema cannot store, without a claim.
BEGIN;
DO $quick_compat$
DECLARE
  original text := pg_get_functiondef('public.begin_quick_group(uuid,uuid,uuid,text,jsonb,jsonb,jsonb)'::regprocedure);
  anchor constant text := $old$    -- Older recovery schemas do not yet allow every supported country.$old$;
  addition constant text := $new$    -- Keep an unsupported AU/CA lookup as a literal, never as another country.
    -- The check with an empty lookup only verifies the rest of the envelope.
    -- If the installed validator accepts this exact payload, run it normally.
    IF input_body #>> '{foreignLookup,jurisdiction}' IN ('AU','CA')
       AND input_body #>> '{foreignLookup,kind}' IN ('case','statute')
       AND input_body #> '{foreignLookup,enabled}' = 'true'::jsonb
       AND input_body #>> '{foreignLookup,rawInput}' = part->>'text'
       AND NOT public._citation_recovery_valid(input_body,'input') THEN
      IF public._citation_recovery_valid(jsonb_set(input_body,'{foreignLookup}','null'::jsonb),'input') THEN
        input_body := 'null'::jsonb;
      END IF;
    END IF;
$new$;
BEGIN
  IF strpos(original, addition) > 0 THEN RETURN; END IF;
  IF array_length(string_to_array(original,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Quick group reservation definition has changed';
  END IF;
  EXECUTE replace(original,anchor,addition || anchor);
END;
$quick_compat$;
COMMIT;

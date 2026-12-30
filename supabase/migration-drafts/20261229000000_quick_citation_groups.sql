-- Staged only. Requires citation_history_owner_request_unique, the existing
-- 24h recovery contract and open-ended passes. No existing RPC is replaced.
BEGIN;

-- Fail before changing the schema if this environment predates recovery,
-- per-owner request identity, or the usage ledger's current signatures.
DO $preflight$
BEGIN
  IF to_regprocedure('public._require_usage_service()') IS NULL
    OR to_regprocedure('public._citation_recovery_valid(jsonb,text)') IS NULL
    OR to_regprocedure('public._citation_execution_fingerprint(jsonb)') IS NULL
    OR to_regprocedure('public.begin_citation_request(uuid,text,text,text,text,jsonb)') IS NULL
    OR to_regprocedure('public.finish_citation_request(uuid,text,uuid,text,text,jsonb)') IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='public.citation_history'::regclass
        AND conname='citation_history_owner_request_unique' AND contype='u'
    ) THEN
    RAISE EXCEPTION 'Quick citations require the existing recovery, history and usage contracts';
  END IF;
END;
$preflight$;

-- One bounded, content-free sliding window per account. This gate is
-- independent of the citation ledger: a proposal never debits a source.
CREATE TABLE public.quick_suggestion_limits (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  hits timestamptz[] NOT NULL CHECK (cardinality(hits) BETWEEN 1 AND 6)
);
ALTER TABLE public.quick_suggestion_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.quick_suggestion_limits FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.allow_quick_suggestion(_user_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  ts timestamptz;
  recent timestamptz[];
BEGIN
  PERFORM public._require_usage_service();
  PERFORM 1 FROM public.profiles WHERE id=_user_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  ts := clock_timestamp();
  SELECT coalesce(array_agg(hit),ARRAY[]::timestamptz[]) INTO recent
    FROM public.quick_suggestion_limits l CROSS JOIN LATERAL unnest(l.hits) hit
    WHERE l.user_id=_user_id AND hit > ts - interval '60 seconds';
  IF cardinality(recent) >= 6 THEN RETURN false; END IF;
  INSERT INTO public.quick_suggestion_limits(user_id,hits) VALUES (_user_id,array_append(recent,ts))
    ON CONFLICT (user_id) DO UPDATE SET hits=EXCLUDED.hits;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.allow_quick_suggestion(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.allow_quick_suggestion(uuid) TO service_role;

-- This is the authoritative item ledger. It carries no provider payloads,
-- auth tokens or attempt tokens. Raw input itself belongs to citation_history.
CREATE TABLE public.quick_citation_groups (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  group_id uuid NOT NULL,
  history_id uuid UNIQUE REFERENCES public.citation_history(id) ON DELETE SET NULL,
  manifest_hash bytea NOT NULL,
  plan jsonb, -- validated, approved inputs only, cleared with history
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 100),
  PRIMARY KEY (user_id, group_id)
);
ALTER TABLE public.quick_citation_groups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.quick_citation_groups FROM PUBLIC, anon, authenticated, service_role;

-- A user/project history deletion erases text and results here, too. Keep only
-- the tombstone and request ids so in-flight refunds can settle and a replay
-- can never recreate a deleted history entry or charge the same group again.
CREATE FUNCTION public._scrub_quick_group() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.history_id IS NULL THEN
    NEW.plan := NULL;
    SELECT jsonb_agg(e.item - 'text' - 'result' ORDER BY e.n)
      INTO NEW.items FROM jsonb_array_elements(NEW.items) WITH ORDINALITY e(item,n);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public._scrub_quick_group() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER scrub_quick_group BEFORE UPDATE ON public.quick_citation_groups
  FOR EACH ROW EXECUTE FUNCTION public._scrub_quick_group();

-- Keep raw source text literal in marked citation output (segments.ts).
CREATE FUNCTION public._quick_literal(_text text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public AS $$
  SELECT regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    _text, '[\\](?=[\\*#^])', '\\\\', 'g'),
    '[*](?=[*])|(?<=[*])[*]', '\\*', 'g'),
    '#(?=#)|(?<=#)#', '\\#', 'g'),
    '[\^](?=[\^])|(?<=[\^])[\^]', '\\^', 'g');
$$;
REVOKE ALL ON FUNCTION public._quick_literal(text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public._quick_group_view(_user_id uuid, _group_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  g record;
  i jsonb;
  display text;
  item_status text;
  previous_status text;
  visible_items jsonb := '[]';
  full_text text := '';
  charged integer := 0;
  reserved integer := 0;
BEGIN
  PERFORM public._require_usage_service();
  SELECT q.items, q.plan, h.raw_input, h.project_id INTO g
    FROM public.quick_citation_groups q JOIN public.citation_history h
      ON h.id = q.history_id AND h.user_id = q.user_id
    WHERE q.user_id = _user_id AND q.group_id = _group_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','GROUP_NOT_FOUND'); END IF;

  FOR i IN SELECT value FROM jsonb_array_elements(g.items) LOOP
    item_status := i->>'status';
    IF item_status = 'preserved' AND i->>'kind' = 'ibid' AND previous_status = 'succeeded' THEN
      item_status := 'linked';
    END IF;
    IF item_status = 'succeeded' THEN
      display := i->>'result';
      -- Avoid a trailing sentence stop before the separator. Preserve a
      -- pinpoint abbreviation, a final reference and every unresolved input.
      IF (i->>'index')::integer + 1 < jsonb_array_length(g.items)
         AND display ~ '([0-9)]|[א-ת]{2,}|[a-zA-Z]{4,}|[]])\.$' THEN
        display := left(display,-1);
      END IF;
      charged := charged + (i->>'units')::integer;
    ELSE
      display := public._quick_literal(i->>'text') || CASE
        WHEN item_status = 'linked' THEN ''
        WHEN item_status = 'pending' THEN ' [בעיבוד]'
        WHEN item_status = 'unknown' THEN ' [ממתין לבירור]'
        WHEN item_status = 'failed' THEN ' [לא הושלם]'
        WHEN i->>'kind' IN ('ibid','supra') THEN ' [חסר הקשר להפניה]'
        ELSE ' [נשמר ללא עיבוד]' END;
      IF item_status IN ('pending','unknown') THEN
        reserved := reserved + (i->>'units')::integer;
      END IF;
    END IF;
    full_text := concat_ws('; ', nullif(full_text,''), display);
    visible_items := visible_items || jsonb_build_array((i - 'units' - 'result' - 'startBy' - 'started') || jsonb_build_object(
      'status',item_status, 'output',display, 'charged',CASE WHEN item_status='succeeded' THEN (i->>'units')::integer ELSE 0 END));
    previous_status := item_status;
  END LOOP;
  RETURN jsonb_build_object('ok',true,'groupId',_group_id,'projectId',g.project_id,
    'raw',g.raw_input,'output',full_text,'charged',charged,'reserved',reserved,
    'items',visible_items,'plan',g.plan,'claims','[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public._quick_group_view(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Both mutation paths use a single rendering for history, chat and clipboard.
CREATE FUNCTION public._save_quick_group(_user_id uuid, _group_id uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE receipt jsonb;
BEGIN
  receipt := public._quick_group_view(_user_id,_group_id);
  IF (receipt->>'ok')::boolean THEN
    UPDATE public.citation_history h SET formatted_output = receipt->>'output'
      FROM public.quick_citation_groups g WHERE g.user_id = _user_id AND g.group_id = _group_id
        AND h.id = g.history_id AND h.user_id = _user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Group history unavailable'; END IF;
  END IF;
  RETURN receipt;
END;
$$;
REVOKE ALL ON FUNCTION public._save_quick_group(uuid,uuid) FROM PUBLIC, anon, authenticated;

-- The service supplies the approved group plus an immutable array of recovery
-- inputs, one per position. JSON null means preserve without a provider/debit.
-- Explicit retry names the exact failed attempt(s), never just a position.
CREATE FUNCTION public.begin_quick_group(
  _user_id uuid, _group_id uuid, _project_id uuid, _raw text, _parts jsonb,
  _plan jsonb, _retry jsonb DEFAULT '[]'::jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  g public.quick_citation_groups;
  digest bytea;
  existing boolean;
  pos integer;
  part jsonb;
  input_body jsonb;
  item jsonb;
  parent_id text;
  new_id text;
  claim jsonb;
  claims jsonb := '[]';
  new_items jsonb := '[]';
  history_id uuid;
BEGIN
  PERFORM public._require_usage_service();
  IF _user_id IS NULL OR _group_id IS NULL OR coalesce(octet_length(btrim(_raw)),0) NOT BETWEEN 1 AND 131072
     OR jsonb_typeof(_parts) IS DISTINCT FROM 'array' OR jsonb_typeof(_plan) IS DISTINCT FROM 'array'
     OR jsonb_typeof(_retry) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('ok',false,'error','INVALID_GROUP');
  END IF;
  IF jsonb_array_length(_parts) NOT BETWEEN 1 AND 100 OR jsonb_array_length(_parts) <> jsonb_array_length(_plan)
     OR jsonb_array_length(_retry) > jsonb_array_length(_parts)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(_retry) r WHERE jsonb_typeof(r.value) <> 'string') THEN
    RETURN jsonb_build_object('ok',false,'error','INVALID_GROUP');
  END IF;

  -- Same profile-first lock as ordinary requests, passes, window and refunds.
  PERFORM 1 FROM public.profiles WHERE id=_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','PROFILE_NOT_FOUND'); END IF;
  IF _project_id IS NOT NULL THEN
    PERFORM 1 FROM public.projects WHERE id=_project_id AND user_id=_user_id FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','PROJECT_NOT_FOUND'); END IF;
  END IF;
  PERFORM 1 FROM public.citation_history h JOIN public.quick_citation_groups q ON q.history_id=h.id
    WHERE q.user_id=_user_id AND q.group_id=_group_id FOR UPDATE OF h;
  SELECT * INTO g FROM public.quick_citation_groups WHERE user_id=_user_id AND group_id=_group_id FOR UPDATE;
  existing := FOUND;
  digest := sha256(convert_to(jsonb_build_array(_project_id,_raw,_parts,_plan)::text,'UTF8'));
  IF existing THEN
    IF g.history_id IS NULL THEN RETURN jsonb_build_object('ok',false,'error','GROUP_NOT_FOUND'); END IF;
    IF g.manifest_hash <> digest THEN RETURN jsonb_build_object('ok',false,'error','GROUP_CONFLICT'); END IF;
    IF _retry = '[]'::jsonb THEN RETURN public.get_quick_group(_user_id,_group_id); END IF;
  ELSIF _retry <> '[]'::jsonb THEN
    RETURN jsonb_build_object('ok',false,'error','GROUP_NOT_FOUND');
  END IF;

  FOR pos IN 0..jsonb_array_length(_parts)-1 LOOP
    part := _parts->pos;
    input_body := _plan->pos;
    IF jsonb_typeof(part->'text') IS DISTINCT FROM 'string' OR length(btrim(part->>'text')) = 0
       OR coalesce(part->>'kind','') NOT IN ('source','ibid','supra','unknown')
       OR (input_body <> 'null'::jsonb AND (part->>'kind'<>'source' OR input_body->>'rawInput' IS DISTINCT FROM part->>'text'
           OR input_body->>'batchId' IS NOT NULL)) THEN
      claim := jsonb_build_object('error','INVALID_GROUP');
      RAISE SQLSTATE 'QG001';
    END IF;
    IF existing THEN
      item := g.items->pos;
      parent_id := item->>'requestId';
      -- A lost acknowledgement, stale button or competing tab is read-only.
      IF item->>'status' <> 'failed' OR parent_id IS NULL OR NOT (_retry ? parent_id) THEN
        new_items := new_items || jsonb_build_array(item);
        CONTINUE;
      END IF;
    ELSE
      item := jsonb_build_object('index',pos,'kind',part->>'kind','text',part->>'text',
        'requestId',NULL,'status','preserved','units',0);
    END IF;
    -- Older recovery schemas do not yet allow every supported country. If
    -- this exact enum is the only mismatch, preserve the original item free.
    -- Never dispatch a rewritten jurisdiction or ignore other invalid fields.
    IF input_body #>> '{foreignLookup,jurisdiction}' IN ('SG','NZ','IE','DE','ES')
       AND NOT public._citation_recovery_valid(input_body,'input') THEN
      IF public._citation_recovery_valid(jsonb_set(input_body,'{foreignLookup,jurisdiction}','"OTHER"'::jsonb),'input') THEN
        input_body := 'null'::jsonb;
      END IF;
    END IF;
    IF input_body <> 'null'::jsonb THEN
      new_id := 'quick-item:' || gen_random_uuid()::text;
      claim := public.begin_citation_request(_user_id,new_id,
        public._citation_execution_fingerprint(input_body),NULL,parent_id,input_body);
      IF (claim->>'execute')::boolean IS NOT TRUE OR (claim->>'ok')::boolean IS NOT TRUE THEN
        RAISE SQLSTATE 'QG001';
      END IF;
      item := item || jsonb_build_object('requestId',new_id,'status','pending',
        'started',false,'startBy',clock_timestamp()+interval '120 seconds',
        'units',CASE WHEN (claim->>'admin')::boolean THEN 0 ELSE 1 END);
      claims := claims || jsonb_build_array(jsonb_build_object(
        'index',pos,'requestId',new_id,'attemptToken',claim->>'attempt_token'));
    END IF;
    new_items := new_items || jsonb_build_array(item);
  END LOOP;

  IF existing THEN
    IF claims = '[]'::jsonb THEN RETURN public.get_quick_group(_user_id,_group_id); END IF;
    UPDATE public.quick_citation_groups SET items=new_items WHERE user_id=_user_id AND group_id=_group_id;
  ELSE
    -- Fail closed on an identity collision, never upsert over a client row.
    INSERT INTO public.citation_history(user_id,project_id,raw_input,formatted_output,source_type,citation_request_id)
      VALUES(_user_id,_project_id,_raw,'','אזכור מהיר מרובה','quick-group:'||_group_id::text)
      RETURNING id INTO history_id;
    INSERT INTO public.quick_citation_groups(user_id,group_id,history_id,manifest_hash,plan,items)
      VALUES(_user_id,_group_id,history_id,digest,_plan,new_items);
  END IF;
  RETURN public._save_quick_group(_user_id,_group_id) || jsonb_build_object('claims',claims);
EXCEPTION WHEN SQLSTATE 'QG001' THEN
  -- The exception block rolls back *all* earlier reservations on any rejection.
  RETURN jsonb_build_object('ok',false,'error',coalesce(claim->>'error','GROUP_CLAIM_CONFLICT'));
END;
$$;

CREATE FUNCTION public.finish_quick_item(
  _user_id uuid, _group_id uuid, _request_id text, _attempt_token uuid,
  _status text, _output text, _recovery_result jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  g public.quick_citation_groups;
  item jsonb;
  outcome jsonb;
  next_status text := _status;
BEGIN
  PERFORM public._require_usage_service();
  IF coalesce(_status,'') NOT IN ('succeeded','failed','unknown')
     OR (_status='succeeded' AND (coalesce(btrim(_output),'')='' OR _recovery_result->>'content' IS DISTINCT FROM _output))
     OR (_status<>'succeeded' AND (_output IS NOT NULL OR _recovery_result IS NOT NULL)) THEN
    RETURN jsonb_build_object('ok',false,'error','INVALID_OUTCOME');
  END IF;
  PERFORM 1 FROM public.profiles WHERE id=_user_id FOR UPDATE;
  PERFORM 1 FROM public.citation_history h JOIN public.quick_citation_groups q ON q.history_id=h.id
    WHERE q.user_id=_user_id AND q.group_id=_group_id FOR UPDATE OF h;
  SELECT * INTO g FROM public.quick_citation_groups WHERE user_id=_user_id AND group_id=_group_id FOR UPDATE;
  SELECT value INTO item FROM jsonb_array_elements(g.items) WHERE value->>'requestId'=_request_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','ITEM_NOT_FOUND'); END IF;

  -- Stale, never-dispatched work may be released but cannot count as delivered.
  IF _status <> 'failed' AND (item->>'started')::boolean IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'error','DISPATCH_REQUIRED');
  END IF;
  -- The existing RPC checks token, immutable result, ancestry and refund bucket.
  outcome := public.finish_citation_request(_user_id,_request_id,_attempt_token,_status,'quick_group_'||_status,_recovery_result);
  IF (outcome->>'ok')::boolean IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'error',outcome->>'error');
  END IF;
  IF item->>'status'<>'pending' THEN RETURN public._quick_group_view(_user_id,_group_id); END IF;
  IF _status='failed' AND (item->>'units')::integer > 0 AND (outcome->>'refunded')::boolean IS NOT TRUE THEN
    -- A change of billing period can require review. Never permit another
    -- charge when release of the original paid unit has not been confirmed.
    next_status := 'unknown';
  END IF;
  item := item || jsonb_build_object('status',next_status,'result',_output);
  UPDATE public.quick_citation_groups
    SET items=jsonb_set(items,ARRAY[item->>'index'],item)
    WHERE user_id=_user_id AND group_id=_group_id;
  RETURN public._save_quick_group(_user_id,_group_id);
END;
$$;

-- Only a fresh, affirmative reply authorizes one invocation. A lost reply
-- never hands out the permit twice. No lease may restart dispatched work.
CREATE FUNCTION public.start_quick_item(
  _user_id uuid, _group_id uuid, _request_id text, _attempt_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  g public.quick_citation_groups;
  item jsonb;
BEGIN
  PERFORM public._require_usage_service();
  PERFORM 1 FROM public.profiles WHERE id=_user_id FOR UPDATE;
  PERFORM 1 FROM public.citation_history h JOIN public.quick_citation_groups q ON q.history_id=h.id
    WHERE q.user_id=_user_id AND q.group_id=_group_id FOR UPDATE OF h;
  SELECT * INTO g FROM public.quick_citation_groups WHERE user_id=_user_id AND group_id=_group_id FOR UPDATE;
  SELECT value INTO item FROM jsonb_array_elements(g.items) WHERE value->>'requestId'=_request_id;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.citation_usage_requests
       WHERE user_id=_user_id AND request_id=_request_id AND attempt_token=_attempt_token) THEN
    RETURN jsonb_build_object('ok',false,'error','INVALID_DISPATCH');
  END IF;
  IF item->>'status'<>'pending' OR (item->>'started')::boolean IS NOT FALSE THEN
    RETURN jsonb_build_object('ok',true,'execute',false);
  END IF;
  IF g.history_id IS NULL OR clock_timestamp() >= (item->>'startBy')::timestamptz THEN
    PERFORM public.finish_quick_item(_user_id,_group_id,_request_id,_attempt_token,'failed',NULL,NULL);
    RETURN jsonb_build_object('ok',true,'execute',false);
  END IF;
  UPDATE public.quick_citation_groups
    SET items=jsonb_set(items,ARRAY[item->>'index','started'],'true'::jsonb)
    WHERE user_id=_user_id AND group_id=_group_id;
  RETURN jsonb_build_object('ok',true,'execute',true);
END;
$$;

-- A crashed worker can leave a reserved queue. On recovery, return only
-- untouched slots to their original bucket. The profile lock serializes this
-- check with the start handshake. Never refund a started or ambiguous slot.
CREATE FUNCTION public.get_quick_group(_user_id uuid, _group_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  unstarted record;
BEGIN
  PERFORM public._require_usage_service();
  PERFORM 1 FROM public.profiles WHERE id=_user_id FOR UPDATE;
  FOR unstarted IN
    SELECT u.request_id,u.attempt_token FROM public.quick_citation_groups q
    CROSS JOIN LATERAL jsonb_array_elements(q.items) item
    JOIN public.citation_usage_requests u
      ON u.user_id=q.user_id AND u.request_id=(item->>'requestId')
    WHERE q.user_id=_user_id AND q.group_id=_group_id AND u.state='in_progress'
      AND item->>'status'='pending' AND item->>'started'='false'
      AND (q.history_id IS NULL OR clock_timestamp() >= (item->>'startBy')::timestamptz)
  LOOP
    PERFORM public.finish_quick_item(_user_id,_group_id,unstarted.request_id,
      unstarted.attempt_token,'failed',NULL,NULL);
  END LOOP;
  RETURN public._quick_group_view(_user_id,_group_id);
END;
$$;

REVOKE ALL ON FUNCTION public.get_quick_group(uuid,uuid),
  public.start_quick_item(uuid,uuid,text,uuid),
  public.begin_quick_group(uuid,uuid,uuid,text,jsonb,jsonb,jsonb),
  public.finish_quick_item(uuid,uuid,text,uuid,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_quick_group(uuid,uuid),
  public.start_quick_item(uuid,uuid,text,uuid),
  public.begin_quick_group(uuid,uuid,uuid,text,jsonb,jsonb,jsonb),
  public.finish_quick_item(uuid,uuid,text,uuid,text,text,jsonb)
  TO service_role;
COMMIT;

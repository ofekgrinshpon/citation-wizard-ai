-- Staged release. New checkout and callback routing are gated off by default.
BEGIN;
DO $guard$ BEGIN
  IF md5(pg_get_functiondef(to_regprocedure('public._citation_trial_limited(profiles)'))) IS DISTINCT FROM '7148b4585a49001119e58a0122b593d8' THEN RAISE EXCEPTION 'Function drift: _citation_trial_limited'; END IF;
  IF md5(pg_get_functiondef(to_regprocedure('public.begin_citation_request(uuid,text,text,text,text,jsonb)'))) IS DISTINCT FROM 'e363b3878a21f780accfc8267c7e6d88' THEN RAISE EXCEPTION 'Function drift: begin_citation_request'; END IF;
  IF md5(pg_get_functiondef(to_regprocedure('public.create_citation_pass_order(uuid,text)'))) IS DISTINCT FROM 'e0a0d909ebc0d8da9d386fed7bee10b4' THEN RAISE EXCEPTION 'Function drift: create_citation_pass_order'; END IF;
  IF md5(pg_get_functiondef(to_regprocedure('public.get_citation_pass_status()'))) IS DISTINCT FROM '19a20a3e9cb957cf41b002797574b6f4' THEN RAISE EXCEPTION 'Function drift: get_citation_pass_status'; END IF;
  IF md5(pg_get_functiondef(to_regprocedure('public.settle_citation_pass_order(text,text,text,integer,text,integer,integer)'))) IS DISTINCT FROM 'c00320c1b73dfc931bf937783e4f24ba' THEN RAISE EXCEPTION 'Function drift: settle_citation_pass_order'; END IF;
  IF md5(pg_get_functiondef(to_regprocedure('public.get_citation_checkout_status()'))) IS DISTINCT FROM 'd843b85a5e6d012c9a033e543e912d06' THEN RAISE EXCEPTION 'Function drift: get_citation_checkout_status'; END IF;
END $guard$;
ALTER TABLE public.citation_pass_config
 ADD COLUMN open_ended_enabled boolean NOT NULL DEFAULT false,
 ADD COLUMN open_ended_page_id text,
 ADD CONSTRAINT citation_pass_config_open_ended_page_check CHECK(
   (open_ended_page_id IS NULL OR (open_ended_page_id ~ '^[A-Za-z0-9_-]{3,40}$' AND open_ended_page_id <> page_id))
   AND (NOT open_ended_enabled OR open_ended_page_id IS NOT NULL));
ALTER TABLE public.citation_pass_orders
 ADD COLUMN provider_page_id text NOT NULL DEFAULT '3CxDl',
 ADD CONSTRAINT citation_pass_orders_provider_page_check CHECK(
  provider_page_id ~ '^[A-Za-z0-9_-]{3,40}$'
  AND ((offer_id IN ('citation_pro_v1','citation_master_v1')) = (provider_page_id <> '3CxDl')));
ALTER TABLE public.citation_pass_orders
 DROP CONSTRAINT citation_pass_orders_offer_id_check,
 DROP CONSTRAINT citation_pass_orders_check,
 DROP CONSTRAINT citation_pass_orders_check2,
 DROP CONSTRAINT citation_pass_orders_check3,
 ADD CONSTRAINT citation_pass_orders_offer_id_check CHECK(offer_id IN ('citation_week_pass_v1','citation_month_pass_v1','citation_pro_v1','citation_master_v1')),
 ADD CONSTRAINT citation_pass_orders_check CHECK(
   (offer_id IN ('citation_week_pass_v1','citation_pro_v1') AND amount_ils=39 AND source_count=100)
   OR (offer_id IN ('citation_month_pass_v1','citation_master_v1') AND amount_ils=65 AND source_count=250)),
 ADD CONSTRAINT citation_pass_orders_check2 CHECK(
   (status='pending' AND transaction_id IS NULL AND provider_order_number IS NULL AND activated_at IS NULL AND expires_at IS NULL)
   OR (status='settled' AND transaction_id IS NOT NULL AND provider_order_number IS NOT NULL AND activated_at IS NOT NULL
      AND ((offer_id IN ('citation_pro_v1','citation_master_v1') AND expires_at IS NULL)
      OR (offer_id IN ('citation_week_pass_v1','citation_month_pass_v1') AND expires_at IS NOT NULL)))),
 ADD CONSTRAINT citation_pass_orders_check3 CHECK(
   original_offer_id IS NULL OR
    (status='settled' AND (
      (offer_id='citation_pro_v1' AND original_offer_id='citation_master_v1')
      OR (offer_id='citation_master_v1' AND original_offer_id='citation_pro_v1')
      OR (offer_id='citation_week_pass_v1' AND original_offer_id='citation_month_pass_v1')
      OR (offer_id='citation_month_pass_v1' AND original_offer_id='citation_week_pass_v1'))));

CREATE OR REPLACE FUNCTION public._citation_trial_limited(_prof profiles)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
 SELECT COALESCE((SELECT enabled FROM public.citation_trial_config WHERE singleton),false)
   AND NOT (COALESCE((_prof).plan = 'admin',false) OR private.has_role((_prof).id,'admin'::public.app_role))
   AND NOT EXISTS(SELECT 1 FROM public.citation_pass_orders WHERE user_id=(_prof).id AND status='settled' AND (expires_at>now() OR (expires_at IS NULL AND sources_remaining>0)))
   AND (COALESCE((_prof).plan = 'trial',false)
     OR (public._plan_is_paid((_prof).plan) AND (_prof).billing_period_ends_at IS NOT NULL
         AND (_prof).billing_period_ends_at <= now()));
$function$;

CREATE OR REPLACE FUNCTION public.begin_citation_request(_user_id uuid, _request_id text, _fingerprint text, _batch_id text DEFAULT NULL::text, _retry_of_request_id text DEFAULT NULL::text, _recovery_input jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  prof public.profiles;
  prior public.citation_usage_requests;
  parent_request public.citation_usage_requests;
  parent_receipt jsonb;
  receipt jsonb;
  anchor public.citation_usage_requests;
  token uuid := gen_random_uuid();
  amount integer := 1;
  use_included integer := 0;
  use_topup integer := 0;
  use_legacy integer := 0;
  is_admin boolean;
  paid boolean;
  expired boolean;
  now_ts timestamptz := now();
  win_start timestamptz;
  win_used integer;
  win_avail integer;
  period_avail integer;
  block text;
  trial_used integer; trial_limit integer;
  pass_order public.citation_pass_orders;
BEGIN
  PERFORM public._require_usage_service();
  IF _user_id IS NULL OR _request_id IS NULL OR length(_request_id) NOT BETWEEN 4 AND 200 THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'INVALID_REQUEST_ID');
  END IF;
  IF _fingerprint IS NULL OR _fingerprint !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'INVALID_FINGERPRINT');
  END IF;
  IF _batch_id IS NOT NULL AND length(_batch_id) NOT BETWEEN 4 AND 200 THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'INVALID_BATCH');
  END IF;

  IF _retry_of_request_id IS NOT NULL AND (
       length(_retry_of_request_id) NOT BETWEEN 4 AND 200 OR _retry_of_request_id = _request_id
     ) THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'INVALID_RETRY_REQUEST');
  END IF;

  IF NOT public._citation_recovery_valid(_recovery_input, 'input')
     OR (_recovery_input->>'batchId') IS DISTINCT FROM _batch_id
     OR public._citation_execution_fingerprint(_recovery_input) IS DISTINCT FROM _fingerprint THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'INVALID_RECOVERY_INPUT');
  END IF;

  -- Global lock order for every RPC in this draft: profile, then request.
  -- This serializes claim+consume, different requests, batch slots and refunds.
  SELECT * INTO prof FROM public.profiles WHERE id = _user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'PROFILE_NOT_FOUND');
  END IF;
  -- Validate lineage BEFORE either an existing requested-ID replay or canonical
  -- child lookup. Existing identities cannot bypass parent/ancestry validation.
  IF _retry_of_request_id IS NOT NULL THEN
    SELECT * INTO parent_request FROM public.citation_usage_requests
      WHERE user_id = _user_id AND request_id = _retry_of_request_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'RETRY_PARENT_NOT_FOUND');
    END IF;
    IF parent_request.state <> 'failed' THEN
      RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'RETRY_PARENT_NOT_FAILED');
    END IF;
    IF parent_request.fingerprint <> _fingerprint OR parent_request.batch_id IS DISTINCT FROM _batch_id THEN
      RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'RETRY_FINGERPRINT_MISMATCH');
    END IF;
    parent_receipt := public._citation_refund_receipt(_user_id, _retry_of_request_id);
  END IF;

  SELECT * INTO prior FROM public.citation_usage_requests
    WHERE user_id = _user_id AND request_id = _request_id FOR UPDATE;
  IF FOUND THEN
    IF prior.retry_of_request_id IS DISTINCT FROM _retry_of_request_id THEN
      RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'REQUEST_ANCESTRY_MISMATCH');
    END IF;
    IF prior.fingerprint <> _fingerprint OR prior.batch_id IS DISTINCT FROM _batch_id THEN
      RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'REQUEST_FINGERPRINT_MISMATCH');
    END IF;
    -- No lease, age-based restart, new token, or second provider execution.
    receipt := public._citation_refund_receipt(_user_id, prior.request_id);
    RETURN jsonb_build_object('ok', true, 'execute', false, 'replayed', true,
      'status', prior.state, 'request_id', prior.request_id,
      'retry_of_request_id', prior.retry_of_request_id,
      'refunded', (receipt->>'refunded')::boolean, 'refund_receipt', receipt,
      'retry_parent_refund_receipt', parent_receipt);
  END IF;

  IF _retry_of_request_id IS NOT NULL THEN
    SELECT * INTO prior FROM public.citation_usage_requests
      WHERE user_id = _user_id AND retry_of_request_id = _retry_of_request_id FOR UPDATE;
    IF FOUND THEN
      -- Two tabs can propose different child IDs, but only one child is canonical.
      -- A stale parent click returns that exact child even if it is now failed;
      -- it never walks the chain or authorizes a grandchild.
      IF prior.fingerprint <> _fingerprint OR prior.batch_id IS DISTINCT FROM _batch_id THEN
        RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'REQUEST_FINGERPRINT_MISMATCH');
      END IF;
      receipt := public._citation_refund_receipt(_user_id, prior.request_id);
      RETURN jsonb_build_object('ok', true, 'execute', false, 'replayed', true,
        'status', prior.state, 'request_id', prior.request_id,
        'retry_of_request_id', prior.retry_of_request_id,
        'refunded', (receipt->>'refunded')::boolean, 'refund_receipt', receipt,
        'retry_parent_refund_receipt', parent_receipt);
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.credit_ledger WHERE user_id = _user_id AND request_id = _request_id)
     OR EXISTS (SELECT 1 FROM public.usage_terminal_failures WHERE user_id = _user_id AND request_id = _request_id) THEN
    -- Never interpret an old consume/replay as permission to execute providers.
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'REQUEST_ID_ALREADY_USED');
  END IF;

  -- All prior-request/retry/recovery validation above is unchanged. A local
  -- debit cannot be reused as a provider claim, even with an identical hash.
  IF EXISTS(SELECT 1 FROM public.citation_trial_sources WHERE user_id=_user_id AND request_id=_request_id) THEN
    RETURN jsonb_build_object('ok',false,'execute',false,'error','REQUEST_ID_ALREADY_USED');
  END IF;
  is_admin := (prof.plan = 'admin') OR private.has_role(_user_id, 'admin'::public.app_role);
  IF is_admin IS NOT TRUE THEN
  -- Paid sources use their own ledger, no legacy credits or five-source batch grouping.
  SELECT * INTO pass_order FROM public.citation_pass_orders
   WHERE user_id=_user_id AND status='settled' AND (expires_at IS NULL OR expires_at>now_ts) AND sources_remaining>0
   ORDER BY expires_at NULLS LAST,id LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    INSERT INTO public.citation_usage_requests(user_id,request_id,fingerprint,batch_id,retry_of_request_id,batch_anchor_request_id,charged_units,state,attempt_token)
    VALUES(_user_id,_request_id,_fingerprint,_batch_id,_retry_of_request_id,NULL,1,'in_progress',token);
    INSERT INTO public.citation_recovery_payloads(user_id,request_id,input,expires_at)
    VALUES(_user_id,_request_id,_recovery_input,now_ts+interval '24 hours');
    UPDATE public.citation_pass_orders SET sources_remaining=sources_remaining-1 WHERE id=pass_order.id;
    INSERT INTO public.citation_pass_usage(user_id,request_id,order_id) VALUES(_user_id,_request_id,pass_order.id);
    RETURN jsonb_build_object('ok',true,'execute',true,'status','in_progress','request_id',_request_id,
      'attempt_token',token,'charged',1,'admin',false,'citation_pass',true,
      'retry_of_request_id',_retry_of_request_id,'retry_parent_refund_receipt',parent_receipt);
  END IF;
  IF public._citation_trial_limited(prof)
     OR (EXISTS(SELECT 1 FROM public.citation_pass_orders WHERE user_id=_user_id AND status='settled' AND (expires_at IS NULL OR expires_at>now_ts))
         AND COALESCE((SELECT enabled FROM public.citation_trial_config WHERE singleton),false)) THEN
    trial_limit := 5 + public._citation_source_bonus(_user_id);
    SELECT count(*)::integer INTO trial_used FROM public.citation_trial_sources WHERE user_id=_user_id AND state <> 'failed';
    IF trial_used >= trial_limit THEN
      RETURN jsonb_build_object('ok',false,'execute',false,'error','INSUFFICIENT_CREDITS','block_reason','trial_exhausted','required',1,'trial_remaining',0);
    END IF;
    INSERT INTO public.citation_usage_requests
      (user_id,request_id,fingerprint,batch_id,retry_of_request_id,batch_anchor_request_id,charged_units,state,attempt_token)
    VALUES(_user_id,_request_id,_fingerprint,_batch_id,_retry_of_request_id,NULL,1,'in_progress',token);
    INSERT INTO public.citation_recovery_payloads(user_id,request_id,input,expires_at)
    VALUES(_user_id,_request_id,_recovery_input,now()+interval '24 hours');
    INSERT INTO public.citation_trial_sources(user_id,request_id,fingerprint,route,state)
    VALUES(_user_id,_request_id,_fingerprint,'provider','in_progress');
    RETURN jsonb_build_object('ok',true,'execute',true,'status','in_progress','request_id',_request_id,
      'attempt_token',token,'charged',1,'admin',false,'trial',true,'trial_remaining',trial_limit-1-trial_used,
      'retry_of_request_id',_retry_of_request_id,'retry_parent_refund_receipt',parent_receipt);
  END IF;

  END IF; -- Existing administrators use the legacy non-debit allowance path.

  paid := public._plan_is_paid(prof.plan);
  expired := paid AND prof.billing_period_ends_at IS NOT NULL AND prof.billing_period_ends_at <= now_ts;
  win_start := prof.window_started_at;
  win_used := COALESCE(prof.window_units_used, 0);
  IF win_start IS NULL OR now_ts >= win_start + interval '5 hours' THEN
    win_start := now_ts;
    win_used := 0;
  END IF;
  win_avail := GREATEST(0, public._plan_window_limit(prof.plan) - win_used);
  period_avail := GREATEST(0, prof.included_credits_remaining);

  -- Batch size is server-owned. A failed/refunded anchor cannot fund new work.
  -- Old owner-created ledger metadata is deliberately not trusted for free slots.
  IF _batch_id IS NOT NULL THEN
    SELECT a.* INTO anchor FROM public.citation_usage_requests a
     WHERE a.user_id = _user_id AND a.batch_id = _batch_id
       AND a.charged_units = 1 AND a.batch_anchor_request_id = a.request_id
       AND a.state <> 'failed'
       AND (is_admin OR EXISTS (SELECT 1 FROM public.credit_ledger paid_anchor
         WHERE paid_anchor.user_id = a.user_id AND paid_anchor.request_id = a.request_id
           AND paid_anchor.event_type = 'consume' AND paid_anchor.amount < 0))
       AND NOT EXISTS (SELECT 1 FROM public.credit_ledger l
         WHERE l.user_id = a.user_id AND l.request_id = a.request_id AND l.event_type = 'refund')
       AND (SELECT count(*) FROM public.citation_usage_requests member
         WHERE member.user_id = a.user_id AND member.batch_anchor_request_id = a.request_id) < 5
     ORDER BY a.created_at DESC, a.request_id DESC LIMIT 1;
    IF FOUND THEN amount := 0; END IF;
  END IF;

  -- Expiry applies to zero-charge followers too. Valid prepaid batch slots do not
  -- consume an additional unit or require another unit of remaining allowance.
  IF NOT is_admin AND expired THEN
    block := 'plan_expired';
  ELSIF is_admin OR amount = 0 THEN
    NULL;
  ELSIF win_avail >= amount AND period_avail >= amount THEN
    use_included := amount;
  ELSIF paid AND (GREATEST(0, prof.topup_credits_remaining) + GREATEST(0, prof.legacy_bonus_remaining)) >= amount THEN
    use_topup := LEAST(GREATEST(0, prof.topup_credits_remaining), amount);
    use_legacy := amount - use_topup;
  ELSE
    block := CASE WHEN prof.plan = 'trial' AND period_avail < amount THEN 'trial_exhausted'
                  WHEN period_avail < amount THEN 'plan_allowance' ELSE 'short_window' END;
  END IF;
  IF block IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'execute', false, 'error', 'INSUFFICIENT_CREDITS',
      'block_reason', block, 'required', amount, 'window_reset_at', win_start + interval '5 hours',
      'plan_ends_at', prof.billing_period_ends_at, 'can_use_topup', false,
      'can_purchase_topup', paid AND NOT expired,
      'remaining_included', prof.included_credits_remaining, 'remaining_topup', prof.topup_credits_remaining);
  END IF;

  INSERT INTO public.citation_usage_requests
    (user_id, request_id, fingerprint, batch_id, retry_of_request_id, batch_anchor_request_id, charged_units, state, attempt_token)
  VALUES (_user_id, _request_id, _fingerprint, _batch_id, _retry_of_request_id,
    CASE WHEN _batch_id IS NULL THEN NULL WHEN amount = 1 THEN _request_id ELSE anchor.request_id END,
    amount, 'in_progress', token);
  INSERT INTO public.citation_recovery_payloads(user_id, request_id, input, expires_at)
    SELECT user_id, request_id, _recovery_input, created_at + interval '24 hours'
      FROM public.citation_usage_requests WHERE user_id = _user_id AND request_id = _request_id;
  -- No exception swallowing: a payload insert failure rolls back claim + debit.


  UPDATE public.profiles SET
    included_credits_remaining = included_credits_remaining - use_included,
    topup_credits_remaining = topup_credits_remaining - use_topup,
    legacy_bonus_remaining = legacy_bonus_remaining - use_legacy,
    window_started_at = win_start,
    window_units_used = win_used + use_included
  WHERE id = _user_id RETURNING * INTO prof;

  INSERT INTO public.credit_ledger
    (user_id, request_id, event_type, amount, included_delta, topup_delta, legacy_delta,
     balance_after_included, balance_after_topup, reason, metadata)
  VALUES (_user_id, _request_id, 'consume', -(use_included + use_topup + use_legacy),
    -use_included, -use_topup, -use_legacy,
    prof.included_credits_remaining, prof.topup_credits_remaining, 'citation-chat',
    jsonb_build_object('operation_type', 'citation-chat', 'plan', prof.plan,
      'bucket', CASE WHEN use_included > 0 THEN 'included' WHEN use_topup > 0 THEN 'topup'
                    WHEN use_legacy > 0 THEN 'legacy_bonus' ELSE 'none' END,
      'batch_id', _batch_id, 'group_size', CASE WHEN _batch_id IS NULL THEN NULL ELSE 5 END,
      'batch_anchor_request_id', CASE WHEN _batch_id IS NULL THEN NULL WHEN amount = 1 THEN _request_id ELSE anchor.request_id END,
      'window_started_at', win_start, 'window_units_used_after', prof.window_units_used,
      'billing_period_started_at', prof.billing_period_started_at));

  RETURN jsonb_build_object('ok', true, 'execute', true, 'status', 'in_progress',
    'request_id', _request_id, 'attempt_token', token, 'charged', amount, 'admin', is_admin,
    'retry_of_request_id', _retry_of_request_id, 'retry_parent_refund_receipt', parent_receipt,
    'remaining_included', prof.included_credits_remaining,
    'remaining_topup', prof.topup_credits_remaining, 'remaining_legacy', prof.legacy_bonus_remaining);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_citation_checkout_status() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'public' AS $$
 SELECT jsonb_build_object(
  'enabled',COALESCE((SELECT (checkout_enabled OR COALESCE(private.has_role(auth.uid(),'admin'::public.app_role),false))
     AND settlement_enabled AND (CASE WHEN open_ended_enabled THEN open_ended_page_id IS NOT NULL ELSE page_url IS NOT NULL END)
     FROM public.citation_pass_config WHERE singleton),false),
  'catalogue',COALESCE((SELECT CASE WHEN open_ended_enabled THEN 'open_ended' ELSE 'legacy' END
     FROM public.citation_pass_config WHERE singleton),'legacy'),
  'page_id',(SELECT CASE WHEN open_ended_enabled THEN open_ended_page_id END FROM public.citation_pass_config WHERE singleton));
$$;

CREATE OR REPLACE FUNCTION public.create_citation_pass_order(_user_id uuid, _offer_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE o public.citation_pass_orders; c public.citation_pass_config; target_page text;
BEGIN
 PERFORM public._require_usage_service();
 SELECT * INTO c FROM public.citation_pass_config WHERE singleton;
 IF NOT FOUND OR NOT c.settlement_enabled OR (NOT c.open_ended_enabled AND c.page_url IS NULL)
 OR (NOT c.checkout_enabled AND NOT COALESCE(private.has_role(_user_id,'admin'::public.app_role),false)) THEN
   RETURN jsonb_build_object('ok',false,'error','CHECKOUT_CLOSED');
 END IF;
 IF _offer_id IS NULL OR (c.open_ended_enabled AND _offer_id NOT IN ('citation_pro_v1','citation_master_v1'))
  OR (NOT c.open_ended_enabled AND _offer_id NOT IN ('citation_week_pass_v1','citation_month_pass_v1')) THEN
   RETURN jsonb_build_object('ok',false,'error','UNKNOWN_OFFER');
 END IF;
 PERFORM 1 FROM public.profiles WHERE id=_user_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','PROFILE_NOT_FOUND'); END IF;
 target_page := CASE WHEN c.open_ended_enabled THEN c.open_ended_page_id ELSE c.page_id END;
 INSERT INTO public.citation_pass_orders(user_id,offer_id,amount_ils,source_count,sources_remaining,provider_page_id)
 VALUES(_user_id,_offer_id,CASE WHEN _offer_id IN ('citation_week_pass_v1','citation_pro_v1') THEN 39 ELSE 65 END,
 CASE WHEN _offer_id IN ('citation_week_pass_v1','citation_pro_v1') THEN 100 ELSE 250 END,
 CASE WHEN _offer_id IN ('citation_week_pass_v1','citation_pro_v1') THEN 100 ELSE 250 END,target_page) RETURNING * INTO o;
 RETURN jsonb_build_object('ok',true,'reference',o.reference,'page_url',CASE WHEN c.open_ended_enabled THEN 'https://paypage.takbull.co.il/' || target_page ELSE c.page_url END,'order_id',o.id);
END;
$function$;

CREATE FUNCTION public.settle_citation_pass_order_for_page(_page_id text, _reference text, _transaction_id text, _order_number text, _amount_ils integer, _currency text, _order_status integer, _status_code integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
 o public.citation_pass_orders; uid uuid; c public.citation_pass_config; ts timestamptz:=now();
 paid_offer text; paid_sources integer;
BEGIN
 PERFORM public._require_usage_service();
 SELECT * INTO c FROM public.citation_pass_config WHERE singleton;
 IF NOT FOUND OR NOT c.settlement_enabled THEN RETURN jsonb_build_object('ok',false,'disabled',true); END IF;
 IF _reference IS NULL OR _reference !~ '^rlx_[0-9a-f]{32}$' OR _transaction_id IS NULL OR _transaction_id !~ '^[1-9][0-9]{0,19}$'
 OR _order_number IS NULL OR _order_number !~ '^[1-9][0-9]{0,19}$' OR (_order_status IS NULL OR _order_status NOT IN (2,3)) OR _status_code IS DISTINCT FROM 0
 OR _amount_ils IS NULL OR _amount_ils NOT IN (39,65) OR (_currency IS NOT NULL AND _currency<>'ILS') OR c.currency<>'ILS'
 OR (_page_id IS DISTINCT FROM c.page_id AND _page_id IS DISTINCT FROM c.open_ended_page_id) OR _page_id IS NULL THEN
   RETURN jsonb_build_object('ok',false,'error','PAYMENT_REJECTED');
 END IF;
 SELECT user_id INTO uid FROM public.citation_pass_orders WHERE reference=_reference;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','ORDER_NOT_FOUND'); END IF;
 -- Same lock order as citation consumption/refunds: profile, then order.
 PERFORM 1 FROM public.profiles WHERE id=uid FOR UPDATE;
 SELECT * INTO o FROM public.citation_pass_orders WHERE reference=_reference AND user_id=uid FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','ORDER_NOT_FOUND'); END IF;
 IF o.provider_page_id IS DISTINCT FROM _page_id THEN RETURN jsonb_build_object('ok',false,'error','PAYMENT_PAGE_MISMATCH'); END IF;

 -- A later notification may acknowledge the exact settled purchase but must
 -- never resize or reissue a settled pass, even if ids match.
 IF o.status='settled' THEN
   IF o.transaction_id=_transaction_id AND o.provider_order_number=_order_number AND o.amount_ils=_amount_ils THEN
     RETURN jsonb_build_object('ok',true,'replayed',true);
   END IF;
   RETURN jsonb_build_object('ok',false,'error','SETTLEMENT_CONFLICT');
 END IF;
 IF EXISTS(SELECT 1 FROM public.citation_pass_orders WHERE transaction_id=_transaction_id OR provider_order_number=_order_number) THEN
   RETURN jsonb_build_object('ok',false,'error','TRANSACTION_ALREADY_USED');
 END IF;

 -- Amount is supplied only by the dedicated signed payment receiver and has
 -- already passed the closed allowlist. No amount from checkout input is trusted.
 paid_offer := CASE WHEN o.offer_id IN ('citation_pro_v1','citation_master_v1')
     THEN CASE _amount_ils WHEN 39 THEN 'citation_pro_v1' ELSE 'citation_master_v1' END
     ELSE CASE _amount_ils WHEN 39 THEN 'citation_week_pass_v1' ELSE 'citation_month_pass_v1' END END;
 paid_sources := CASE _amount_ils WHEN 39 THEN 100 ELSE 250 END;
 UPDATE public.citation_pass_orders
 SET status='settled',transaction_id=_transaction_id,provider_order_number=_order_number,
     original_offer_id=CASE WHEN o.offer_id<>paid_offer THEN o.offer_id ELSE NULL END,
     offer_id=paid_offer,amount_ils=_amount_ils,source_count=paid_sources,sources_remaining=paid_sources,
     activated_at=ts,expires_at=CASE WHEN paid_offer IN ('citation_pro_v1','citation_master_v1') THEN NULL ELSE public.citation_pass_expiry(ts,paid_offer) END
 WHERE id=o.id;
 RETURN jsonb_build_object('ok',true,'replayed',false);
EXCEPTION WHEN unique_violation THEN
 RETURN jsonb_build_object('ok',false,'error','TRANSACTION_ALREADY_USED');
END;
$function$;

REVOKE ALL ON FUNCTION public.settle_citation_pass_order_for_page(text,text,text,text,integer,text,integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_citation_pass_order_for_page(text,text,text,text,integer,text,integer,integer) TO service_role;

-- Preserve the existing signed legacy receiver without accepting its key for the new page.
CREATE OR REPLACE FUNCTION public.settle_citation_pass_order(_reference text, _transaction_id text, _order_number text, _amount_ils integer, _currency text, _order_status integer, _status_code integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public' AS $$
BEGIN
 PERFORM public._require_usage_service();
 RETURN public.settle_citation_pass_order_for_page('3CxDl',_reference,_transaction_id,_order_number,_amount_ils,_currency,_order_status,_status_code);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_citation_pass_status()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
 IF auth.uid() IS NULL THEN RETURN jsonb_build_object('ok',false,'error','NOT_AUTHENTICATED'); END IF;
 RETURN jsonb_build_object('ok',true,'checkout_enabled',(public.get_citation_checkout_status()->>'enabled')::boolean,
 'passes',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'offer_id',offer_id,'status',
 CASE WHEN status='pending' THEN 'pending' WHEN expires_at<=now() THEN 'expired' WHEN sources_remaining=0 THEN 'exhausted' ELSE 'active' END,
 'activated_at',activated_at,'expires_at',expires_at,'used_ratio',round((source_count-sources_remaining)::numeric/source_count,4)) ORDER BY created_at DESC)
 FROM (SELECT * FROM public.citation_pass_orders
   WHERE user_id=auth.uid() AND (
     (status='settled' AND sources_remaining>0 AND (expires_at IS NULL OR expires_at>now()))
     OR id IN (SELECT recent.id FROM public.citation_pass_orders recent WHERE recent.user_id=auth.uid()
               ORDER BY recent.created_at DESC, recent.id DESC LIMIT 20))) p),'[]'::jsonb));
END;
$function$;

COMMIT;

-- Observational UI signals. No changes to auth, citations, credits or checkout.
-- Keep ingestion separate from every product transaction. No free-form payloads.
CREATE SCHEMA IF NOT EXISTS private;
-- Disabled on installation. Only the owner can set the measurement start.
CREATE TABLE private.growth_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  started_at timestamptz
);
INSERT INTO private.growth_config DEFAULT VALUES;

-- Optional additional exclusions, managed by the database owner only.
CREATE TABLE private.growth_exclusions (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE TABLE private.growth_sessions (
  session_id uuid PRIMARY KEY,
  started_at timestamptz NOT NULL,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  excluded boolean NOT NULL DEFAULT false
);
CREATE INDEX growth_sessions_started ON private.growth_sessions (started_at);
CREATE INDEX growth_sessions_user ON private.growth_sessions (user_id);

CREATE TABLE private.growth_events (
  session_id uuid NOT NULL REFERENCES private.growth_sessions(session_id) ON DELETE CASCADE,
  -- A pre-login event never becomes an authenticated action.
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  occurred_at timestamptz NOT NULL,
  event text NOT NULL,
  device text NOT NULL,
  channel text NOT NULL,
  method text NOT NULL,
  origin text NOT NULL,
  action_id uuid
);
CREATE INDEX growth_events_time ON private.growth_events (user_id, occurred_at);
CREATE INDEX growth_events_session ON private.growth_events (session_id);
CREATE UNIQUE INDEX growth_once_per_visit ON private.growth_events (session_id, event, (user_id IS NULL))
  WHERE action_id IS NULL;
CREATE UNIQUE INDEX growth_once_per_action ON private.growth_events (user_id, action_id, event)
  WHERE action_id IS NOT NULL;

ALTER TABLE private.growth_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.growth_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.growth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.growth_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.growth_config, private.growth_exclusions, private.growth_sessions,
  private.growth_events FROM PUBLIC, anon, authenticated, service_role;

-- Re-evaluate exclusions at read time too, including subsequent promotions to admin.
CREATE VIEW private.growth_accounts AS
  SELECT u.id, u.created_at, u.email_confirmed_at
  FROM auth.users u
  LEFT JOIN public.profiles p ON p.id = u.id
  WHERE u.deleted_at IS NULL AND NOT coalesce(u.is_anonymous, false)
    AND lower(coalesce(u.email, '')) NOT LIKE '%+relex-test@%'
    AND lower(trim(coalesce(u.raw_user_meta_data ->> 'full_name', ''))) <> 'relex test'
    AND lower(trim(coalesce(p.full_name, ''))) <> 'relex test'
    AND NOT EXISTS (SELECT 1 FROM public.user_roles r WHERE r.user_id = u.id AND r.role = 'admin')
    AND NOT EXISTS (SELECT 1 FROM private.growth_exclusions x WHERE x.user_id = u.id);
REVOKE ALL ON private.growth_accounts FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.record_growth_event(
  _event text, _session uuid, _device text, _channel text, _method text, _origin text, _action uuid
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := auth.uid();
  stamp timestamptz;
  visit private.growth_sessions%ROWTYPE;
  public_event boolean := _event IN ('landing_view','demo_view','signup_view','signup_start',
                                     'signup_sent','signup_error','pack_view');
  action_event boolean := _event IN ('submit','result_ready','result_partial','copy_ok',
                                     'copy_failed','citation_error');
BEGIN
  IF NOT EXISTS (SELECT FROM private.growth_config WHERE singleton AND started_at <= clock_timestamp())
  THEN RETURN; END IF;
  IF _event IS NULL OR _session IS NULL OR _device IS NULL OR _channel IS NULL
     OR _method IS NULL OR _origin IS NULL
     -- UUID input already has canonical formatting. Require a random v4 ID.
     OR _session::text !~ '^.{14}4...-[89ab]'
     OR (_action IS NOT NULL AND _action::text !~ '^.{14}4...-[89ab]')
     OR _device NOT IN ('mobile','desktop','tablet','unknown')
     OR _channel NOT IN ('whatsapp_faculty','whatsapp','linkedin','search','direct','other','unknown')
     OR _method NOT IN ('email','google','unknown')
     OR _origin NOT IN ('own','example','unknown')
     OR NOT (public_event OR action_event OR _event IN ('session_ready','app_ready','quota_ready',
             'example_selected','input_started','checkout_start','redirect_sent','checkout_error'))
     OR (actor IS NULL AND NOT public_event)
     OR (NOT action_event AND _action IS NOT NULL)
  THEN RETURN; END IF;

  IF actor IS NOT NULL AND NOT EXISTS (SELECT FROM private.growth_accounts WHERE id = actor) THEN
    -- Suppress a known test/admin tab's prior anonymous visit without storing its identity.
    UPDATE private.growth_sessions SET excluded = true
      WHERE session_id = _session AND user_id IS NULL AND NOT excluded;
    RETURN;
  END IF;

  -- Bound accepted writes across rotating visit UUIDs, without IPs or browser fingerprints.
  -- Anonymous traffic shares a ceiling. Fail silently under load to keep analytics optional.
  PERFORM pg_advisory_xact_lock(hashtextextended('relex:growth:' || coalesce(actor::text,'anon'), 0));
  stamp := clock_timestamp();
  IF actor IS NULL THEN
    IF EXISTS (SELECT FROM private.growth_events WHERE user_id IS NULL
               AND occurred_at > stamp - interval '1 minute' OFFSET 239)
       OR EXISTS (SELECT FROM private.growth_events WHERE user_id IS NULL
               AND occurred_at > stamp - interval '1 hour' OFFSET 2999)
    THEN RETURN; END IF;
  ELSIF EXISTS (SELECT FROM private.growth_events WHERE user_id = actor
                AND occurred_at > stamp - interval '1 minute' OFFSET 119)
  THEN RETURN; END IF;
  -- Replayed actions with fresh tab UUIDs must not allocate empty visits.
  IF _action IS NOT NULL AND EXISTS (SELECT FROM private.growth_events
    WHERE user_id = actor AND action_id = _action AND event = _event)
  THEN RETURN; END IF;

  INSERT INTO private.growth_sessions(session_id, started_at, user_id)
    VALUES (_session, stamp, actor) ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT visit FROM private.growth_sessions WHERE session_id = _session FOR UPDATE;
  IF visit.excluded OR visit.started_at <= stamp - interval '24 hours'
     OR (visit.user_id IS NOT NULL AND actor IS NOT NULL AND actor <> visit.user_id)
  THEN RETURN; END IF;
  IF visit.user_id IS NULL AND actor IS NOT NULL THEN
    UPDATE private.growth_sessions SET user_id = actor WHERE session_id = _session;
  END IF;

  INSERT INTO private.growth_events(session_id, user_id, occurred_at, event, device, channel, method, origin, action_id)
    VALUES (_session, actor, stamp, _event, _device, _channel, _method, _origin, _action)
    ON CONFLICT DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION public.record_growth_event(text,uuid,text,text,text,text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_growth_event(text,uuid,text,text,text,text,uuid)
  TO anon, authenticated;

-- A visit expires for writes after 24h. Cascading the daily deletion keeps at
-- most ~65 days of events, even with no new traffic. pg_cron is used in 0001.
SELECT cron.schedule('relex-growth-expiry', '17 2 * * *',
  $job$DELETE FROM private.growth_sessions WHERE started_at < now() - interval '64 days'$job$);

-- Two different populations: visits (distinct tab sessions per event) and
-- new accounts (by registration time, including those with zero telemetry).
CREATE FUNCTION public.admin_growth_report(_days integer, _device text, _channel text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  stamp timestamptz := statement_timestamp();
  cutoff timestamptz;
  report jsonb;
BEGIN
  IF NOT EXISTS (SELECT FROM public.user_roles WHERE user_id = auth.uid() AND role = 'admin') THEN
    RAISE EXCEPTION 'Admin required' USING ERRCODE = '42501';
  END IF;
  IF _days IS NULL OR _days NOT IN (7,14,30,60)
     OR _device IS NULL OR _device NOT IN ('all','mobile','desktop','tablet','unknown')
     OR _channel IS NULL OR _channel NOT IN ('all','whatsapp_faculty','whatsapp','linkedin','search','direct','other','unknown')
  THEN RAISE EXCEPTION 'Invalid growth filters' USING ERRCODE = '22023'; END IF;

  SELECT greatest(started_at, stamp - _days * interval '24 hours') INTO cutoff
    FROM private.growth_config WHERE singleton AND started_at <= stamp;
  IF NOT FOUND THEN RAISE EXCEPTION 'growth_disabled'; END IF;

  WITH visits AS (
    SELECT e.session_id, e.event FROM private.growth_events e
    JOIN private.growth_sessions s USING (session_id)
    WHERE e.occurred_at BETWEEN cutoff AND stamp AND NOT s.excluded
      AND e.event IN ('landing_view','demo_view','signup_view','signup_start','signup_sent','signup_error')
      AND (_device = 'all' OR e.device = _device)
      AND (_channel = 'all' OR e.channel = _channel)
      AND (s.user_id IS NULL OR EXISTS (SELECT FROM private.growth_accounts a WHERE a.id = s.user_id))
  ), attributed AS (
    SELECT a.id, a.created_at, coalesce(a.email_confirmed_at <= stamp, false) verified,
           coalesce(guest.channel, first_touch.channel, 'unknown') channel,
           coalesce(guest.device, first_touch.device, 'unknown') device,
           coalesce(first_touch.method, 'unknown') method
    FROM private.growth_accounts a
    LEFT JOIN LATERAL (
      SELECT e.channel, e.device, e.method, e.session_id, e.occurred_at
      FROM private.growth_events e WHERE e.user_id = a.id AND e.occurred_at BETWEEN a.created_at AND stamp
      ORDER BY (e.event = 'session_ready') DESC, e.occurred_at, e.session_id LIMIT 1
    ) first_touch ON true
    -- Preserve a guest's first touch only inside the same claimed tab.
    -- Never infer it from another visit, including a different verification tab.
    LEFT JOIN LATERAL (
      SELECT e.channel, e.device FROM private.growth_events e
      WHERE e.session_id = first_touch.session_id AND e.user_id IS NULL
        AND e.occurred_at <= first_touch.occurred_at
      ORDER BY e.occurred_at LIMIT 1
    ) guest ON true
    WHERE a.created_at BETWEEN cutoff AND stamp
  ), cohort AS (
    SELECT * FROM attributed WHERE (_device = 'all' OR device = _device) AND (_channel = 'all' OR channel = _channel)
  ), observed AS (
    SELECT e.user_id, e.action_id, e.event, e.origin, e.occurred_at
    FROM cohort c JOIN private.growth_events e ON c.id = e.user_id
    WHERE e.occurred_at BETWEEN c.created_at AND stamp
  ), activity AS (
    SELECT user_id,
      bool_or(event = 'app_ready') ready,
      bool_or(event = 'input_started') input_started,
      bool_or(event = 'example_selected' OR origin = 'example') examples,
      bool_or(event = 'quota_ready') quota_ready,
      bool_or(event = 'citation_error') errors,
      bool_or(event = 'copy_failed') copy_failed,
      bool_or(event = 'result_partial') partial,
      bool_or(event = 'pack_view') packs,
      bool_or(event = 'checkout_start') checkout,
      bool_or(event = 'redirect_sent') redirected,
      bool_or(event = 'checkout_error') checkout_error
    FROM observed GROUP BY user_id
  ), actions AS (
    -- Asynchronous requests may reach the server out of order. Never combine
    -- different submissions, accounts or samples into one successful action.
    SELECT user_id, action_id, bool_or(event = 'result_ready') has_result,
           min(occurred_at) FILTER (WHERE event = 'copy_ok') copied_at
    FROM observed WHERE origin = 'own' AND action_id IS NOT NULL
    GROUP BY user_id, action_id HAVING bool_or(event = 'submit')
  ), progress AS (
    SELECT user_id, bool_or(has_result) has_result,
           min(copied_at) FILTER (WHERE has_result) first_copy
    FROM actions GROUP BY user_id
  ), orders AS (
    -- Authenticated UI events and redirects are never settlement evidence.
    SELECT o.user_id, sum(o.amount_ils) FILTER (WHERE o.status = 'settled'
      AND o.transaction_id IS NOT NULL AND o.activated_at BETWEEN o.created_at AND stamp) revenue
    FROM public.citation_pass_orders o JOIN cohort c ON c.id = o.user_id
    WHERE o.created_at BETWEEN c.created_at AND stamp GROUP BY o.user_id
  ), stats AS (
    SELECT c.*, c.verified AND a.ready ready,
      c.verified AND a.ready AND p.user_id IS NOT NULL submitted,
      c.verified AND a.ready AND p.has_result has_result,
      CASE WHEN c.verified AND a.ready THEN p.first_copy END first_copy,
      a.input_started, a.examples, a.quota_ready, a.errors, a.copy_failed, a.partial,
      a.packs, a.checkout, a.redirected, a.checkout_error, o.user_id IS NOT NULL ordered, o.revenue
    FROM cohort c LEFT JOIN activity a ON a.user_id = c.id
    LEFT JOIN progress p ON p.user_id = c.id LEFT JOIN orders o ON o.user_id = c.id
  ), retention AS (
    -- Each denominator requires the complete elapsed follow-up period.
    -- A second copy the same local day does not constitute a return.
    SELECT w.days, count(s.id) eligible,
      count(s.id) FILTER (WHERE EXISTS (
        SELECT FROM actions a WHERE a.user_id = s.id AND a.has_result
          AND (a.copied_at AT TIME ZONE 'Asia/Jerusalem')::date > (s.first_copy AT TIME ZONE 'Asia/Jerusalem')::date
          AND a.copied_at <= s.first_copy + w.days * interval '24 hours'
      )) returned
    FROM (VALUES (7),(14),(30)) w(days) LEFT JOIN stats s ON s.first_copy <= stamp - w.days * interval '24 hours'
    GROUP BY w.days
  ), channels AS (
    SELECT channel, count(*) accounts, count(first_copy) copied, count(revenue) paid FROM stats GROUP BY channel
  ), methods AS (
    SELECT method, count(*) accounts, count(first_copy) copied FROM stats GROUP BY method
  )
  SELECT jsonb_build_object(
    'since', cutoff, 'asOf', stamp,
    'reach', (SELECT jsonb_build_object(
      'landing', count(DISTINCT session_id) FILTER (WHERE event = 'landing_view'),
      'demo', count(DISTINCT session_id) FILTER (WHERE event = 'demo_view'),
      'signupView', count(DISTINCT session_id) FILTER (WHERE event = 'signup_view'),
      'signupStart', count(DISTINCT session_id) FILTER (WHERE event = 'signup_start'),
      'signupSent', count(DISTINCT session_id) FILTER (WHERE event = 'signup_sent'),
      'signupError', count(DISTINCT session_id) FILTER (WHERE event = 'signup_error')
    ) FROM visits),
    'funnel', jsonb_build_object(
      'accounts', count(*), 'verified', count(*) FILTER (WHERE verified), 'ready', count(*) FILTER (WHERE ready),
      'submitted', count(*) FILTER (WHERE submitted), 'result', count(*) FILTER (WHERE has_result),
      'copied', count(first_copy)
    ),
    'activation', jsonb_build_object(
      'eligible', count(*) FILTER (WHERE created_at <= stamp - interval '24 hours'),
      'copied24h', count(*) FILTER (WHERE created_at <= stamp - interval '24 hours'
                                    AND first_copy <= created_at + interval '24 hours'),
      'medianSeconds', round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_copy - created_at)))
    ),
    'signals', jsonb_build_object(
      'inputStarted', count(*) FILTER (WHERE input_started),
      'examples', count(*) FILTER (WHERE examples), 'quotaReady', count(*) FILTER (WHERE quota_ready),
      'errors', count(*) FILTER (WHERE errors), 'copyFailed', count(*) FILTER (WHERE copy_failed),
      'partial', count(*) FILTER (WHERE partial)
    ),
    'retention', (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.days) FROM retention r),
    'commerce', jsonb_build_object(
      'packView', count(*) FILTER (WHERE packs), 'checkout', count(*) FILTER (WHERE checkout),
      'orders', count(*) FILTER (WHERE ordered), 'redirected', count(*) FILTER (WHERE redirected),
      'errors', count(*) FILTER (WHERE checkout_error), 'paid', count(revenue), 'revenue', coalesce(sum(revenue), 0)
    ),
    'channels', (SELECT coalesce(jsonb_agg(to_jsonb(ch) ORDER BY ch.accounts DESC, ch.channel), '[]'::jsonb) FROM channels ch),
    'methods', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.accounts DESC, m.method), '[]'::jsonb) FROM methods m)
  ) INTO report FROM stats;
  RETURN report;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_growth_report(integer,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_growth_report(integer,text,text) TO authenticated;

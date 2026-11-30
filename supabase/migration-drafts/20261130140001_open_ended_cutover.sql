-- Separate release action. Apply only after explicit approval to preserve
-- both settled history and the new public terms for still-unpaid orders.
BEGIN;
DO $cutover$
DECLARE c public.citation_pass_config;
BEGIN
  SELECT * INTO STRICT c FROM public.citation_pass_config WHERE singleton FOR UPDATE;
  IF c.page_id <> '3CxDl' OR c.page_url IS DISTINCT FROM 'https://paypage.takbull.co.il/3CxDl'
     OR NOT c.settlement_enabled OR c.open_ended_enabled THEN
    RAISE EXCEPTION 'Same-page cutover preconditions are not met';
  END IF;
  UPDATE public.citation_pass_orders
  SET offer_id=CASE offer_id WHEN 'citation_week_pass_v1' THEN 'citation_pro_v1' ELSE 'citation_master_v1' END
  WHERE status='pending' AND offer_id IN ('citation_week_pass_v1','citation_month_pass_v1');
  UPDATE public.citation_pass_config SET open_ended_enabled=true WHERE singleton;
END $cutover$;
COMMIT;

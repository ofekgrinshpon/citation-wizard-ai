-- Internal design B. Only service_role may store an approved public read.
-- Reuse the existing RLS-protected tables, without an embedding job, model
-- call or new user-visible read grant. Chunks and source commit together.
CREATE UNIQUE INDEX design_b_public_version
ON public.legal_documents ((metadata->>'body_sha256'))
WHERE metadata @> '{"design_b":true}';
--> statement-breakpoint
CREATE FUNCTION public.design_b_store_public_read(
  _family text, _url text, _title text, _case_number text, _body text,
  _body_sha text, _pdf_sha text, _pages integer, _fetched_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  doc uuid;
  kind text;
  basis text;
BEGIN
  -- Also guard the function body against a later blanket grant to clients.
  IF current_user <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF (_pages BETWEEN 1 AND 1000 AND length(_title) BETWEEN 3 AND 160
      AND length(_url) BETWEEN 1 AND 350 AND length(_body) BETWEEN 400 AND 199999
      AND _body_sha = encode(sha256(convert_to(_body,'UTF8')), 'hex')
      AND _pdf_sha ~ '^[0-9a-f]{64}$'
      AND _fetched_at BETWEEN now() - interval '1 day' AND now() + interval '5 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid read' USING ERRCODE = '22023';
  END IF;

  IF _family = 'knesset_lsr' AND _case_number IS NULL
      AND _url ~ '^https://fs\.knesset\.gov\.il/([0-9]{1,2})/law/\1_lsr_[0-9]{1,10}\.[Pp][Dd][Ff]$'
      AND _title ~ '^חוק[ ־-]' AND strpos(left(_body,1500),_title) > 0 THEN
    kind := 'israeli_law';
    basis := 'statute_title_present_in_body';
  ELSIF _family = 'supreme_judgments' AND _case_number ~ '^[0-9]{1,6}/[0-9]{2}$'
      AND _url ~ '^https://supremedecisions\.court\.gov\.il/Home/Download\?path=(HebrewVerdicts|NetVerdicts)[0-9A-Za-z/%-]+&fileName=[a-zA-Z0-9_.]{1,32}&type=[24]$'
      AND _title ~ '^[א-ת"]{2,8} [0-9]{1,6}/[0-9]{2}$'
      AND right(_title,length(_case_number)+1) = ' ' || _case_number
      AND strpos(left(_body,1500),'בית המשפט העליון') > 0 THEN
    kind := 'caselaw';
    basis := 'docket_present_in_body';
  ELSE
    RAISE EXCEPTION 'Unsupported publication' USING ERRCODE = '22023';
  END IF;

  -- Do not relabel or overwrite a pre-existing edition. A simple URL,
  -- docket or title match is insufficient: a decision can have siblings.
  SELECT id INTO doc FROM public.legal_documents
    WHERE source_url = _url AND NOT coalesce(metadata @> '{"design_b":true}',false)
      AND source_type = kind AND ingestion_status = 'complete' AND content = _body
      AND EXISTS (SELECT 1 FROM public.legal_document_chunks c
                  WHERE c.document_id = legal_documents.id AND c.content <> '')
    LIMIT 1;
  IF FOUND THEN RETURN doc; END IF;

  INSERT INTO public.legal_documents
    (source_type,title,citation,case_number,content,source_url,pdf_url,scraped_at,ingestion_status,metadata)
  VALUES
    (kind,_title,_title,_case_number,_body,_url,_url,_fetched_at,'complete',
      jsonb_build_object('design_b', true,'reuse_family',_family,'body_sha256',_body_sha,
        'pdf_sha256',_pdf_sha,'page_count',_pages,'identity_basis',basis,
        'fetched_at',_fetched_at,'temporal_validity','unknown'))
  ON CONFLICT ((metadata->>'body_sha256')) WHERE metadata @> '{"design_b":true}'
  DO NOTHING
  RETURNING id INTO doc;

  IF doc IS NULL THEN
    -- Concurrent workers converge on one row. Re-observing identical text
    -- elsewhere must not refresh the recorded URL or replace its provenance.
    SELECT id INTO STRICT doc FROM public.legal_documents
      WHERE metadata @> '{"design_b":true}' AND metadata->>'body_sha256' = _body_sha;
    UPDATE public.legal_documents
      SET scraped_at = _fetched_at,
          metadata = metadata || jsonb_build_object('fetched_at', _fetched_at)
      WHERE id = doc AND source_url = _url AND metadata->>'pdf_sha256' = _pdf_sha
        AND scraped_at < _fetched_at;
    RETURN doc;
  END IF;

  -- Bounded windows with 160 characters of overlap. Cut by SQL characters,
  -- not bytes; retain the original canonical full text for verification.
  INSERT INTO public.legal_document_chunks(document_id,chunk_index,content)
    SELECT doc, n, substr(_body, 1 + 1440*n, 1600)
    FROM generate_series(0, (greatest(length(_body)-1600,0)+1439)/1440) AS n;
  RETURN doc;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.design_b_store_public_read(text,text,text,text,text,text,text,integer,timestamptz)
FROM PUBLIC, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.design_b_store_public_read(text,text,text,text,text,text,text,integer,timestamptz)
TO service_role;

-- Internal design B. Only service_role may store an approved public read.
-- Reuse the existing RLS-protected tables, without an embedding job, model
-- call or new user-visible read grant. Chunks and source commit together.
CREATE UNIQUE INDEX design_b_public_version
ON public.legal_documents ((metadata->>'body_sha256'))
WHERE metadata @> '{"design_b":true}';
--> statement-breakpoint
-- Empty, operator-controlled registry. An entry attests to review of the
-- publisher, privacy and perpetual shared indexing rights for that path.
-- expires_at closes the acquisition window, not the license to keep copies.
CREATE TABLE public.design_b_reuse_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family text NOT NULL CHECK (family IN ('other_il_judgments','academic_articles','official_guidance','foreign_primary')),
  host text NOT NULL CHECK (host ~ '^[a-z0-9][a-z0-9.-]+[.][a-z]{2,}$'),
  path_scope text NOT NULL CHECK (path_scope ~ '^/[a-zA-Z0-9_-][a-zA-Z0-9_./-]*$' AND path_scope !~ '//|[.][.]'),
  publisher text NOT NULL CHECK (length(publisher) BETWEEN 4 AND 150 AND publisher = btrim(publisher)),
  rights text NOT NULL CHECK (rights IN ('cc-by-4.0','cc0-1.0','public-domain','licensed')),
  CHECK (family = 'academic_articles' OR rights IN ('public-domain','licensed')),
  rights_reference text NOT NULL CHECK (rights_reference ~ '^https://[^[:space:]]{5,250}$'),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at > reviewed_at),
  UNIQUE (host, path_scope)
);
--> statement-breakpoint
ALTER TABLE public.design_b_reuse_permissions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.design_b_reuse_permissions FROM PUBLIC, anon, authenticated, service_role;
--> statement-breakpoint
GRANT SELECT ON public.design_b_reuse_permissions TO service_role;
--> statement-breakpoint
CREATE FUNCTION public.design_b_store_public_read(
  _family text, _url text, _title text, _case_number text, _body text,
  _body_sha text, _pdf_sha text, _pages integer, _fetched_at timestamptz,
  _permission_id uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  doc uuid;
  kind text;
  basis text;
  permission public.design_b_reuse_permissions%ROWTYPE;
  html boolean := _pages IS NULL AND _pdf_sha IS NULL;
BEGIN
  -- Also guard the function body against a later blanket grant to clients.
  IF current_user <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF ((html OR (_pages BETWEEN 1 AND 1000 AND _pdf_sha ~ '^[0-9a-f]{64}$'))
      AND length(_title) BETWEEN 3 AND 160
      AND length(_url) BETWEEN 1 AND 350 AND length(_body) BETWEEN 400 AND 199999
      AND _body_sha = encode(sha256(convert_to(_body,'UTF8')), 'hex')
      AND _fetched_at BETWEEN now() - interval '1 day' AND now() + interval '5 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid read' USING ERRCODE = '22023';
  END IF;

  IF _family = 'knesset_lsr' AND NOT html AND _permission_id IS NULL AND _case_number IS NULL
      AND _url ~ '^https://fs\.knesset\.gov\.il/([0-9]{1,2})/law/\1_lsr_[0-9]{1,10}\.[Pp][Dd][Ff]$'
      AND _title ~ '^חוק[ ־-]' AND strpos(left(_body,1500),_title) > 0 THEN
    kind := 'israeli_law';
    basis := 'statute_title_present_in_body';
  ELSIF _family = 'supreme_judgments' AND NOT html AND _permission_id IS NULL AND _case_number ~ '^[0-9]{1,6}/[0-9]{2}$'
      AND _url ~ '^https://supremedecisions\.court\.gov\.il/Home/Download\?path=(HebrewVerdicts|NetVerdicts)[0-9A-Za-z/%-]+&fileName=[a-zA-Z0-9_.]{1,32}&type=[24]$'
      AND _title ~ '^[א-ת"]{2,8} [0-9]{1,6}/[0-9]{2}$'
      AND right(_title,length(_case_number)+1) = ' ' || _case_number
      AND strpos(left(_body,1500),'בית המשפט העליון') > 0 THEN
    kind := 'caselaw';
    basis := 'docket_present_in_body';
  ELSIF _permission_id IS NOT NULL
      AND _url ~ '^https://[a-z0-9.-]+/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/?$' THEN
    -- Recheck inside the same transaction. A stale route or lapsed approval
    -- cannot be rescued by a caller-supplied family label.
    SELECT * INTO permission FROM public.design_b_reuse_permissions p
      WHERE p.id = _permission_id AND p.family = _family
        AND p.reviewed_at <= _fetched_at AND p.expires_at > greatest(clock_timestamp(),_fetched_at)
        AND (CASE WHEN right(p.path_scope,1) = '/'
             THEN starts_with(_url,'https://' || p.host || p.path_scope)
             ELSE _url = 'https://' || p.host || p.path_scope END)
        AND strpos(left(_body,1800),p.publisher) > 0
        -- A second overlapping approval could have appeared since the read.
        AND NOT EXISTS (
          SELECT 1 FROM public.design_b_reuse_permissions other
          WHERE other.id <> p.id AND other.host = p.host
            AND other.expires_at > clock_timestamp()
            AND (CASE WHEN right(other.path_scope,1) = '/'
                 THEN starts_with(_url,'https://' || other.host || other.path_scope)
                 ELSE _url = 'https://' || other.host || other.path_scope END)
        );
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Publication permission unavailable' USING ERRCODE = '42501';
    END IF;
    IF _family = 'other_il_judgments'
        AND _case_number ~ '^[0-9]{1,6}-(0[1-9]|1[0-2])-[0-9]{2}$'
        AND right(_title,length(_case_number)+1) = ' ' || _case_number
        AND strpos(replace(left(_body,1800),'/','-'),_case_number) > 0
        AND left(_body,1800) ~ 'פסק[[:space:]־-]+דין' THEN
      kind := 'caselaw';
      basis := 'court_and_docket_in_body';
    ELSIF _case_number IS NULL AND strpos(left(_body,1800),_title) > 0 THEN
      CASE _family
        WHEN 'academic_articles' THEN kind := 'academic'; basis := 'journal_and_doi_in_body';
        WHEN 'official_guidance' THEN kind := 'official_guidance'; basis := 'issuer_and_heading_in_body';
        WHEN 'foreign_primary' THEN kind := 'foreign_primary'; basis := 'publisher_and_identifier_in_body';
        ELSE RAISE EXCEPTION 'Wrong publication class' USING ERRCODE = '22023';
      END CASE;
    ELSE
      RAISE EXCEPTION 'Missing publication identity' USING ERRCODE = '22023';
    END IF;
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
    (kind,_title,_title,_case_number,_body,_url,CASE WHEN NOT html THEN _url END,_fetched_at,'complete',
      jsonb_strip_nulls(jsonb_build_object('design_b', true,'reuse_family',_family,'body_sha256',_body_sha,
        'pdf_sha256',_pdf_sha,'page_count',_pages,'identity_basis',basis,
        'format',CASE WHEN html THEN 'html' ELSE 'pdf' END,'permission_id',_permission_id,
        'publisher',permission.publisher,'reuse_rights',permission.rights,
        'permission_reviewed_at',permission.reviewed_at,
        'fetched_at',_fetched_at,'temporal_validity','unknown')))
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
      WHERE id = doc AND source_url = _url AND metadata->>'pdf_sha256' IS NOT DISTINCT FROM _pdf_sha
        AND metadata->>'permission_id' IS NOT DISTINCT FROM _permission_id::text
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
REVOKE ALL ON FUNCTION public.design_b_store_public_read(text,text,text,text,text,text,text,integer,timestamptz,uuid)
FROM PUBLIC, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.design_b_store_public_read(text,text,text,text,text,text,text,integer,timestamptz,uuid)
TO service_role;

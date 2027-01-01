-- Internal Design B discovery and version-pinned reads. The private schema
-- stays outside PostgREST. No indexing, permission changes on source data,
-- writes or automatic retrieval of a remote document.
CREATE FUNCTION public.design_b_corpus_lookup(p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  kind text := p_request->>'kind';
  on_day date;
  terms tsquery;
  answer jsonb;
BEGIN
  IF current_user <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF (jsonb_typeof(p_request) = 'object' AND length(p_request::text) <= 4096
      AND kind IN ('law','judgment','search','read')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid request' USING ERRCODE = '22023';
  END IF;

  IF kind = 'law' THEN
    IF (length(p_request->>'law_key') BETWEEN 4 AND 500
        AND (p_request->>'year' IS NULL OR p_request->>'year' ~ '^(18|19|20)[0-9]{2}$')
        AND (p_request->>'as_of' IS NULL OR p_request->>'as_of' ~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$')
        AND (p_request->>'section' IS NOT NULL OR coalesce(p_request->>'subsection','') = '')) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid title, date or provision' USING ERRCODE = '22023';
    END IF;
    on_day := (p_request->>'as_of')::date;
  ELSIF kind = 'search' THEN
    IF (length(btrim(p_request->>'words')) BETWEEN 1 AND 300) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid search' USING ERRCODE = '22023';
    END IF;
    terms := plainto_tsquery('simple',p_request->>'words');
  END IF;

  -- Match the private lookup rules in corpus/lookup.ts. In particular, a
  -- missing section must never hide a second edition of the same title.
  WITH ranked AS (
    SELECT DISTINCT ON (document_id) document_id, part,
           ts_rank(to_tsvector('simple',display_text),terms) AS score
      FROM research_corpus.discovery
     WHERE kind = 'search' AND to_tsvector('simple',display_text) @@ terms
     ORDER BY document_id,score DESC,part
  ), matches AS (
    SELECT i.document_id, NULL::text AS number, NULL::text AS proceeding,
           NULL::integer AS part, 0::real AS score
      FROM research_corpus.documents i
     WHERE kind = 'law' AND i.law_key = p_request->>'law_key'
       AND (p_request->>'year' IS NULL OR i.title_year = (p_request->>'year')::smallint)
       AND (p_request->>'edition_detail' IS NULL OR i.edition_detail = p_request->>'edition_detail')
       AND CASE WHEN p_request->>'edition' IS NULL THEN i.edition <> 'amendment'
                ELSE i.edition = p_request->>'edition' END
       AND (on_day IS NULL OR EXISTS (
         SELECT 1 FROM research_corpus.edition_reviews r
          WHERE r.document_id = i.document_id AND r.stamp = i.stamp
            AND r.law_key = i.law_key AND r.edition = i.edition
            AND r.valid_from <= on_day AND on_day < r.valid_until
       ))
    UNION ALL
    SELECT k.document_id,k.number,k.proceeding,0,0
      FROM research_corpus.dockets k JOIN research_corpus.documents i USING (document_id)
     WHERE kind = 'judgment' AND k.number = p_request->>'number'
       AND (coalesce(p_request->>'proceeding','') = '' OR k.proceeding = p_request->>'proceeding')
       AND (p_request->>'court' IS NULL OR i.court_qualifier = p_request->>'court')
    UNION ALL
    SELECT document_id,NULL,NULL,part,score FROM ranked
    UNION ALL
    SELECT document_id,NULL,NULL,NULL,0 FROM research_corpus.documents
     WHERE kind = 'read' AND document_id = (p_request->>'id')::uuid AND stamp = p_request->>'stamp'
    ORDER BY score DESC,document_id,proceeding
  ), fresh AS (
    -- Stream ranked IDs through the version check. Keep this lateral
    -- boundary so a common word only hashes bodies until six fresh results
    -- have been found. Stale rows do not consume any of the six slots.
    SELECT checked.*,m.number,m.proceeding,m.part,m.score
      FROM matches m
      CROSS JOIN LATERAL (
        SELECT v.*,i.warnings,i.edition,i.full_title,i.title_year,i.year_basis,
               i.reading_order,i.decision_on,i.court_qualifier
          FROM research_corpus.documents i
          JOIN research_corpus.source_versions v ON v.id = i.document_id AND v.stamp = i.stamp
         WHERE i.parser_version = 2 AND i.document_id = m.document_id
         OFFSET 0
      ) checked
     ORDER BY m.score DESC,m.document_id,m.proceeding
     LIMIT 6
  )
  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'id',f.id,'stamp',f.stamp,'title',f.title,'source_url',f.source_url,'source_type',f.source_type,
      'body_sha256',encode(sha256(convert_to(f.content,'UTF8')),'hex'),
      'warnings',f.warnings,'edition',f.edition,'full_title',f.full_title,
      'title_year',f.title_year,'year_basis',f.year_basis,'reading_order',f.reading_order,
      'decision_on',f.decision_on,'court_qualifier',f.court_qualifier,
      'section',p.section,'subsection',p.subsection,'number',f.number,'proceeding',f.proceeding,
      'snippet',CASE
        WHEN kind = 'law' AND p.section IS NOT NULL THEN
          substr(f.content,p.start_char+1,least(500,p.end_char-p.start_char))
        WHEN kind = 'search' THEN
          left(ts_headline('simple',d.display_text,terms,
            'StartSel=" ", StopSel=" ", MaxWords=45, MinWords=12, MaxFragments=2'),500)
        WHEN kind = 'judgment' THEN left(d.display_text,500)
      END
    ) || CASE WHEN kind = 'read' THEN
      jsonb_build_object(
        'content',f.content,'case_number',f.case_number,'citation',f.citation,
        'decision_date',f.decision_date,'ingestion_status',src.ingestion_status,
        'metadata',jsonb_strip_nulls(jsonb_build_object(
          'design_b',src.metadata->'design_b','fetched_at',src.metadata->'fetched_at',
          'body_sha256',src.metadata->'body_sha256','identity_basis',src.metadata->'identity_basis',
          'reuse_family',src.metadata->'reuse_family'
        ))
      ) ELSE '{}'::jsonb END ORDER BY f.score DESC,f.id,f.proceeding
    ),'[]'::jsonb) INTO answer
    FROM fresh f
    LEFT JOIN research_corpus.provisions p
      ON kind = 'law' AND p.document_id = f.id AND p.section = p_request->>'section'
     AND p.subsection = coalesce(p_request->>'subsection','')
    LEFT JOIN research_corpus.discovery d ON d.document_id = f.id AND d.part = f.part
    LEFT JOIN public.legal_documents src ON kind = 'read' AND src.id = f.id;
  RETURN answer;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.design_b_corpus_lookup(jsonb) FROM PUBLIC, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.design_b_corpus_lookup(jsonb) TO service_role;

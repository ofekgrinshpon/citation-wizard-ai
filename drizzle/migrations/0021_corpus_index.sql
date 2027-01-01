-- Derived discovery data only. No writes, triggers or column changes on the library.
CREATE SCHEMA research_corpus;
--> statement-breakpoint
REVOKE ALL ON SCHEMA research_corpus FROM PUBLIC, anon, authenticated;
--> statement-breakpoint
GRANT USAGE ON SCHEMA research_corpus TO service_role;
--> statement-breakpoint
-- Apply the caller's existing document privileges. The stamp includes every
-- field used for indexing and display. Replacing a PDF at the same URL or
-- editing its metadata invalidates previous references before any rebuild.
CREATE VIEW research_corpus.source_versions WITH (security_invoker = true) AS
  SELECT d.id, d.source_type, d.title, d.citation, d.case_number, d.decision_date,
         d.source_url, d.content,
         encode(sha256(convert_to(jsonb_build_array(d.source_type, d.title, d.citation,
           d.case_number, d.decision_date, d.source_url, d.content)::text,'UTF8')),'hex') AS stamp
    FROM public.legal_documents d
   WHERE d.source_type IN ('israeli_law','caselaw','supreme_court_il')
     AND d.ingestion_status = 'complete' AND length(btrim(d.content)) > 0;
--> statement-breakpoint
CREATE TABLE research_corpus.documents (
  document_id uuid PRIMARY KEY REFERENCES public.legal_documents(id) ON DELETE CASCADE,
  stamp text NOT NULL CHECK (stamp ~ '^[0-9a-f]{64}$'),
  parser_version integer NOT NULL CHECK (parser_version > 0),
  law_key text,
  edition_detail text,
  full_title text,
  title_year smallint CHECK (title_year BETWEEN 1800 AND 2099),
  year_basis text CHECK (year_basis IN ('catalogue','heading','corroborated','unknown','conflict')),
  CHECK ((title_year IS NOT NULL) = coalesce(year_basis IN ('catalogue','heading','corroborated'),false)),
  court_qualifier text,
  edition text NOT NULL CHECK (edition IN
    ('original','historical','consolidated','amendment','unknown','judgment')),
  decision_on date,
  reading_order text NOT NULL CHECK (reading_order IN ('unchanged','reordered','review')),
  warnings text[] NOT NULL,
  indexed_at timestamptz NOT NULL DEFAULT now(),
  CHECK (edition = 'judgment' OR decision_on IS NULL),
  CHECK (edition <> 'judgment' OR law_key IS NULL)
);
--> statement-breakpoint
CREATE INDEX corpus_law ON research_corpus.documents (law_key, edition, title_year);
--> statement-breakpoint
CREATE TABLE research_corpus.provisions (
  document_id uuid NOT NULL REFERENCES research_corpus.documents ON DELETE CASCADE,
  section text NOT NULL CHECK (section ~ '^[1-9][0-9]{0,2}([א-ת]{1,2}[0-9]{0,2})?$'),
  subsection text NOT NULL,
  -- Zero-based, half-open PostgreSQL character positions, not byte offsets.
  start_char integer NOT NULL CHECK (start_char >= 0),
  end_char integer NOT NULL CHECK (end_char > start_char),
  PRIMARY KEY (document_id, section, subsection)
);
--> statement-breakpoint
CREATE TABLE research_corpus.dockets (
  document_id uuid NOT NULL REFERENCES research_corpus.documents ON DELETE CASCADE,
  number text NOT NULL,
  proceeding text NOT NULL,
  PRIMARY KEY (number, proceeding, document_id)
);
--> statement-breakpoint
CREATE INDEX corpus_dockets_by_doc ON research_corpus.dockets (document_id);
--> statement-breakpoint
-- The language-neutral text index includes Hebrew. Reordered text is only
-- used for discovery and display. A result is never a verified quote.
CREATE TABLE research_corpus.discovery (
  document_id uuid NOT NULL REFERENCES research_corpus.documents ON DELETE CASCADE,
  part integer NOT NULL CHECK (part >= 0),
  display_text text NOT NULL,
  PRIMARY KEY (document_id, part)
);
--> statement-breakpoint
CREATE INDEX corpus_discovery_terms ON research_corpus.discovery
  USING gin (to_tsvector('simple',display_text));
--> statement-breakpoint
-- Reviewed edition coverage, never a guess from publication or download time.
-- [from, until) is an explicit, finite period. Only a database operator can
-- attest to coverage. Reviews remain tied to one particular source revision.
CREATE TABLE research_corpus.edition_reviews (
  document_id uuid NOT NULL REFERENCES public.legal_documents(id) ON DELETE CASCADE,
  stamp text NOT NULL CHECK (stamp ~ '^[0-9a-f]{64}$'),
  law_key text NOT NULL CHECK (length(btrim(law_key)) > 0),
  edition text NOT NULL CHECK (edition IN ('original','historical','consolidated')),
  valid_from date NOT NULL CHECK (isfinite(valid_from)),
  valid_until date NOT NULL CHECK (isfinite(valid_until) AND valid_until > valid_from),
  evidence text NOT NULL CHECK (length(btrim(evidence)) BETWEEN 8 AND 500),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, stamp)
);
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA research_corpus FROM PUBLIC, anon, authenticated, service_role;
--> statement-breakpoint
GRANT SELECT ON ALL TABLES IN SCHEMA research_corpus TO service_role;
--> statement-breakpoint
GRANT INSERT, DELETE ON research_corpus.documents, research_corpus.provisions,
  research_corpus.dockets, research_corpus.discovery TO service_role;

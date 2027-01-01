/** Candidate retrieval only. Nothing here chooses an authority for the agent,
 * verifies a proposition, or changes a search budget or the live web path. */
import { type Edition, editionDetail, editions, lawKey, requireDate, classifyEdition, titleYear, type YearBasis } from "./editions.ts";
import { courtQualifier, docketKey, proceedingKey } from "./judgments.ts";
import { relatedPublications } from "./publications.ts";
import { freshJoin, type Reader } from "./indexer.ts";

interface Candidate {
  id: string;
  stamp: string;
  title: string;
  source_url: string | null;
  warnings: string[];
}

export interface LawCandidate extends Candidate {
  edition: Edition;
  full_title: string;
  title_year: number | null;
  year_basis: YearBasis;
  /** Separate context from the original, never silently expand the quoted span. */
  parent_text: string | null;
  parent_start_char: number | null;
  parent_end_char: number | null;
  section: string | null;
  subsection: string | null;
  start_char: number | null;
  end_char: number | null;
  source_text: string | null;
  valid_from: string | null;
  valid_until: string | null;
  evidence: string | null;
}

export interface LawRequest {
  title: string;
  edition?: Edition;
  /** YYYY-MM-DD. Uses reviewed edition coverage, not article-level applicability. */
  asOf?: string;
  section?: string;
  subsection?: string;
}

function provisionKey(section: string, sub: string) {
  const m = /^(?:סעיף\s+)?([1-9]\d{0,2}(?:[א-ת]{1,2}\d{0,2})?)((?:\s*\([א-ת\d]{1,5}\)){0,2})$/u.exec(section.trim());
  if (!m || (m[2] && sub)) throw new Error("Invalid section");
  const path = m[2] ? [...m[2].matchAll(/\(([א-ת\d]+)\)/gu)].map(t => t[1]).join("/") : sub.trim();
  if (path && !/^[א-ת\d]{1,5}(?:\/[א-ת\d]{1,5})?$/u.test(path)) throw new Error("Invalid subsection");
  return [m[1], path];
}

export async function lookupLaw(db: Reader, request: LawRequest) {
  const name = lawKey(request.title);
  if (!name || request.title.length > 600 || (request.edition !== undefined && !editions.includes(request.edition))) {
    throw new Error("Invalid statute");
  }
  if (request.subsection !== undefined && !request.section) throw new Error("Missing section");
  const [section, sub] = request.section === undefined ? [null, ""] : provisionKey(request.section, request.subsection ?? "");
  const date = request.asOf === undefined ? null : requireDate(request.asOf);
  const explicit = classifyEdition(request.title).edition;
  const edition = request.edition ?? (explicit === "unknown" ? null : explicit);
  if (explicit !== "unknown" && edition !== explicit) throw new Error("Conflicting edition");
  const detail = editionDetail(request.title);
  const year = titleYear(request.title);
  // Match reviews to the precise source and the indexed law. Keep a document
  // with a missing section in the candidate set, so gaps cannot resolve ties.
  const { rows } = await db.query<LawCandidate>(`
    select v.id,v.stamp,v.title,v.source_url,i.warnings,i.edition,
           i.full_title,i.title_year,i.year_basis,
           parent.start_char as parent_start_char,parent.end_char as parent_end_char,
           substring(v.content from parent.start_char+1 for parent.end_char-parent.start_char) as parent_text,
           p.section,p.subsection,p.start_char,p.end_char,
           substring(v.content from p.start_char+1 for p.end_char-p.start_char) as source_text,
           r.valid_from::text,r.valid_until::text,r.evidence
      from research_corpus.documents i ${freshJoin}
      left join research_corpus.edition_reviews r
        on r.document_id=i.document_id and r.stamp=i.stamp
       and r.law_key=i.law_key and r.edition=i.edition
      left join research_corpus.provisions p
        on p.document_id=i.document_id and p.section=$2 and p.subsection=$3
      left join research_corpus.provisions parent
        on parent.document_id=p.document_id and parent.section=p.section and p.subsection<>''
       and parent.subsection=case when strpos(p.subsection,'/')>0 then split_part(p.subsection,'/',1) else '' end
       and parent.start_char <= p.start_char and parent.end_char >= p.end_char
     where i.law_key=$1 and ($4::text is null or i.edition=$4)
       and ($4::text is not null or i.edition <> 'amendment')
       and ($7::text is null or i.edition_detail=$7)
       and ($5::date is null or (r.valid_from <= $5 and $5 < r.valid_until))
       and ($6::smallint is null or i.title_year=$6)
     order by v.id limit 51`, [name, section, sub, edition, date, year, detail]);
  return {
    status: !rows.length ? (date ? "no_reviewed_edition" : "missing")
      : rows.length > 1 ? "ambiguous"
      : rows[0].year_basis === "conflict" ? "ambiguous"
      : section && !rows[0].section ? "section_missing" : "candidate",
    // Historical sources are leads only. Never turn a missing, unreviewed
    // or conflicting edition into a successful exact lookup.
    related_publications: relatedPublications(request.title),
    dateBasis: date && rows.length ? "reviewed_edition_only" : "unverified",
    candidates: rows.slice(0, 50),
    truncated: rows.length > 50,
  };
}

interface CaseCandidate extends Candidate {
  number: string;
  proceeding: string;
  decision_on: string | null;
  supplied_date: string | null;
  court_qualifier: string | null;
  reading_order: string;
}

export async function lookupJudgment(db: Reader, query: string) {
  const number = docketKey(query);
  if (!number) throw new Error("Invalid docket");
  const kind = proceedingKey(query);
  const court = courtQualifier(query);
  if (query.includes("(") && !court) throw new Error("Missing court qualifier");
  const { rows } = await db.query<CaseCandidate>(`
    select v.id,v.title,v.source_url,v.stamp,k.number,k.proceeding,i.court_qualifier,i.warnings,
           i.decision_on::text,v.decision_date supplied_date,i.reading_order
      from research_corpus.dockets k
      join research_corpus.documents i using (document_id)
      ${freshJoin}
     where k.number=$1 and ($2='' or k.proceeding=$2)
     and ($3::text is null or i.court_qualifier=$3)
     order by v.id limit 51`, [number, kind, court]);
  return {
    status: !rows.length ? "missing" : rows.length > 1 ? "ambiguous" : "candidate",
    candidates: rows.slice(0, 50),
    truncated: rows.length > 50,
  };
}

/** Ranked snippets are for navigation. Use id and stamp to open the raw body. */
export async function searchCorpus(db: Reader, words: string, limit = 6) {
  if (words.length > 300 || !words.trim() || !Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new Error("Invalid corpus search");
  }
  const { rows } = await db.query<Candidate & {
    display_text: string; part: number; reading_order: string; discovery_only: true;
  }>(`
    with ranked as (
      select distinct on (document_id) document_id, part,
        ts_rank(to_tsvector('simple',display_text), plainto_tsquery('simple',$1)) score
      from research_corpus.discovery
      where to_tsvector('simple',display_text) @@ plainto_tsquery('simple',$1)
      order by document_id,score desc,part
    )
    select v.id,v.title,v.stamp,v.source_url,i.reading_order,i.warnings,
           d.part,d.display_text,true discovery_only
      from ranked a join research_corpus.documents i using (document_id)
      ${freshJoin}
      join research_corpus.discovery d on d.document_id=a.document_id and d.part=a.part
     order by a.score desc,a.document_id limit $2`, [words, limit]);
  return rows;
}

export async function readOriginal(db: Reader, id: string, stamp: string) {
  const { rows } = await db.query<Candidate & { content: string }>(`
    select v.id,v.stamp,v.title,v.source_url,i.warnings,v.content
      from research_corpus.documents i ${freshJoin}
     where i.document_id=$1 and i.stamp=$2`, [id, stamp]);
  return rows[0] ?? null;
}

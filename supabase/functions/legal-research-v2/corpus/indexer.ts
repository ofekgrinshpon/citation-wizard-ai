/** Caller-supplied PostgreSQL connection only. No endpoint, credentials,
 * provider, automatic job or global settings. One transaction per document. */
import { classifyEdition, editionDetail, identifyTitle } from "./editions.ts";
import { judgmentFacts, courtQualifier } from "./judgments.ts";
import { readingOrder } from "./readingOrder.ts";
import { indexProvisions, type Provision } from "./statutes.ts";

export interface Reader {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
export interface Database extends Reader {
  transaction<T>(callback: (tx: Reader) => Promise<T>): Promise<T>;
}
interface InputRow {
  id: string;
  stamp: string;
  title: string;
  citation: string;
  case_number: string | null;
  decision_date: string | null;
  source_type: string;
  source_url: string | null;
  content: string;
  fresh: boolean;
}

// Increment on changes to extraction rules. Original text and chunks remain untouched.
export const PARSER_VERSION = 2;
export const freshJoin = `join research_corpus.source_versions v
  on v.id=i.document_id and v.stamp=i.stamp and i.parser_version=${PARSER_VERSION}`;

// PostgreSQL substring indexes Unicode scalar values. JS regex offsets count
// UTF-16 code units. Walk the text once even for a law with many subsections.
function positions(body: string, spans: Provision[]) {
  const offsets = new Map<number, number>();
  const keys = new Set(spans.flatMap(s => [s.start, s.end]));
  let utf16 = 0, scalars = 0;
  for (const k of [...keys].sort((a, b) => a - b)) {
    if (k < 0 || k > body.length || !Number.isInteger(k)) throw new Error("Invalid offset");
    while (utf16 < k) {
      utf16 += body.codePointAt(utf16)! > 0xffff ? 2 : 1;
      scalars++;
    }
    if (utf16 !== k) throw new Error("Split surrogate pair");
    offsets.set(k, scalars);
  }
  return spans.map(s => ({
    section: s.section, subsection: s.subsection,
    start_char: offsets.get(s.start)!, end_char: offsets.get(s.end)!,
  }));
}

// Bounded, overlapping fragments for retrieval. Never use a fragment as a
// section boundary. This also keeps a long judgment below tsvector limits.
function fragments(text: string) {
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + 1800, text.length);
    if (end < text.length) {
      const tail = text.slice(start + 1401, end + 1);
      const gap = Math.max(tail.lastIndexOf(" "), tail.lastIndexOf("\n"));
      if (gap >= 0) end = start + 1401 + gap;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    parts.push(text.slice(start, end));
    if (end === text.length) break;
    start = end - 120;
    if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
  }
  return parts;
}

function projection(row: InputRow) {
  const law = row.source_type === "israeli_law";
  const tag = law ? classifyEdition(row.title, row.source_url) : undefined;
  const identity = law ? identifyTitle(row.title, row.content) : undefined;
  const facts = law ? undefined : judgmentFacts(row);
  const visual = law ? undefined : readingOrder(row.content);
  const provisions = law ? indexProvisions(row.content) : undefined;
  const courts = new Set(law ? [] : [row.case_number, row.title, row.citation, ...row.content.slice(0, 500).split("\n").slice(0, 2)]
    .map(label => courtQualifier(label ?? "")).filter(Boolean));
  const warnings = [
    ...tag?.warnings ?? [], ...identity?.warnings ?? [], ...facts?.warnings ?? [],
    ...visual?.warnings ?? [], ...provisions?.warnings ?? [],
  ];
  if (courts.size > 1) warnings.push("court_qualifier_conflict");
  return {
    identity,
    detail: law ? editionDetail(row.title) : null,
    court: courts.size === 1 ? [...courts][0] : null,
    lawKey: tag?.lawKey ?? null,
    edition: tag?.edition ?? "judgment",
    decision: facts?.decisionDate ?? null,
    order: visual?.status ?? "unchanged",
    warnings: [...new Set(warnings)],
    dockets: courts.size > 1 ? [] : facts?.dockets ?? [],
    spans: positions(row.content, provisions?.spans ?? []),
    parts: fragments(visual?.text ?? row.content),
  };
}

async function replace(tx: Reader, row: InputRow, data: ReturnType<typeof projection>) {
  const id = row.id;
  await tx.query("delete from research_corpus.documents where document_id=$1", [id]);
  await tx.query(`insert into research_corpus.documents
    (document_id,stamp,parser_version,law_key,edition,decision_on,reading_order,warnings,edition_detail,court_qualifier,
     full_title,title_year,year_basis)
    values ($1,$2,$3,$4,$5,$6,$7,array(select jsonb_array_elements_text($8::jsonb)),$9,$10,$11,$12,$13)`,
    [id, row.stamp, PARSER_VERSION, data.lawKey, data.edition, data.decision,
      data.order, JSON.stringify(data.warnings),data.detail,data.court,
      data.identity?.fullTitle ?? null, data.identity?.year ?? null, data.identity?.basis ?? null]);
  if (data.spans.length) {
    await tx.query(`insert into research_corpus.provisions
      select $1, section, subsection, start_char, end_char from jsonb_to_recordset($2::jsonb)
      as p(section text, subsection text, start_char int, end_char int)`, [id, JSON.stringify(data.spans)]);
  }
  if (data.dockets.length) {
    await tx.query(`insert into research_corpus.dockets
      select $1, number, proceeding from jsonb_to_recordset($2::jsonb)
      as k(number text, proceeding text)`, [id, JSON.stringify(data.dockets)]);
  }
  await tx.query(`insert into research_corpus.discovery
    select $1, ord-1, part from jsonb_array_elements_text($2::jsonb)
    with ordinality as x(part,ord)`, [id, JSON.stringify(data.parts)]);
}

export interface BatchOptions {
  after?: string | null;
  limit?: number;
  /** The default is read-only, even for a client with write privileges. */
  mode?: "inspect" | "build";
  force?: boolean;
}

/** Keyset pagination avoids loading the whole library. Resume with nextAfter.
 * Re-scan from the beginning periodically for new IDs below an earlier cursor. */
export async function indexBatch(db: Database, options: BatchOptions = {}) {
  const limit = options.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid batch size");
  const build = options.mode === "build";
  const ids = (await db.query<{ id: string }>(`
    select id from research_corpus.source_versions
    where ($1::uuid is null or id > $1) order by id limit $2`,
  [options.after ?? null, limit + 1])).rows;
  const report = {
    scanned: 0, written: 0, unchanged: 0, unavailable: 0, sections: 0, subsections: 0,
    docketKeys: 0, dated: 0, reordered: 0, warnings: {} as Record<string, number>,
    nextAfter: ids.length > limit ? ids[limit - 1].id : null,
  };
  for (const { id } of ids.slice(0, limit)) {
    const record = await db.transaction(async tx => {
      const row = (await tx.query<InputRow>(`
        select v.*, (i.stamp=v.stamp and i.parser_version=$2) fresh
        from research_corpus.source_versions v
        left join research_corpus.documents i on i.document_id=v.id
        where v.id=$1`, [id, PARSER_VERSION])).rows[0];
      if (!row) return "unavailable";
      if (build && row.fresh && !options.force) return "unchanged";
      const data = projection(row);
      if (build) await replace(tx, row, data);
      return data;
    });
    report.scanned++;
    if (typeof record === "string") { report[record]++; continue; }
    if (build) report.written++;
    for (const span of record.spans) report[span.subsection ? "subsections" : "sections"]++;
    report.docketKeys += record.dockets.length;
    if (record.decision) report.dated++;
    if (record.order === "reordered") report.reordered++;
    for (const warning of record.warnings) report.warnings[warning] = (report.warnings[warning] ?? 0) + 1;
  }
  return report;
}

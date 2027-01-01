/** Service-only index adapter for Design B. A hit is a navigation aid.
 * The agent opens the exact revision separately through fetch. */
import type { ExpectedAuthorityIdentity, SearchResult } from "../types.ts";
import type { SupabaseClient } from "../shared/primitives.ts";
import { classifyEdition, editionDetail, titleYear, requireDate } from "../corpus/editions.ts";
import { courtQualifier, docketKey, proceedingKey } from "../corpus/judgments.ts";
import { provisionKey } from "../corpus/statutes.ts";
import { relatedPublications } from "../corpus/publications.ts";
import { authorityKeyOf } from "./acquisitionLedger.ts";
import { isCorpusId, publicCandidateUrl } from "./corpusHandle.ts";

type Plan =
  | { kind: "law"; law_key: string; edition: string | null; edition_detail: string | null; year: number | null;
      section: string | null; subsection: string; as_of: string | null }
  | { kind: "judgment"; number: string; proceeding: string; court: string | null }
  | { kind: "search"; words: string };

export type IndexStatus = "candidate" | "ambiguous" | "section_missing" | "no_reviewed_edition" |
  "missing" | "unavailable" | "invalid_request";
export interface IndexHints {
  index_status?: IndexStatus;
  related_publications?: { title: string; form: string; url: string; discovery_only: true; coverage: "unreviewed" }[];
}
export interface IndexPage extends IndexHints {
  results: SearchResult[];
  /** Don't silently discard a request for a particular version. */
  qualified: boolean;
  /** Never let a discovery preview alone suppress a live search. */
  preflight: boolean;
}

interface Parsed {
  plan: Plan;
  identity?: ExpectedAuthorityIdentity;
}

/** Keep statute title, locator, edition label and date distinct. Free
 * keywords are full-text searches. Only a complete key is a docket. */
function parse(raw: string): Parsed {
  const query = raw.replace(/\s+/gu, " ").trim();
  const number = docketKey(query);
  if (number) {
    const court = courtQualifier(query);
    if (query.includes("(") && !court) throw new Error("invalid court");
    return { plan: { kind: "judgment", number, proceeding: proceedingKey(query), court }, identity: { docket: query } };
  }
  const date = /\s+נכון ליום (\S+)$/u.exec(query);
  const as_of = date ? requireDate(date[1]) : null;
  const original = query.startsWith("נוסח מקורי ");
  const name = query.slice(0, date?.index).replace(/^נוסח מקורי /u, "");
  const before = /^סעיף (\d.{0,32}?) ל(.+)$/u.exec(name);
  const after = /^(.+?) סעיף (\d.{0,32})$/u.exec(name);
  const statute = (before?.[2] ?? after?.[1] ?? name).trim();
  if (!/^(?:חוק|פקודת|תקנות)(?:[-־: ]|$)/u.test(statute)) {
    if (date || original || /נכון ליום/u.test(name) || !query || query.length > 300) throw new Error("invalid request");
    return { plan: { kind: "search", words: query } };
  }
  if (statute.length > 600 || /נכון ליום/u.test(statute)) throw new Error("invalid statute");
  const label = before?.[1] ?? after?.[2];
  const [section, subsection] = label ? provisionKey(label) : [null, ""];
  const form = classifyEdition(statute);
  if (!form.lawKey || (original && form.edition !== "unknown" && form.edition !== "original")) {
    throw new Error("invalid edition");
  }
  return {
    plan: { kind: "law", law_key: form.lawKey, year: titleYear(statute), section, subsection, as_of,
      edition: original ? "original" : form.edition === "unknown" ? null : form.edition,
      edition_detail: editionDetail(statute) },
    identity: { statute, section: label?.replace(/\s+/gu, "") },
  };
}

type Row = Record<string, unknown>;
function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function valid(row: Row, plan: Plan) {
  if (!row || !isCorpusId(row.id) || !digest(row.stamp) || !digest(row.body_sha256) ||
    typeof row.title !== "string" || !row.title.trim() || !Array.isArray(row.warnings) ||
    !row.warnings.every(s => typeof s === "string")) return false;
  const law = row.source_type === "israeli_law";
  const judgment = row.source_type === "caselaw" || row.source_type === "supreme_court_il";
  if (plan.kind === "judgment") return judgment && row.number === plan.number &&
    (!plan.proceeding || row.proceeding === plan.proceeding) && (!plan.court || row.court_qualifier === plan.court);
  if (plan.kind === "law") return law && (!plan.year || row.title_year === plan.year) &&
    (plan.edition ? row.edition === plan.edition : row.edition !== "amendment") &&
    (row.section == null || (row.section === plan.section && row.subsection === plan.subsection));
  return law || judgment;
}

const editions = new Map([
  ["original", "פרסום מקורי"], ["historical", "נוסח היסטורי"], ["consolidated", "נוסח משולב"],
  ["amendment", "חוק מתקן"], ["unknown", "גרסה לא ידועה"],
]);
function candidate(row: Row, { plan, identity }: Parsed): SearchResult {
  const notes = ["לאיתור בלבד"];
  if (row.source_type === "israeli_law") {
    notes.push(editions.get(String(row.edition)) ?? "גרסה לא ידועה");
    if (row.title_year) notes.push("שנת חוק " + row.title_year);
    if (plan.kind === "law" && plan.as_of) notes.push("נבדק נוסח לתאריך בלבד");
    if (plan.kind === "law" && plan.section) notes.push(row.section ? "סעיף " + identity?.section : "סעיף לא אותר");
    notes.push("תחולה לא נבדקה");
  } else {
    if (row.number) notes.push([row.proceeding, row.court_qualifier, row.number].filter(Boolean).join(" "));
    if (row.decision_on) notes.push("תאריך חתימה משוער " + row.decision_on);
    if (row.reading_order !== "unchanged") notes.push("סדר הטקסט דורש בדיקה במקור");
  }
  if ((row.warnings as string[]).length) notes.push((row.warnings as string[]).slice(0, 3).join(", "));
  if (typeof row.snippet === "string") notes.push(row.snippet);
  return {
    result_id: "", origin: "corpus", candidate_kind: "local_document",
    local_document_id: String(row.id), local_body_sha256: String(row.body_sha256), corpus_stamp: String(row.stamp),
    url: publicCandidateUrl(row.source_url), title: String(row.title), possible_source_type: String(row.source_type),
    snippet: notes.join(" · ").slice(0, 600),
    ...(plan.kind === "judgment" ? { possible_docket: plan.number } : {}),
    ...(identity ? { expected_identity: identity, authority_key: authorityKeyOf(identity) ?? undefined } : {}),
  };
}

export async function indexedDiscovery(admin: SupabaseClient, query: string, signal: AbortSignal): Promise<IndexPage> {
  let parsed: Parsed;
  try {
    parsed = parse(query);
  } catch {
    return { results: [], index_status: "invalid_request", qualified: true, preflight: false };
  }
  const { plan, identity } = parsed;
  const qualified = plan.kind === "law" ? !!(plan.as_of || plan.year || plan.edition_detail || plan.subsection ||
    (plan.edition && plan.edition !== "original")) : plan.kind === "judgment" && !!plan.court;
  const links = identity?.statute ? relatedPublications(identity.statute) : [];
  const base = { qualified, preflight: false, ...(links?.length ? {
    related_publications: links.map(({ title, url, form, coverage, discovery_only }) =>
      ({ title, url, form, coverage, discovery_only })),
  } : {}) };
  const unavailable: IndexPage = { ...base, results: [], index_status: "unavailable" };
  try {
    const rpc = admin.rpc("design_b_corpus_lookup", { p_request: plan });
    const { data, error } = await (rpc.abortSignal ? rpc.abortSignal(signal) : rpc);
    if (signal.aborted || error || !Array.isArray(data) || data.length > 6 ||
      !data.every(r => valid(r, plan))) return unavailable;
    const rows = data as Row[];
    if (!rows.length) return { ...base, results: [],
      index_status: plan.kind === "law" && plan.as_of ? "no_reviewed_edition" : "missing" };
    const ambiguous = plan.kind !== "search" && (rows.length > 1 || rows[0].year_basis === "conflict");
    const missing = plan.kind === "law" && plan.section && !rows[0].section;
    return { ...base, results: rows.map(r => candidate(r, parsed)),
      index_status: ambiguous ? "ambiguous" : missing ? "section_missing" : "candidate",
      preflight: plan.kind !== "search" && !ambiguous && !missing && !(rows[0].warnings as string[]).length &&
        rows[0].reading_order === "unchanged" };
  } catch {
    return unavailable;
  }
}

/** A finite set of independent agent instructions. No action comes from a search result or a document. */
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { judgmentIndex, type JudgmentRole } from "../evidence/judgmentPassages.ts";
import { cleanQuotableText, QUOTE_LIMITS } from "../evidence/quotable.ts";
import { isDiscoveryEndpointUrl } from "../shared/bibliographic.ts";
import { judgmentCitationMetadata } from "../shared/judgmentCitation.ts";
import type { ToolSpec } from "../shared/model.ts";
import { assessPrimaryDocumentDocket, detectDockets, normalizedDocketId } from "../shared/primitives.ts";
import { isSafeFetchUrl } from "../shared/urlSafety.ts";
import type { EvidenceSource, SearchResult } from "../types.ts";

const COURTS = { supreme: "בית המשפט העליון", national_labor: "בית הדין הארצי לעבודה" };
const MAX_QUERY = 400;
const MAX_DOCKET = 36;
const MAX_PARAGRAPHS = 2;

export interface PlanBranch {
  query: string;
  scope: "web" | "official";
  docket?: string;
  court?: keyof typeof COURTS;
  kind?: "judgment";
  date?: string;
  paragraphs?: number[];
}

const fields = {
  query: { type: "string", minLength: 1, maxLength: MAX_QUERY },
  scope: { type: "string", enum: ["web", "official"] },
  docket: { type: "string", maxLength: MAX_DOCKET, description: "סוג ההליך ומספרו, למשל בג״ץ 5658/23" },
  court: { type: "string", enum: Object.keys(COURTS) },
  kind: { type: "string", enum: ["judgment"] },
  date: { type: "string", description: "תאריך פסק הדין אם ידוע, YYYY-MM-DD" },
  paragraphs: {
    type: "array", minItems: 1, maxItems: MAX_PARAGRAPHS, uniqueItems: true,
    items: { type: "integer", minimum: 1, maximum: 9999 },
  },
};

export const DESIGN_A_TOOL: ToolSpec = {
  name: "research_plan",
  description: "עד שני חיפושים עצמאיים. רק אם מסרת docket, court ו־kind ויש התאמה יחידה, תתבצע פתיחה אחת ובדיקת זהות בגוף המסמך. לבחירתך עד שתי פסקאות ממוספרות לקריאה מקומית בכל ענף.",
  parameters: {
    type: "object", required: ["branches"], additionalProperties: false,
    properties: {
      branches: {
        type: "array", minItems: 1, maxItems: 2,
        items: { type: "object", required: ["query", "scope"], additionalProperties: false, properties: fields },
      },
    },
  },
};

export const DESIGN_A_GUIDANCE =
  "research_plan נתון לבחירתך. אפשר להמשיך בכלים הרגילים בכל שלב. כל ענף עצמאי ואין הפניות בין ענפים. " +
  "אפשר לבקש חיפוש בלבד, או להתנות פתיחה של פסק דין של העליון או של בית הדין הארצי לעבודה בזיהוי מדויק. " +
  "בספק או בכשל הבחירה חוזרת אליך. תוצאות חיפוש הן מועמדים בלבד. זהות המסמך ומיקום הקטע אינם קובעים את משמעותו. " +
  "בדוק את ההקשר, תפקיד הקטע ופערי הקריאה ובחר בעצמך במה להסתמך.";

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype;
}

function fullDocket(text: string) {
  if (!/^[א-ת]{1,3}["״]?[א-ת] +[1-9]\d{0,5}(?:\/(?:\d{2}|\d{4})|-(?:0[1-9]|1[0-2])-\d{2})$/u.test(text)) return;
  const [ref] = detectDockets(text);
  if (!ref || ref.prefix_he.replace('"', "") !== text.split(" ")[0].replace(/["״]/u, "")) return;
  return ref;
}

// The general docket detector intentionally tolerates references inside prose. Require
// a complete, independently delimited label for conditional opening.
function exactLabel(title: string, id: string): boolean {
  const labels = title.matchAll(/(?<![\p{L}\p{N}])([א-ת]{1,3}["״]?[א-ת])\s*(?:\((?:ארצי|עליון)\)\s*)?(\d{1,6}[\d/-]+)(?![\p{L}\p{N}/-])/gu);
  for (const label of labels) {
    if (fullDocket(label[1] + " " + label[2])?.docket_id === id) return true;
  }
  return false;
}

function validDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const date = new Date(s);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === s;
}

/** Reject the entire instruction before spending on the first branch if either is malformed. */
export function parsePlan(args: unknown): PlanBranch[] | null {
  if (!record(args) || Object.keys(args).length !== 1 || !Array.isArray(args.branches) ||
      args.branches.length < 1 || args.branches.length > 2) return null;
  const branches: PlanBranch[] = [];
  for (const b of args.branches) {
    if (!record(b) || Object.keys(b).some(key => !Object.prototype.hasOwnProperty.call(fields, key))) return null;
    const { query, scope, docket, court, kind, date, paragraphs } = b;
    if (typeof query !== "string" || !query.trim() || query.length > MAX_QUERY ||
        /[\p{Cc}]|:\/\/|www\.|@/iu.test(query) || (scope !== "web" && scope !== "official")) return null;
    if ("docket" in b && (typeof docket !== "string" || docket.length > MAX_DOCKET || !fullDocket(docket))) return null;
    if ("court" in b && court !== "supreme" && court !== "national_labor") return null;
    if ("kind" in b && kind !== "judgment") return null;
    if ("date" in b && !validDate(date)) return null;
    if ("paragraphs" in b && (!Array.isArray(paragraphs) || paragraphs.length < 1 ||
      paragraphs.length > MAX_PARAGRAPHS || new Set(paragraphs).size !== paragraphs.length ||
      !Array.from(paragraphs).every(n => Number.isInteger(n) && n >= 1 && n <= 9999))) return null;
    branches.push({ ...b, query: query.trim(), scope } as PlanBranch);
  }
  return branches;
}

function target(branch: PlanBranch) {
  if (!branch.court || !branch.docket || branch.kind !== "judgment") return;
  const ref = fullDocket(branch.docket);
  if (!ref) return;
  const slug = normalizedDocketId(ref).split(":")[0];
  const compatible = branch.court === "supreme"
    ? ["bagatz", "dngz", "aa", "ap", "raa", "rap", "aam", "dna", "dnp", "brm"]
    : ["ee", "avl", "esk", "brv"];
  if (!compatible.includes(slug)) return;
  return { ref, court: COURTS[branch.court], other: COURTS[branch.court === "supreme" ? "national_labor" : "supreme"] };
}

const SUMMARY = /תקציר|תמצית|סיכום|מיני[\s־–-]*רציו|הודעה לתקשורת|דוברות|פרשנות|סקירה|מאמר|\b(?:summary|abstract|commentary)\b/iu;
const INTERIM = /החלטה|החלטת ביניים|החלטות|בקשה|צו ביניים|גזר דין|הכרעת דין|פסק[\s־–-]+ה?דין (?:חלקי|משלים|ביניים)|\b(?:interim|order)\b/iu;
const JUDGMENT = /(?:^|[^\p{L}])פסק[\s־–-]+ה?דין(?=$|[^\p{L}])/u;

function usableUrl(url: string | undefined, scope: PlanBranch["scope"]): boolean {
  if (!url || !isSafeFetchUrl(url) || isDiscoveryEndpointUrl(url)) return false;
  const u = new URL(url);
  return !u.username && !u.password && (scope !== "official" || u.hostname === "gov.il" || u.hostname.endsWith(".gov.il"));
}

function isoDate(dotted?: string): string | undefined {
  if (!dotted) return;
  const [d, m, y] = dotted.split(".");
  return [y, m.padStart(2, "0"), d.padStart(2, "0")].join("-");
}

function datesIn(text: string): (string | undefined)[] {
  return [...text.matchAll(/(?<![\d/])(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4})(?!\d)/g)]
    .map(m => m[1].includes("-") ? m[1] : isoDate(m[1].replace(/\//g, ".")));
}

/** Search metadata can disqualify a candidate. Only the title may identify one for opening. */
export function selectCandidate(branch: PlanBranch, results: SearchResult[]): SearchResult | null {
  const wanted = target(branch);
  if (!wanted) return null;
  const { ref, court, other } = wanted;
  let selected: SearchResult | null = null;
  for (const r of results) {
    const title = r.title.replace(/\s+/gu, " ");
    const snippet = r.snippet ?? "";
    const refs = detectDockets(title);
    if (!refs.some(d => d.docket_id === ref.docket_id) || SUMMARY.test(title) || INTERIM.test(title)) continue;
    // A second plausible record with incomplete or conflicting labels is a choice for the agent.
    if (selected || refs.length !== 1 || !exactLabel(title, ref.docket_id) || !title.includes(court) || !JUDGMENT.test(title) ||
        !/^R[1-9]\d*$/.test(r.result_id) || !usableUrl(r.url, branch.scope) ||
        r.local_document_id || (r.candidate_kind && r.candidate_kind !== "document") ||
        (r.possible_source_type && !["case", "judgment", "caselaw"].includes(r.possible_source_type))) return null;
    const labels = title + " " + snippet;
    if (labels.includes(other) || /מחוזי|השלום|האזורי לעבודה/u.test(labels) ||
        (branch.court === "supreme" ? labels.includes("(ארצי)") : labels.includes("(עליון)")) ||
        SUMMARY.test(snippet) || INTERIM.test(snippet) ||
        detectDockets(snippet).some(d => d.docket_id !== ref.docket_id)) return null;
    const expected = r.expected_identity;
    if (expected?.statute || expected?.section ||
        (expected?.docket && fullDocket(expected.docket)?.docket_id !== ref.docket_id) ||
        (r.possible_docket && r.possible_docket.replace(/-/g, "/") !== ref.number &&
          fullDocket(r.possible_docket)?.docket_id !== ref.docket_id)) return null;
    if (branch.date) {
      const dates = datesIn(title);
      if (r.published_date) dates.push(r.published_date);
      if (!dates.length || dates.concat(datesIn(snippet)).some(d => d !== branch.date)) return null;
    }
    selected = r;
  }
  return selected;
}

interface PlanExcerpt {
  paragraph: number;
  text: string;
  context: string;
  following: string;
  role: JudgmentRole;
  judge?: string;
  dissent?: boolean;
  truncated: boolean;
  quote_id?: string;
}

interface PlanRead {
  identity_match: boolean;
  source_id: string;
  version: string;
  excerpts: PlanExcerpt[];
  missing: number[];
  partial_document?: boolean;
  reason?: string;
}

/** Rebuild the caption exclusively from this stored body, never from the search title or cached metadata. */
function judgmentStart(branch: PlanBranch, source: EvidenceSource): number | null {
  const wanted = target(branch);
  if (!wanted || !source.is_actual_document || source.fetch_status !== "ok" ||
      source.user_document || source.origin === "user_document" || !usableUrl(source.url, branch.scope)) return null;
  const body = source.extracted_text;
  const heading = /^[ \t]*פ\s*ס\s*ק[\s־–-]+ד\s*י\s*ן[.:\t ]*$/mu.exec(body.slice(0, 4000));
  if (!heading) return null;
  const caption = body.slice(0, heading.index);
  if (SUMMARY.test(caption) || INTERIM.test(caption) || caption.includes(wanted.other)) return null;
  const start = heading.index + heading[0].length;
  if (/^(?:תקציר|תמצית פסק הדין|מיני[\s־–-]*רציו|החלטה)/u.test(body.slice(start).trimStart())) return null;
  const judgment = judgmentCitationMetadata(body, undefined, source.pdf_extraction)?.judgment;
  if (!judgment || judgment.court !== wanted.court || judgment.dockets.length !== 1 ||
      fullDocket(judgment.dockets[0])?.docket_id !== wanted.ref.docket_id ||
      (branch.date && isoDate(judgment.decision_date) !== branch.date)) return null;
  const own = assessPrimaryDocumentDocket(body);
  return !own.ambiguous && own.primary_docket_ids[0] === normalizedDocketId(wanted.ref) ? start : null;
}

/** No implicit head fallback, neighboring paragraph substitution, support judgment or automatic pin. */
export function readVerified(branch: PlanBranch, source: EvidenceSource, store: EvidenceStore): PlanRead {
  const requested = branch.paragraphs ?? [];
  const out: PlanRead = {
    identity_match: false, source_id: source.source_id, version: source.sha256, excerpts: [], missing: [],
  };
  const first = store.get(source.source_id) === source ? judgmentStart(branch, source) : null;
  if (first === null) {
    return { ...out, missing: [...requested], reason: "identity_mismatch" };
  }
  out.identity_match = true;
  const pdf = source.pdf_extraction;
  if (pdf && (pdf.last_page_complete === false || pdf.pages?.some(p => p.status === "error") ||
      (pdf.continued_through_page ?? pdf.last_page ?? 0) < (pdf.total_pages ?? 0))) out.partial_document = true;
  if (!requested.length) return out;
  const body = source.extracted_text;
  const { blocks } = judgmentIndex(body);
  for (const paragraph of requested) {
    const matches = blocks.filter(b => b.start >= first && b.paragraph === String(paragraph));
    const p = matches[0];
    if (matches.length !== 1 || !p.locator || p.role === "headnote") {
      out.missing.push(paragraph);
      continue;
    }
    const whole = body.slice(p.start, p.end).trim();
    const limit = QUOTE_LIMITS.MAX_CHARS;
    const text = whole.length > limit ? whole.slice(0, limit).replace(/\S+$/u, "").trimEnd() : whole;
    if (!/[א-ת]/u.test(text)) {
      out.missing.push(paragraph);
      continue;
    }
    const start = body.indexOf(text, p.start);
    const end = start + text.length;
    const excerpt: PlanExcerpt = {
      paragraph, text, context: body.slice(Math.max(0, start - 120), start),
      following: body.slice(end, end + 120), role: p.role, judge: p.judge, dissent: p.dissent,
      truncated: text.length < whole.length || (!!out.partial_document && p.end === body.length),
    };
    if (text.length >= 40 && cleanQuotableText(text) === text && body.indexOf(text) === body.lastIndexOf(text)) {
      const [quote] = store.serveQuotes(source.source_id, [text]);
      if (quote?.source_id === source.source_id && quote.text === text) excerpt.quote_id = quote.quote_id;
    }
    out.excerpts.push(excerpt);
  }
  // A new quote can evict a previously served handle returned for the first position.
  for (const e of out.excerpts) if (e.quote_id && !store.quote(e.quote_id)) delete e.quote_id;
  return out;
}

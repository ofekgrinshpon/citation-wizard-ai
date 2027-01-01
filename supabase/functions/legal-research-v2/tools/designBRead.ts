/**
 * B's public, in-document reader. All targets refer to one canonical body,
 * never a search snippet or a second source. The caller chooses the targets.
 * Structural labels are navigation hints, not conclusions about the holding.
 */
import type { EvidenceSource } from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { judgeMatches, judgmentIndex, paragraphRequest, type JudgmentPassage } from "../evidence/judgmentPassages.ts";
import { cleanQuotableText, QUOTE_LIMITS } from "../evidence/quotable.ts";
import { indexProvisions, provisionKey, type Provision } from "../corpus/statutes.ts";
import type { FetchOutput } from "./fetch.ts";

export interface PassageRequest {
  query?: string;
  locator?: string;
  position?: "start" | "end";
  occurrence?: "first" | "last";
}

export interface PassageRead {
  index: number;
  status: "found" | "not_found" | "ambiguous" | "insufficient_context" | "partial_body" | "unsupported_locator";
  matches?: number;
  quote_id?: string;
  /** True when only a prefix of a statute provision could be served. */
  provision_truncated?: true;
  /** When the quote includes the parent introduction, these are the exact
   * requested provision bounds within the canonical source. */
  includes_parent_context?: true;
  provision_start?: number;
  provision_end?: number;
  /** Zero-based UTF-16 offsets into the canonical source, end exclusive. */
  start?: number;
  end?: number;
}

export function validPassages(value: unknown): value is PassageRequest[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 3 && value.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
      Object.keys(item).some(key => !["query", "locator", "position", "occurrence"].includes(key))) return false;
    const { query, locator, position, occurrence } = item;
    if ([query, locator, position].filter(v => v !== undefined).length !== 1) return false;
    if (position !== undefined) return (position === "start" || position === "end") && occurrence === undefined;
    const term = query !== undefined ? query : locator;
    return typeof term === "string" && term.trim().length > 0 && term.length <= 160 &&
      !/\p{Cc}/u.test(term) && (occurrence === undefined || occurrence === "first" || occurrence === "last");
  });
}

// Spend at most 1.8M extra UTF-16 units across the entire run, including
// restored sources. Never concatenate excerpts to imitate a complete body.
export function boundedBody(store: EvidenceStore, text: string, baseline: number): string {
  const spent = store.all().reduce((n, s) => n + Math.max(0, s.text_length - baseline), 0);
  let limit = baseline + Math.max(0, 1_800_000 - spent);
  if (text.length > limit && /[\ud800-\udbff]/.test(text[limit - 1])) limit--;
  return text.slice(0, limit);
}

export function incompletePdf(pdf: EvidenceSource["pdf_extraction"]): boolean {
  return !!pdf && (!pdf.total_pages || pdf.last_page_complete !== true ||
    (pdf.continued_through_page ?? pdf.last_page ?? 0) < pdf.total_pages ||
    !pdf.pages || pdf.pages.length !== pdf.total_pages || pdf.pages.some((p, i) => p.page !== i + 1 || p.status !== "read"));
}

// Resolve labels again on the exact text held by the evidence store. Database
// offsets count Unicode scalar values in the imported text and cannot safely
// address a canonical UTF-16 body. A continued read invalidates these spans.
const provisionIndexes = new WeakMap<EvidenceSource, {
  body: string; spans: Provision[]; rejected: Set<string>;
}>();

export function lookupBodyProvision(source: EvidenceSource, section: string, subsection: string): Provision | "ambiguous" | undefined {
  const body = source.extracted_text;
  let index = provisionIndexes.get(source);
  if (index?.body !== body) {
    const rejected = new Set<string>();
    const { spans } = indexProvisions(body, (s, sub) => rejected.add(s + "/" + sub));
    index = { body, spans, rejected };
    provisionIndexes.set(source, index);
  }
  const hit = index.spans.find(p => p.section === section && p.subsection === subsection);
  if (hit && subsection) {
    // A possible parent may have been filtered as a reference. Never promote
    // the next marker or silently attach it to a more distant parent.
    const before = body.slice(Math.max(0, hit.start - 80), hit.start);
    const parent = /\(\s*([א-ת\d]{1,5})\s*\)\s*$/u.exec(before);
    if (parent && (!subsection.startsWith(parent[1] + "/") || !index.spans.some(p =>
      p.section === section && p.subsection === parent[1] && p.start === hit.start - parent[0].length))) {
      return "ambiguous";
    }
  }
  if (hit) return hit;
  const prefix = section + "/";
  if (index.rejected.has(prefix) || index.rejected.has(prefix + subsection.split("/")[0]) ||
      index.rejected.has(prefix + subsection)) return "ambiguous";
}

type Target = { at: number; size: number; block?: JudgmentPassage; provision?: Provision };
type Match = { hits: number; target?: Target; numbered?: boolean; unsupported?: boolean; ambiguous?: boolean };
const roleNames = new Map<string, JudgmentPassage["role"]>([
  ["טענות הצדדים", "argument"], ["דיון והכרעה", "reasoning"], ["סוף דבר", "order"],
]);

function locate(source: EvidenceSource, blocks: JudgmentPassage[], request: PassageRequest): Match {
  const text = source.extracted_text;
  const last = request.occurrence === "last";
  const result: Match = { hits: 0 };
  const add = (at: number, size: number, block?: JudgmentPassage) => {
    if (!result.hits || last) result.target = { at, size, block };
    result.hits++;
  };
  if (request.position) {
    add(request.position === "end" ? text.length - 1 : 0, 1);
  } else if (request.query) {
    const needle = request.query.trim();
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) add(at, needle.length);
  } else {
    const label = request.locator!.trim();
    if (blocks.length) {
      const role = roleNames.get(label);
      const par = role ? undefined : paragraphRequest(label);
      if (!role && !par) return { hits: 0, unsupported: true };
      result.numbered = !!par;
      for (const b of blocks) {
        if (par ? par.paragraph !== b.paragraph || (par.judge && !judgeMatches(b.judge, par.judge)) :
          b.role !== role || b.end - b.start < 40) continue;
        add(b.start, 1, b);
      }
    } else {
      let key: [string, string];
      try {
        key = provisionKey(label.replace(/\.$/u, "").replace(/^סעיף(?=\d)/u, "סעיף "));
      } catch {
        return { hits: 0, unsupported: true };
      }
      const provision = lookupBodyProvision(source, ...key);
      // An arbitrary first/last policy cannot turn a rejected path into an
      // indexed section. A literal query and the parent remain available.
      if (provision === "ambiguous") return { hits: 0, ambiguous: true };
      if (provision) return { hits: 1, target: { at: provision.start, size: 1, provision } };
    }
  }
  return result;
}

function windowAt(text: string, target: Target, width: number) {
  const bounds = target.provision ?? target.block;
  const low = bounds?.start ?? 0, high = bounds?.end ?? text.length;
  let start = Math.max(low, Math.min(target.at - Math.floor(width / 4), high - width));
  let end = Math.min(high, start + width);
  if (start > low && !/\s/u.test(text[start - 1])) {
    while (start < target.at && !/\s/u.test(text[start])) start++;
  }
  if (end < high && !/\s/u.test(text[end])) {
    while (end > target.at + target.size && !/\s/u.test(text[end - 1])) end--;
  }
  while (start < end && /\s/u.test(text[start])) start++;
  while (end > start && /\s/u.test(text[end - 1])) end--;
  return { start, end, text: text.slice(start, end) };
}

// An isolated first item can be too short, or repeated verbatim elsewhere.
// Include only the contiguous introduction of its direct parent, explicitly
// labelled. Never concatenate text, include another item or cross sections.
function withIntroduction(source: EvidenceSource, p: Provision) {
  const path = p.subsection.split("/");
  const parent = lookupBodyProvision(source, p.section, path.length === 2 ? path[0] : "");
  if (!parent || parent === "ambiguous" || parent.start >= p.start || p.end > parent.end ||
      p.end - parent.start > QUOTE_LIMITS.MAX_CHARS) return;
  const intro = source.extracted_text.slice(parent.start, p.start);
  if (/\(/u.test(parent.subsection ? intro.replace(/^\([^()]+\)/u, "") : intro)) return;
  const text = source.extracted_text.slice(parent.start, p.end);
  if (JSON.stringify(text).length <= 1000) return { start: parent.start, end: p.end, text };
}

export function servePassages(
  store: EvidenceStore, source: EvidenceSource, targets: PassageRequest[], partial: boolean,
): Partial<FetchOutput> {
  const body = source.extracted_text;
  const { blocks } = judgmentIndex(body);
  const rows: NonNullable<FetchOutput["exact_source_text"]> = [];
  let added = 0;
  const passage_reads = targets.map((request, index): PassageRead => {
    if (partial && (request.position === "end" || request.occurrence === "last")) return { index, status: "partial_body" };
    const { target, hits, numbered, unsupported, ambiguous } = locate(source, blocks, request);
    if (ambiguous) return { index, status: "ambiguous" };
    if (!target) return { index, matches: hits, status: unsupported ? "unsupported_locator" : partial ? "partial_body" : "not_found" };
    if (numbered && hits > 1 && !request.occurrence) return { index, matches: hits, status: "ambiguous" };
    if (!request.position && !target.block) {
      target.block = blocks.find(b => target.at >= b.start && target.at + target.size <= b.end);
    }
    // Reserve the JSON envelope before registering any quotes. Even a source
    // saturated with escaped characters cannot displace an earlier result.
    let width = QUOTE_LIMITS.MAX_CHARS;
    let span = windowAt(body, target, width);
    while (JSON.stringify(span.text).length > 1000 && width > 200) {
      width -= 100;
      span = windowAt(body, target, width);
    }
    const p = target.provision;
    if (p?.subsection && span.end === p.end && (span.text.length < 40 ||
        body.indexOf(span.text) !== body.lastIndexOf(span.text))) {
      span = withIntroduction(source, p) ?? span;
    }
    if (span.text.length < 40 || JSON.stringify(span.text).length > 1000 || cleanQuotableText(span.text) !== span.text) {
      return { index, matches: hits, status: "insufficient_context" };
    }
    // Quote handles identify a literal in a body. A duplicate literal spanning
    // two opinions cannot be attributed reliably by a later verifier.
    if (body.indexOf(span.text) !== body.lastIndexOf(span.text)) return { index, matches: hits, status: "ambiguous" };
    const issue = request.query || request.locator || request.position;
    // Reuse an existing ID even when the catalog is full. Refresh that ID
    // before registering another window so it survives this same response.
    const served = store.serveQuotesWithNovelty(source.source_id, [span.text], issue, false, true);
    const q = served.quotes[0];
    if (!q || span.text !== q.text) return { index, matches: hits, status: "insufficient_context" };
    added += served.new_count;
    const b = target.block;
    const locator = p ? "סעיף " + p.section + (p.subsection ? "(" + p.subsection.replace("/", ")(") + ")" : "") +
      (span.start < p.start ? " עם פתיח" : "") : b?.locator;
    if (!rows.some(row => row.quote_id === q.quote_id)) {
      rows.push({ quote_id: q.quote_id, text: q.text, role: b?.role, locator, dissent: b?.dissent });
    }
    return { index, matches: hits, status: "found", quote_id: q.quote_id, start: span.start, end: span.end,
      ...(p && span.start < p.start ? { includes_parent_context: true, provision_start: p.start, provision_end: p.end } : {}),
      ...(p && span.end < p.end ? { provision_truncated: true } : {}) };
  });
  return {
    passage_reads, exact_source_text: rows.length ? rows : undefined,
    new_quote_count: added, served_quote_count: rows.length, no_new_evidence: !added,
  };
}

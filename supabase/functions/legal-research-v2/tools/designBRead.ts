/**
 * B's public, in-document reader. All targets refer to one canonical body,
 * never a search snippet or a second source. The caller chooses the targets.
 * Structural labels are navigation hints, not conclusions about the holding.
 */
import type { EvidenceSource } from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { judgeMatches, judgmentIndex, paragraphRequest, type JudgmentPassage } from "../evidence/judgmentPassages.ts";
import { cleanQuotableText, QUOTE_LIMITS } from "../evidence/quotable.ts";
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

type Target = { at: number; size: number; block?: JudgmentPassage };
type Match = { hits: number; target?: Target; numbered?: boolean; unsupported?: boolean };
const roleNames = new Map<string, JudgmentPassage["role"]>([
  ["טענות הצדדים", "argument"], ["דיון והכרעה", "reasoning"], ["סוף דבר", "order"],
]);

function locate(text: string, blocks: JudgmentPassage[], request: PassageRequest): Match {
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
      // Only a numbered line heading is structural. An inline reference to
      // s. 14, a date and s. 14א cannot satisfy a request for s. 14.
      const section = /^(?:סעיף\s*)?(\d{1,3}[א-ת]?)(?:\s*\(([א-ת\d]{1,3})\))?\.?$/u.exec(label);
      if (!section) return { hits: 0, unsupported: true };
      result.numbered = true;
      const headings = /^(?:סעיף +)?(\d{1,3}[א-ת]?)(?:\.(?!\d)|(?= *\()|(?= *[:–-] +)|(?= *$))/gmu;
      let begin: number | undefined;
      const finish = (end: number) => {
        if (begin === undefined) return;
        if (!section[2]) add(begin, section[1].length);
        else {
          const sub = "(" + section[2] + ")";
          const part = text.slice(begin, end);
          for (const marker of part.matchAll(/(?:^\d{1,3}[א-ת]?\.? *|^סעיף +\d{1,3}[א-ת]?\.? *|^)(\([א-ת\d]{1,3}\))/gmu)) {
            if (marker[1] === sub) add(begin + marker.index! + marker[0].length - sub.length, sub.length);
          }
        }
      };
      for (const m of text.matchAll(headings)) {
        finish(m.index!);
        begin = m[1] === section[1] ? m.index : undefined;
      }
      finish(text.length);
    }
  }
  return result;
}

function windowAt(text: string, target: Target, width: number) {
  const low = target.block?.start ?? 0, high = target.block?.end ?? text.length;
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

export function servePassages(
  store: EvidenceStore, source: EvidenceSource, targets: PassageRequest[], partial: boolean,
): Partial<FetchOutput> {
  const body = source.extracted_text;
  const { blocks } = judgmentIndex(body);
  const rows: NonNullable<FetchOutput["exact_source_text"]> = [];
  let added = 0;
  const passage_reads = targets.map((request, index): PassageRead => {
    if (partial && (request.position === "end" || request.occurrence === "last")) return { index, status: "partial_body" };
    const { target, hits, numbered, unsupported } = locate(body, blocks, request);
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
    if (!rows.some(row => row.quote_id === q.quote_id)) {
      rows.push({ quote_id: q.quote_id, text: q.text, role: b?.role, locator: b?.locator, dissent: b?.dissent });
    }
    return { index, matches: hits, status: "found", quote_id: q.quote_id, start: span.start, end: span.end };
  });
  return {
    passage_reads, exact_source_text: rows.length ? rows : undefined,
    new_quote_count: added, served_quote_count: rows.length, no_new_evidence: !added,
  };
}

/** Read-only access to this run's owned preloaded text. No storage paths or URLs accepted. */
import type { EvidenceStore } from "./evidenceStore.ts";
import { QUOTE_LIMITS } from "./quotable.ts";
import type { Intake } from "../types.ts";
import type { ToolSpec } from "../shared/model.ts";
import type { AttachmentManifestEntry } from "../../_shared/userDocumentsCore.ts";

const source = { source_id: { type: "string", description: "מזהה המסמך מתוך רשימת קבצי המשתמש" } };
const unit = { type: "integer", minimum: 1 };
const schema = (properties: object, required: string[] = []) => ({
  type: "object", properties: { ...source, ...properties }, required: ["source_id", ...required], additionalProperties: false,
});

export const DOCUMENT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "map_document",
    description: "מיפוי מקטעים זמינים ופתיחיהם, קיטוע ועמודים חסרים. המפה לבדה אינה קריאת המסמך.",
    parameters: schema({}),
  },
  {
    name: "read_range",
    description: "קריאת עמודי PDF או מקטעי Word לפי מספר מ-1. לסקירה מלאה התחל ב-1 ללא end, המשך לפי next כולל offset עד null. ב־quote_windows מופיעים מזהי ציטוט והיסטים ביחס לתחילת העמוד או המקטע.",
    parameters: schema({ start: unit, end: unit, offset: { type: "integer", minimum: 0 } }, ["start"]),
  },
  {
    name: "find_in_document",
    description: "חיפוש ביטוי במסמך פרטי והחזרת קטעים עם מיקום. אי מציאה אינה הוכחת היעדר. קרא את ההקשר והחריגים באמצעות read_range.",
    parameters: schema({ query: { type: "string", minLength: 1, maxLength: 160 } }, ["query"]),
  },
];

const MAX_READ = 16_000;
const MAX_HITS = 8;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
type Span = [number, number];

interface ReadUnit {
  unit: number;
  offset: number;
  text: string;
  quote_id?: string;
  quote_windows?: Array<{ offset: number; end: number; quote_id: string }>;
}

// These signals rank excerpts for retention only. They never establish a
// claim, replace document review or determine whether an exception exists.
const clauseCue = /למרות|על אף|בכפוף|למעט|אלא אם|חריג|יוצא מן הכלל|\b(?:except|unless|notwithstanding|subject to)\b|\d[\d,.]*\s*(?:ימ(?:ים|י)|שעות|חודשים|שנים|ש״ח|[₪%]|\b(?:days?|months?|years?)\b)/iu;

/**
 * Preserve the complete read text once. Long slices get overlapping references
 * into it, never an id that appears to cover more than the served excerpt.
 * Offsets are UTF-16 offsets within the same physical page or Word segment.
 */
function indexReadUnits(units: ReadUnit[], id: string, store: EvidenceStore) {
  const candidates: Array<{ u: ReadUnit; lo: number; hi: number; focus: boolean }> = [];
  for (const u of units) {
    for (let lo = 0; lo < u.text.length;) {
      let hi = Math.min(u.text.length, lo + QUOTE_LIMITS.MAX_CHARS);
      if (hi < u.text.length && /[\uD800-\uDBFF]/.test(u.text[hi - 1])) hi--;
      candidates.push({ u, lo, hi, focus: clauseCue.test(u.text.slice(lo, hi)) });
      if (hi === u.text.length) break;
      lo = hi - 120;
      if (/[\uDC00-\uDFFF]/.test(u.text[lo])) lo--;
    }
  }
  // Bound new references even for a 16k-character slice. Favor operative
  // passages and direct hits over boilerplate. Missing spans can be located
  // with find_in_document without re-reading a whole page.
  const picked = candidates.sort((a, b) => Number(b.focus) - Number(a.focus))
    .slice(0, QUOTE_LIMITS.MAX_KEPT)
    .sort((a, b) => a.u.unit - b.u.unit || a.lo - b.lo);
  for (const { u, lo, hi, focus } of picked) {
    const [q] = store.serveQuotes(id, [u.text.slice(lo, hi)], undefined, focus);
    if (!q) continue;
    if (lo === 0 && hi === u.text.length) u.quote_id = q.quote_id;
    else (u.quote_windows ??= []).push({ offset: u.offset + lo, end: u.offset + hi, quote_id: q.quote_id });
  }
  // Do not advertise evicted references when a prior search has protected slots.
  for (const u of units) {
    if (u.quote_id && !store.quote(u.quote_id)) delete u.quote_id;
    if (u.quote_windows) u.quote_windows = u.quote_windows.filter(w => !!store.quote(w.quote_id));
  }
}

/** Merge only literal text spans delivered by read_range; a map or snippet is not a review. */
function markRange(entry: AttachmentManifestEntry, n: number, start: number, end: number, length: number) {
  const reviewed = entry.reviewed_units ??= [];
  if (reviewed.includes(n) || start >= end) return;
  const ranges = entry.reviewed_ranges ??= {};
  const all = ranges[n] ?? [];
  all.push([start, end]);
  const merged: Span[] = [];
  for (const [from, to] of all.sort((a, b) => a[0] - b[0])) {
    const prior = merged.at(-1);
    if (prior && prior[1] >= from) prior[1] = Math.max(prior[1], to);
    else merged.push([from, to]);
  }
  if (merged[0][0] === 0 && merged[0][1] === length && !entry.partial_units?.includes(n)) {
    reviewed.push(n);
    delete ranges[n];
  } else ranges[n] = merged;
}

export function runDocumentTool(
  name: string, args: Record<string, unknown>, intake: Intake, store: EvidenceStore,
): Record<string, unknown> {
  const id = args.source_id;
  if (typeof id !== "string" || !id) return { error: "document_unavailable" };
  const entry: AttachmentManifestEntry | undefined = intake.attachment_manifest?.find((e) => e.source_id === id);
  const src = store.get(id);
  if (!entry || entry.error || src?.origin !== "user_document" || !src.user_document) {
    return { error: "document_unavailable" };
  }
  const pages = src.user_document.page_map;
  const text = src.extracted_text;
  const last = pages.at(-1)?.page ?? 0;
  const meta = {
    source_id: id,
    unit: entry.kind === "pdf" ? "page" : "segment",
    total: entry.total_units ?? last,
    unavailable: entry.unreadable_units ?? [],
    truncated: entry.truncated,
    private_data: true,
  };
  if (name === "map_document") {
    return { ...meta, units: pages.map(({ page, start, end }) => ({
      unit: page, chars: end - start, preview: text.slice(start, Math.min(end, start + 72)),
      reviewed: !!entry.reviewed_units?.includes(page), partial: !!entry.partial_units?.includes(page),
    })) };
  }
  if (name === "find_in_document") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query || query.length > 160) return { error: "invalid_query" };
    const hits = [];
    let matches = 0;
    // A literal search avoids treating punctuation in citations as regex syntax.
    for (const { page, start, end } of pages) {
      const body = text.slice(start, end);
      for (let i = body.indexOf(query); i >= 0; i = body.indexOf(query, i + query.length)) {
        matches++;
        if (hits.length === MAX_HITS) continue;
        const offset = Math.max(0, i - 300);
        const excerpt = body.slice(offset, i + query.length + 300);
        const [quote] = store.serveQuotes(id, [excerpt], undefined, true);
        hits.push({ unit: page, offset, text: excerpt, quote_id: quote?.quote_id });
      }
    }
    return { ...meta, hits, matches, more: matches > hits.length };
  }
  if (name !== "read_range") return { error: "unknown_document_tool" };
  const start = args.start;
  const stop = args.end ?? last;
  const offset = args.offset ?? 0;
  if (!positive(start) || !positive(stop) || start > stop || typeof offset !== "number" ||
    !Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && !pages.some((p) =>
      p.page === start && offset < p.end - p.start))) return { ...meta, error: "invalid_range" };
  const units: ReadUnit[] = [];
  let remaining = MAX_READ;
  let next: { start: number; offset: number; end: number } | null = null;
  for (const p of pages) {
    if (p.page < start || p.page > stop) continue;
    const from = p.page === start ? offset : 0;
    const length = p.end - p.start;
    if (!remaining || units.length === 24) {
      next = { start: p.page, offset: from, end: stop };
      break;
    }
    const to = Math.min(length, from + remaining);
    const content = text.slice(p.start + from, p.start + to);
    units.push({ unit: p.page, offset: from, text: content });
    markRange(entry, p.page, from, to, length);
    remaining -= to - from;
    if (to < length) {
      next = { start: p.page, offset: to, end: stop };
      break;
    }
  }
  indexReadUnits(units, id, store);
  return {
    ...meta, units, next, reviewed_units: entry.reviewed_units?.length ?? 0,
    ...(units.length ? {} : { error: "no_readable_units_in_range" }),
  };
}

/** Exposed text is necessary but does not certify semantic correctness. */
export function assessDocumentCoverage(intake: Intake, requireFull: boolean) {
  const manifest: AttachmentManifestEntry[] = intake.attachment_manifest ?? [];
  const documents = manifest.map((m) => {
    const reviewed = new Set(m.reviewed_units ?? []).size;
    const total = m.total_units ?? (m.truncated || m.error ? null : m.page_count);
    const unreadable = m.unreadable_units ?? [];
    const extracted = !m.error && !m.truncated && m.page_count > 0 && !unreadable.length &&
      !m.partial_units?.length && total === m.page_count;
    const complete = extracted && (!requireFull || reviewed === total);
    return {
      file_name: m.file_name, kind: m.kind, total_units: total,
      readable_units: m.page_count, reviewed_units: reviewed, unreadable_units: unreadable,
      truncated: m.truncated, partial_units: m.partial_units ?? [], error: m.error ?? null, complete,
    };
  });
  const missing = Math.max(0, (intake.attachments?.length ?? 0) - manifest.length);
  const gaps = documents.filter((d) => !d.complete).map((d) => {
    const file = d.file_name.replace(/[\r\n\t\[\]<>*_`]/g, " ").slice(0, 120);
    const unit = d.kind === "pdf" ? "עמודים" : "מקטעים";
    if (d.error === "budget_exhausted") return `הקובץ ״${file}״ חרג ממגבלת הקריאה.`;
    if (d.error === "extract_failed") return `לא ניתן היה לפתוח את ״${file}״ לבדיקה.`;
    if (d.error === "no_text") return `לא נמצא טקסט קריא ב״${file}״. אם מדובר בסריקה נדרש זיהוי טקסט (OCR).`;
    const notes: string[] = [];
    if (d.unreadable_units.length) {
      notes.push(`${unit} ללא טקסט קריא: ${d.unreadable_units.slice(0, 12).join(", ")}${d.unreadable_units.length > 12 ? " ועוד" : ""}. ייתכן שנדרש זיהוי טקסט (OCR).`);
    }
    if (d.truncated && (!d.unreadable_units.length || d.total_units !== d.readable_units + d.unreadable_units.length || !!d.partial_units.length)) {
      notes.push("הטקסט חולץ חלקית.");
    }
    if (requireFull || !notes.length) notes.push(`נבדקו במלואם ${d.reviewed_units} מתוך ${d.total_units ?? d.readable_units} ${unit}.`);
    return `״${file}״ — ${notes.join(" ")}`;
  });
  if (missing) gaps.push("חלק מהקבצים שצורפו לא נטענו לבדיקה.");
  return { complete: !gaps.length, notice: gaps.length ? gaps.join("\n") : null, documents };
}

/** Compact hint for the rolling context. Never include private text here. */
export function documentProgress(intake: Intake): string {
  const manifest: AttachmentManifestEntry[] = intake.attachment_manifest ?? [];
  return manifest.map((entry) => {
    if (entry.error) return "קובץ חסר או בלתי קריא";
    const reviewed = entry.reviewed_units ?? [];
    const count = Math.min(128, entry.page_count + (entry.unreadable_units?.length ?? 0));
    const skip = new Set([...reviewed, ...(entry.unreadable_units ?? []), ...(entry.partial_units ?? [])]);
    let start = 1;
    while (start <= count && skip.has(start)) start++;
    const first = entry.reviewed_ranges?.[start]?.[0];
    const offset = first?.[0] === 0 ? first[1] : 0;
    const next = start <= count && reviewed.length < entry.page_count
      ? ` · read_range(start=${start},offset=${offset})` : "";
    return `${entry.source_id}: ${reviewed.length}/${entry.total_units ?? entry.page_count} נקראו במלואם${entry.truncated ? " (חילוץ חלקי)" : ""}${next}`;
  }).join("\n");
}

/** Read-only access to this run's owned preloaded text. No storage paths or URLs accepted. */
import type { EvidenceStore } from "./evidenceStore.ts";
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
    description: "קריאת עמודי PDF או מקטעי Word לפי מספר מ-1. לסקירה מלאה התחל ב-1 ללא end, המשך לפי next עד null. offset הוא ההיסט במקטע שנמסר ב-next.",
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
        const [quote] = store.serveQuotes(id, [excerpt]);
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
  const units = [];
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
    // Only advertise ids for complete quote windows. Longer slices can be
    // cited verbatim, or queried with find_in_document to obtain a quote id.
    const quote = content.length <= 900 ? store.serveQuotes(id, [content])[0] : undefined;
    units.push({ unit: p.page, offset: from, text: content, quote_id: quote?.quote_id });
    markRange(entry, p.page, from, to, length);
    remaining -= to - from;
    if (to < length) {
      next = { start: p.page, offset: to, end: stop };
      break;
    }
  }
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

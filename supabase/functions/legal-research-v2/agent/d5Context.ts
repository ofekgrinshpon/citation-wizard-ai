// Only the internal D5 author sees this projection. Tool outputs are data,
// never instructions. Keep the canonical checkpoint and call/replay order.
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { judgmentIndex } from "../evidence/judgmentPassages.ts";
import type { ChatMessage, ToolSpec } from "../shared/model.ts";

// Same names, parameters and validation as D4 Fast. Shorten repeated help only.
const descriptions: Record<string, string> = {
  search: "גילוי מועמדים לפי תחום. קרא ב־fetch לפני הסתמכות.",
  raw_web_search: "חיפוש רשת רחב עם domain_filter אופציונלי. לתיק קיים אפשר for_authority. קרא ב־fetch לפני הסתמכות.",
  lookup_authority: "אתר מועמדים לאסמכתה ישראלית. קרא ב־fetch עם result_id. להסרת יעד בחר drop.",
  acquire_authority: "נסה מועמדים קיימים ליעד מ־lookup_authority עד התאמת זהות. אם חסרים, אפשר לחפש עם for_authority.",
  fetch: "קרא result_id, או עיין שוב בגוף השמור באמצעות source_id עם query, locator או find. להמשך PDF בחר want=later_pages.",
  pin_quotes: "הצג ושמור עד ארבעה קטעים שנקראו. הבחירה מחליפה את הקודמת, כולל מערך ריק. אפשר לשלב בכלים אחרים.",
};
export function d5ToolSpec(spec: ToolSpec): ToolSpec {
  return Object.prototype.hasOwnProperty.call(descriptions, spec.name) ? { ...spec, description: descriptions[spec.name] } : spec;
}

function parseResult(content: string): Record<string, unknown> | null {
  try {
    const d = JSON.parse(content);
    if (d && typeof d === "object" && !Array.isArray(d) && !d.error && !d.private_data &&
        d.ok !== false && JSON.stringify(d) === content) return d;
  } catch { /* Truncation, non-JSON digests and unknown payloads remain unchanged. */ }
  return null;
}

// All results in the latest assistant turn stay visible together, even when
// one of its calls is a pin, search or failed acquisition. Earlier complete
// reads can reference the catalog. Do not drop locator failures, dissent or
// text whose handle has been evicted, differs by even one character, or
// cannot be resolved against this run's exact public source.
export function projectD5History(messages: ChatMessage[], store: EvidenceStore) {
  let latest = messages.length - 1;
  while (latest >= 0 && messages[latest].role !== "assistant") latest--;
  let calls = new Map<string, string>();
  let saved = 0;
  const wire = messages.map((m, i) => {
    if (i >= latest) return m;
    if (m.role === "assistant") calls = new Map(m.tool_calls?.map(c => [c.id, c.function.name]));
    if (m.role !== "tool" || !m.tool_call_id || m.content.length < 200) return m;
    const tool = calls.get(m.tool_call_id);
    if (tool !== "fetch" && tool !== "search" && tool !== "raw_web_search") return m;
    const d = parseResult(m.content);
    if (!d) return m;
    if (tool === "fetch") {
      if (d.ok !== true || d.section_found === false || d.expected_identity_conflict || d.authority_binding_withheld ||
          typeof d.source_id !== "string" || !Array.isArray(d.exact_source_text) || !d.exact_source_text.length) return m;
      const s = store.get(d.source_id);
      if (!s?.is_actual_document || s.user_document || s.origin === "user_document" || s.fetch_status !== "ok") return m;
      for (const row of d.exact_source_text) {
        if (!row || typeof row.quote_id !== "string" || typeof row.text !== "string") return m;
        const q = store.quote(row.quote_id);
        if (!q || q.quote_id !== row.quote_id || q.source_id !== d.source_id || q.text !== row.text) return m;
        delete row.text;
      }
      d.in_catalog = true;
      if (d.summary === s.summary) delete d.summary;
      if (d.title === s.title && s.title.length <= 90) delete d.title;
      if (d.text_length === s.text_length) delete d.text_length;
    } else {
      if (!Array.isArray(d.results)) return m;
      for (const row of d.results) {
        if (!row || typeof row.result_id !== "string" || !/^R\d+$/.test(row.result_id) ||
            typeof row.title !== "string" || !row.title.trim()) continue;
        // Keep discovery handles, rank, title, URL, docket and source type.
        // Snippets are for discovery only and have already been seen once.
        delete row.snippet;
      }
    }
    const content = JSON.stringify(d);
    if (content.length >= m.content.length) return m;
    saved += m.content.length - content.length;
    return { ...m, content };
  });
  return { wire, saved };
}

// Cache per author invocation only. A later PDF continuation can change the
// source body between turns. Never reuse spans from that earlier version.
export function createD5Catalog() {
  const indexes = new Map<string, { body: string; index: ReturnType<typeof judgmentIndex> }>();
  return (store: EvidenceStore, visible: ReadonlySet<string>) => {
    const pins = new Set(store.pinnedQuoteIds());
    const rows: string[] = [];
    for (const q of store.servedQuotes()) {
      if (visible.has(q.quote_id)) continue;
      const s = store.get(q.source_id);
      if (!s?.is_actual_document || s.user_document || s.origin === "user_document" || s.fetch_status !== "ok") continue;
      let cached = indexes.get(q.source_id);
      if (!cached || cached.body !== s.extracted_text) {
        cached = { body: s.extracted_text, index: judgmentIndex(s.extracted_text) };
        indexes.set(q.source_id, cached);
      }
      const p = cached.index.forSpan(q.text);
      const meta = [q.quote_id, q.issue?.slice(0, 60), p?.locator, p?.role, p?.dissent && "דעת מיעוט"]
        .filter(Boolean).join(" | ");
      const literal = pins.has(q.quote_id);
      const preview = q.text.length > 80 ? q.text.slice(0, 80) + "…" : q.text;
      rows.push(meta + (literal ? "\n" + q.text : " | " + JSON.stringify(preview)));
    }
    return rows.length ? "קטלוג קטעים שנקראו. תצוגה מקדימה לזיהוי בלבד. לראיה צרף source_id ו־quote_id מאותו מקור.\n" +
      rows.join("\n") : "";
  };
}

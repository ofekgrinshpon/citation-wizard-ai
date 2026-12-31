// D7 author projection. All changes occur on the outgoing request only.
// Evidence, checkpoint messages, provider ordering and the latest turn stay intact.
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { judgmentIndex } from "../evidence/judgmentPassages.ts";
import type { ChatMessage } from "../shared/model.ts";
import { projectD5History } from "./d5Context.ts";

function publicSource(store: EvidenceStore, id: unknown) {
  if (typeof id !== "string" || !/^S\d+$/.test(id)) return;
  const s = store.get(id);
  if (s?.source_id === id && s.fetch_status === "ok" && s.is_actual_document &&
      !s.user_document && s.origin !== "user_document") return s;
}

// Consolidated statutes can have many old successful locators with the
// identical section range. Keep the first complete range for each version.
// A mismatch, a miss, a different source or an extra field keeps its payload.
function sectionReceipt(data: Record<string, unknown>, content: string, store: EvidenceStore, seen: Set<string>) {
  const { tool, source_id, section_found, section_requested, section_coverage } = data;
  if (tool !== "fetch" || section_found !== true || !publicSource(store, source_id) ||
      typeof section_requested !== "string" || !section_requested || !section_coverage ||
      JSON.stringify({ tool, source_id, section_found, section_requested, section_coverage }) !== content) return;
  const range = JSON.stringify([source_id, section_coverage]);
  if (!seen.has(range)) {
    seen.add(range);
    return;
  }
  return JSON.stringify({ source_id, section_found, section_requested });
}

// The paired assistant call already identifies its tool. Preserve the entire
// summary of known successful digests, never infer success from a substring.
function archivedSummary(m: ChatMessage, tool: string, store: EvidenceStore, ranges: Set<string>): string | undefined {
  if (m.digest !== m.content) return;
  const data = JSON.parse(m.content);
  if (tool === "fetch" && data?.section_found === true) return sectionReceipt(data, m.content, store, ranges);
  const summary = data?.summary;
  if (typeof summary !== "string" || JSON.stringify({ tool, summary }) !== m.content) return;
  if (tool === "fetch") {
    const read = /^(?:already_read (S\d+)|already_read_noop (S\d+) x\d+|(S\d+) chars=\d+ document=true)$/.exec(summary);
    if (!read || !publicSource(store, read[1] ?? read[2] ?? read[3])) return;
  } else if (tool === "search") {
    if (!/^scope=(?:corpus|web|academic|official) results=\d+$/.test(summary)) return;
  } else if (tool === "raw_web_search") {
    if (!/^raw_web(?:_search_deduped)? results=\d+$/.test(summary)) return;
  } else return;
  return JSON.stringify({ summary });
}

// A successful repeated read can be emitted without an ok field. D5
// deliberately skips those. Match only minimalAlreadyReadPayload, with
// every literal recoverable by this author through the same quote handle.
function repeatPointer(m: ChatMessage, store: EvidenceStore): string | undefined {
  if (!m.content.includes('"no_new_evidence":true')) return;
  const d = JSON.parse(m.content);
  const source = publicSource(store, d?.source_id);
  if (!source || d.already_read !== true || d.no_new_evidence !== true ||
      !Array.isArray(d.exact_source_text) || !d.exact_source_text.length ||
      !Object.keys(d).every(k => ["already_read", "no_new_evidence", "source_id", "exact_source_text", "pins_updated"].includes(k)) ||
      JSON.stringify(d) !== m.content) return;
  for (const row of d.exact_source_text) {
    if (typeof row?.quote_id !== "string" || typeof row.text !== "string") return;
    const q = store.quote(row.quote_id);
    if (!q || q.quote_id !== row.quote_id || q.source_id !== source.source_id || q.text !== row.text) return;
    delete row.text;
  }
  d.in_catalog = true;
  return JSON.stringify(d);
}

export function projectD7History(messages: ChatMessage[], store: EvidenceStore) {
  const base = projectD5History(messages, store);
  let latest = messages.length - 1;
  while (latest >= 0 && messages[latest].role !== "assistant") latest--;
  let calls: ChatMessage["tool_calls"];
  const ranges = new Set<string>();
  let next = 0, d7Saved = 0;
  const wire = base.wire.map((m, i) => {
    if (i >= latest) return m;
    if (m.role === "assistant") {
      calls = m.tool_calls;
      next = 0;
      return m;
    }
    const call = calls?.[next++];
    if (m.role !== "tool" || !m.tool_call_id || call?.id !== m.tool_call_id) {
      calls = undefined;
      return m;
    }
    const name = call.function.name;
    try {
      const content = archivedSummary(m, name, store, ranges) ?? (name === "fetch" ? repeatPointer(m, store) : undefined);
      if (!content || content.length >= m.content.length) return m;
      d7Saved += m.content.length - content.length;
      return { ...m, content };
    } catch {
      // Truncated payloads and unknown digests stay as delivered.
      return m;
    }
  });
  return { wire, saved: base.saved + d7Saved, d7Saved };
}

const preview = (text: string, limit: number) =>
  JSON.stringify(text.length > limit ? text.slice(0, limit) + "…" : text);

// D5's 80-character previews are for selection only. Keep recent ones and
// disambiguate identical openings. Pinned text is always presented verbatim.
// The per-invocation index is rebuilt when a PDF continuation changes a body.
export function createD7Catalog(onSavings?: (chars: number) => void) {
  const indexes = new Map<string, { body: string; index: ReturnType<typeof judgmentIndex> }>();
  return (store: EvidenceStore, visible: ReadonlySet<string>) => {
    const pins = new Set(store.pinnedQuoteIds());
    const quotes = store.servedQuotes().filter(q => !visible.has(q.quote_id) && publicSource(store, q.source_id));
    const starts = new Map<string, number>();
    for (const q of quotes) {
      const key = q.text.slice(0, 48);
      starts.set(key, (starts.get(key) ?? 0) + 1);
    }
    let saved = 0;
    const rows = quotes.map((q, i) => {
      const body = store.get(q.source_id)!.extracted_text;
      let cached = indexes.get(q.source_id);
      if (!cached || cached.body !== body) {
        cached = { body, index: judgmentIndex(body) };
        indexes.set(q.source_id, cached);
      }
      const p = cached.index.forSpan(q.text);
      const meta = [q.quote_id, q.issue?.slice(0, 60), p?.locator, p?.role, p?.dissent && "דעת מיעוט"]
        .filter(Boolean).join(" | ");
      if (pins.has(q.quote_id)) return meta + "\n" + q.text;
      const old = preview(q.text, 80);
      const recent = i >= quotes.length - 2;
      const unique = starts.get(q.text.slice(0, 48)) === 1;
      // Avoid splitting a surrogate pair, and only shorten when it helps.
      const brief = recent || !unique || /[\uD800-\uDBFF]/.test(q.text.charAt(47)) ? old : preview(q.text, 48);
      const selected = brief.length < old.length ? brief : old;
      saved += old.length - selected.length;
      return meta + " | " + selected;
    });
    if (saved) onSavings?.(saved);
    return rows.length ? "קטלוג קטעים שנקראו. תצוגה מקדימה לזיהוי בלבד. לראיה צרף source_id ו־quote_id מאותו מקור.\n" +
      rows.join("\n") : "";
  };
}

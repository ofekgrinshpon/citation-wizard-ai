import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { ChatMessage, ToolSpec } from "../shared/model.ts";

// The D4 author delivers the answer. No other writer consumes an outline or brief.
// Keep the submission schema constant throughout the run, including forced turns.
export function d4SubmissionSpec(spec: ToolSpec): ToolSpec {
  const properties = { ...(spec.parameters.properties as Record<string, unknown>) };
  delete properties.research_synthesis;
  delete properties.drafting_brief;
  return { ...spec, parameters: { ...spec.parameters, properties } };
}

// Wire projection only. Never rewrite a persisted tool result, an assistant
// call, a user message, the evidence store, or the provider replay sequence.
// Rebuild pointers from scratch each turn: a tool may have become a digest.
export function compactD4Readings(messages: ChatMessage[], store: EvidenceStore) {
  const fetchIds = new Set<string>();
  const seen = new Set<string>();
  const metadata = new Map<string, Set<string>>();
  let saved = 0;
  const wire = messages.map(m => {
    if (m.role === "assistant") {
      // The provider may reuse an ID in a later turn for a different tool.
      fetchIds.clear();
      for (const c of m.tool_calls ?? []) if (c.function.name === "fetch") fetchIds.add(c.id);
    }
    if (m.role !== "tool" || !m.tool_call_id || !fetchIds.has(m.tool_call_id)) return m;
    let d: Record<string, unknown>;
    try { d = JSON.parse(m.content); } catch { return m; }
    if (d?.ok !== true || d.error || d.private_data || typeof d.source_id !== "string" ||
        !Array.isArray(d.exact_source_text) || !d.exact_source_text.length ||
        JSON.stringify(d) !== m.content) return m;
    const source = store.get(d.source_id);
    if (!source?.is_actual_document || source.fetch_status !== "ok" || source.user_document ||
        source.origin === "user_document") return m;

    // Only exact same-run/id/source/body text is interchangeable. Preserve
    // dissent, role, pinpoint and all locator/section failure signals.
    for (const row of d.exact_source_text) {
      if (typeof row?.quote_id !== "string" || typeof row.text !== "string") continue;
      const q = store.quote(row.quote_id);
      if (!q || q.source_id !== source.source_id || q.text !== row.text || q.quote_id !== row.quote_id) continue;
      if (seen.has(row.quote_id)) {
        delete row.text;
        row.same_text_as = row.quote_id;
      } else seen.add(row.quote_id);
    }
    // Suppress only identical metadata for this source, not different opinions
    // or text from different versions of a document.
    const known = metadata.get(source.source_id) ?? new Set<string>();
    for (const key of ["title", "summary", "judgment_identity", "text_length", "identity_found"]) {
      if (!(key in d)) continue;
      const signature = key + ":" + JSON.stringify(d[key]);
      if (known.has(signature)) delete d[key];
      else known.add(signature);
    }
    metadata.set(source.source_id, known);
    const content = JSON.stringify(d);
    if (content.length >= m.content.length) return m;
    saved += m.content.length - content.length;
    return { ...m, content };
  });
  return { wire, saved };
}

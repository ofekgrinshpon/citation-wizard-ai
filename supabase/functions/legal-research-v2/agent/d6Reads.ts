// Optional shorthand for an author-selected local read. Look only at the
// answered prefix of this exact model turn, including after a checkpoint.
// No synthetic calls, new I/O, inferred queries or edits to the transcript.
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { ChatMessage, ToolSpec } from "../shared/model.ts";
import type { SearchResult } from "../types.ts";

export function d6ToolSpec(tool: ToolSpec): ToolSpec {
  if (tool.name !== "fetch") return tool;
  return { ...tool, parameters: { ...tool.parameters, properties: {
    ...(tool.parameters.properties as Record<string, unknown>),
    same_turn_result: { type: "string", description:
      "קריאה מקומית נוספת אחרי fetch עם result_id באותו תור. ציין את מזהה התוצאה ובנוסף locator או query. אין צורך ב־source_id." },
  } } };
}

type Args = Record<string, unknown>;
const fields = new Set(["same_turn_result", "query", "locator", "want"]);

// Only a single, successful earlier fetch can establish this binding. The
// caller still checks the declared tool, plan, step limit and cached budget.
export function resolveTurnRead(
  args: Args, messages: readonly ChatMessage[], assistantIndex: number,
  discovered: ReadonlyMap<string, SearchResult>, store: EvidenceStore, allowPassages = false,
): Args | null {
  const key = args.same_turn_result;
  if (typeof key !== "string" || !/^R[0-9]+$/.test(key) || discovered.get(key)?.result_id !== key ||
      Object.keys(args).some(k => !fields.has(k) && !(allowPassages && k === "passages")) ||
      (args.want !== undefined && args.want !== "relevant_section") ||
      (args.locator === undefined && args.query === undefined && !(allowPassages && args.passages !== undefined)) ||
      [args.query, args.locator].some(x => x !== undefined && (typeof x !== "string" || !x.trim()))) return null;

  const msg = messages[assistantIndex];
  if (msg?.role !== "assistant" || !msg.tool_calls) return null;
  let sourceId: string | undefined;
  for (let i = assistantIndex + 1; i < messages.length; i++) {
    const reply = messages[i];
    const request = msg.tool_calls[i - assistantIndex - 1];
    if (reply.role !== "tool" || !request || request.id !== reply.tool_call_id) return null;
    if (request.function.name !== "fetch") continue;
    try {
      const first = JSON.parse(request.function.arguments);
      if (first?.result_id !== key) continue;
      if (sourceId || first.url !== undefined || first.source_id !== undefined ||
          first.same_turn_result !== undefined) return null;
      const out = JSON.parse(reply.content);
      if (out?.ok !== true || out.is_actual_document !== true || out.error || out.private_data ||
          out.authority_binding_withheld || out.expected_identity_conflict || out.authority_reuse ||
          out.same_work_recovered || out.authority_identity_corroborated === false ||
          typeof out.source_id !== "string") return null;
      const source = store.get(out.source_id);
      if (!source || source.source_id !== out.source_id || source.user_document || source.origin === "user_document" ||
          !source.is_actual_document || source.fetch_status !== "ok" || !source.extracted_text.trim()) return null;
      sourceId = source.source_id;
    } catch { return null; }
  }
  if (!sourceId) return null;
  // No result handle, URL, PDF continuation, retry or identity change can
  // enter runFetch. It will take its existing source_id-only branch.
  const { same_turn_result: _, ...focus } = args;
  return { source_id: sourceId, ...focus };
}

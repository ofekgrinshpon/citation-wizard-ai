import type { ChatResult } from "../shared/model.ts";

// These anchors only explain a private audit finding. They are never a
// source, an extract for the author, a proof of truth or a citation.
export interface ApplicationAnchors {
  rule_excerpt: string;
  question_excerpt: string;
}

export function anchored(text: string, excerpt: unknown): excerpt is string {
  if (typeof excerpt !== "string" || excerpt.length > 280 || excerpt.trim().length < 5) return false;
  const start = text.indexOf(excerpt);
  return start >= 0 && text.lastIndexOf(excerpt) === start;
}

// D5 uses a typed verdict to separate an application from direct evidence.
// Do not salvage a contradictory verdict, even via duplicate JSON keys. Both
// audit tools return one flat array of records (arrays of scalars allowed).
interface ReviewTool {
  name: string;
  parameters: { properties: Record<string, { items: { properties: object } }> };
}

export function d5Rows<T>(res: ChatResult, tool: ReviewTool, name: string): T[] | undefined {
  const call = res.tool_calls[0];
  const fields = tool.parameters.properties[name]?.items.properties;
  if (!res.ok || !["tool_calls", "stop"].includes(res.finish_reason ?? "") ||
      res.tool_calls.length !== 1 || call?.name !== tool.name || !fields) return;
  const raw = call.arguments;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return; }
  const rows = parsed?.[name];
  if (!Array.isArray(rows) || !rows.length || Object.keys(parsed).length !== 1) return;
  let count = 1;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    const names = Object.keys(row);
    if (names.some(k => !Object.prototype.hasOwnProperty.call(fields, k))) return;
    count += names.length;
  }
  const keys = raw.match(/"(?:[^"\\]|\\.)*"\s*:?/gu)?.filter(s => s.endsWith(":"));
  return keys?.length === count ? rows : undefined;
}

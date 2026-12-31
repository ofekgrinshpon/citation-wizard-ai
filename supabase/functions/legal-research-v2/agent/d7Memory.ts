// D7 is an internal, public-document-only author. Memory is derived from this
// run's existing ledger and quote store. It never selects or ranks evidence.
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { MAX_PINNED_QUOTES } from "../evidence/quotable.ts";
import type { ToolSpec } from "../shared/model.ts";
import type { SourceReadRow } from "../tools/acquisitionLedger.ts";

const supportsPins = (name: string) => name === "fetch" || name === "search" || name === "raw_web_search";

export function d7ToolSpec(tool: ToolSpec): ToolSpec {
  if (!supportsPins(tool.name)) return tool;
  return { ...tool, parameters: { ...tool.parameters, properties: {
    ...(tool.parameters.properties as Record<string, unknown>),
    keep_quote_ids: { type: "array", maxItems: MAX_PINNED_QUOTES, items: { type: "string" } },
  } } };
}

// The field is strictly local. Keep the assistant arguments intact for replay,
// but exclude the selection from resolution, deduplication, traces and I/O.
export function splitD7Pins(name: string, args: Record<string, unknown>) {
  if (!supportsPins(name) || !Object.prototype.hasOwnProperty.call(args, "keep_quote_ids")) {
    return { args, selection: undefined };
  }
  const { keep_quote_ids, ...operation } = args;
  return { args: operation, selection: keep_quote_ids };
}

// Only handles in existence *before* the assistant chose the tools can be
// bundled. Never bind a guessed ID from another call in this same turn.
// Replace before a read can rotate the chosen passage out of the FIFO.
// Reapplying this exact selection after a pre-I/O checkpoint is idempotent.
// Counters are advanced only when the corresponding reply is journaled.
export function applyD7Pins(store: EvidenceStore, ids: unknown, before?: number): boolean {
  return Array.isArray(ids) && ids.length <= MAX_PINNED_QUOTES &&
    ids.every(id => {
      const handle = typeof id === "string" && /^S[1-9]\d*-q([1-9]\d*)$/.exec(id);
      return !!handle && before !== undefined && Number.isSafeInteger(before) && Number(handle[1]) <= before;
    }) && store.pinQuotes(ids);
}

// The ledger may also contain arbitrary search terms. Only compact, numeric
// section and paragraph handles enter the map. A miss is about an attempt
// on the extracted body, never a claim about the law or completeness.
function location(token: string): string | undefined {
  if (typeof token !== "string" || token.length > 48) return;
  if (/^\d{1,5}[א-ת]{0,2}(?:\([א-ת\d]{1,3}\)){0,3}$/u.test(token)) return token;
  const p = /^paragraph:(\d{1,5})\|([א-ת]{0,20})$/u.exec(token);
  if (p) return "¶" + p[1] + (p[2] ? "/" + p[2] : "");
}

export function d7ReadHint(row: SourceReadRow | null): string {
  if (!row) return "";
  const recent = (tokens: string[]) => tokens.map(location).filter(Boolean).slice(-6).join(",");
  const attempts = recent(row.attempted_locators ?? []);
  const misses = recent(row.missing_locators);
  const repeats = row.consecutive_no_new_quotes;
  return [
    attempts && "נוסו " + attempts,
    misses && "לא אותרו בניסיון קודם " + misses,
    repeats && Number.isSafeInteger(repeats) && repeats > 0 ? repeats + " ברצף בלי קטע חדש" : "",
  ].filter(Boolean).join(" | ");
}

import type { PlanJournal } from "./designAExecution.ts";
import type { ChatMessage, ChatToolCall } from "../shared/model.ts";

/** Server checkpoint only. The original assistant message holds calls/reasoning. */
export interface PendingToolTurn {
  run_id: string;
  step: number;
  assistant_index: number;
  readable_before: number;
  quotes_before?: number;
  units_before?: number;
  extended_text?: boolean;
  model_ms: number;
  context_chars: number;
  prompt_tokens: number;
  completion_tokens: number;
  tool_ms: number;
  turn_action: string;
  turn_no_op: boolean;
  /** The next two unanswered searches were debited together. Never resend either after a crash. */
  parallel_search?: [string, string];
  plan?: PlanJournal;
  /** Crash recovery for the first unanswered public fetch only, scoped to this turn. */
  public_fetch?: { call_id: string; attempts: 1 | 2 };
}

/** Journal a public read before I/O. Never replay model requests or spend on this path. */
export async function beginPublicFetch(
  turn: PendingToolTurn, callId: string, save: () => Promise<boolean>,
): Promise<"start" | "pause" | "skip"> {
  const previous = turn.public_fetch;
  if (previous && previous.call_id !== callId) throw new Error("invalid_pending_tool_turn");
  if (previous?.attempts === 2) return "skip";
  turn.public_fetch = { call_id: callId, attempts: previous ? 2 : 1 };
  if (await save()) return "start";
  // A rejected checkpoint didn't dispatch anything. Keep the prior count.
  if (previous) turn.public_fetch = previous;
  else delete turn.public_fetch;
  return "pause";
}

/**
 * Resume only the unanswered suffix of this exact assistant turn. A repeated
 * call ID in an earlier turn is unrelated; duplicate IDs inside this turn or
 * mismatched/out-of-order results are invalid and must never be dispatched.
 */
export function pendingToolCalls(
  messages: ChatMessage[],
  pending: PendingToolTurn,
  runId: string,
  step: number,
  allowSearchWindow = false,
  allowPlan = false,
): ChatToolCall[] {
  const invalid = () => { throw new Error("invalid_pending_tool_turn"); };
  if (!pending || pending.run_id !== runId || pending.step !== step ||
    !Number.isInteger(pending.assistant_index) || pending.assistant_index < 0) return invalid();
  const assistant = messages[pending.assistant_index];
  if (assistant?.role !== "assistant" || !assistant.tool_calls?.length) return invalid();
  const ids = new Set<string>();
  const calls = assistant.tool_calls.map((c) => {
    if (!c.id || ids.has(c.id) || !c.function?.name || typeof c.function.arguments !== "string") return invalid();
    ids.add(c.id);
    return { id: c.id, name: c.function.name, arguments: c.function.arguments };
  });
  const results = messages.slice(pending.assistant_index + 1);
  if (results.length > calls.length) return invalid();
  for (let i = 0; i < results.length; i++) {
    if (results[i].role !== "tool" || results[i].tool_call_id !== calls[i].id) return invalid();
  }
  const marker = pending.public_fetch;
  if (marker && (marker.call_id !== calls[results.length]?.id ||
    calls[results.length]?.name !== "fetch" || (marker.attempts !== 1 && marker.attempts !== 2))) return invalid();
  const pendingCalls = calls.slice(results.length);
  const pair = pending.parallel_search;
  const plan = pending.plan;
  if (plan !== undefined && (!allowPlan || !plan || marker || pair || plan.version !== 1 ||
    pendingCalls[0]?.name !== "research_plan" || pendingCalls[0].id !== plan.call_id ||
    pendingCalls[0].arguments !== plan.arguments)) return invalid();
  // Only a server-selected compact pilot can journal a pair inside a larger
  // turn. It must start at the cursor, even when earlier tools succeeded.
  if (pair !== undefined && (marker || !Array.isArray(pair) || pair.length !== 2 ||
    (!allowSearchWindow && calls.length !== 2) || pendingCalls.length < 2 ||
    pendingCalls.slice(0, 2).some((c, i) => c.name !== "search" || c.id !== pair[i]))) return invalid();
  return pendingCalls;
}

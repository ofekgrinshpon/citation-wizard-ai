import { afterEach, describe, expect, it, vi } from "vitest";
import { beginPublicFetch, pendingToolCalls, type PendingToolTurn } from "../../supabase/functions/legal-research-v2/agent/pendingToolTurn.ts";
import { runResearchAgent } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { newUsageLedger, type ChatMessage } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { extractByContentType, runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch.ts";
import { DEFAULT_BUDGETS } from "../../supabase/functions/legal-research-v2/types.ts";

const url = "https://repo.example.edu/paper.doc";
const bytes = (s: string) => new TextEncoder().encode(s);
const pending = (): PendingToolTurn => ({
  run_id: "paper", step: 4, assistant_index: 0, readable_before: 0, model_ms: 100,
  context_chars: 100, prompt_tokens: 50, completion_tokens: 10, tool_ms: 0,
  turn_action: "", turn_no_op: false,
});
const messages: ChatMessage[] = [{ role: "assistant", content: "", tool_calls: [
  { id: "first", type: "function", function: { name: "fetch", arguments: JSON.stringify({ url }) } },
  { id: "next", type: "function", function: { name: "fetch", arguments: JSON.stringify({ url }) } },
] }];
afterEach(() => vi.unstubAllGlobals());

describe("public document extraction", () => {
  it("rejects OLE by its bytes even under an incorrect MIME type or extension", async () => {
    const ole = Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0);
    for (const [location, mime] of [[url, "application/msword"], [url + "x", "text/html"]]) {
      expect(await extractByContentType(location, mime, ole))
        .toEqual({ text: "", error: "unsupported_ole_document" });
    }
  });
  it("does not turn a binary payload into text or keep NULs in JSONB", async () => {
    expect(await extractByContentType(url, "text/html", bytes("<html>א\0ב</html>")))
      .toEqual({ text: "", error: "unsupported_binary_content" });
  });
  it("keeps readable text and HTML from legacy Word links", async () => {
    for (const input of ["תוכן קריא", "<html><body><p>תוכן קריא</p></body></html>"]) {
      const result = await extractByContentType(url, "application/msword", bytes(input));
      expect(result.error).toBeUndefined();
      expect(result.text).toContain("תוכן קריא");
    }
  });
});

describe("per-call public fetch recovery", () => {
  it("persists one retry, validates the exact pending call, and does not count a failed save", async () => {
    const turn = pending();
    expect(await beginPublicFetch(turn, "first", async () => false)).toBe("pause");
    expect(turn.public_fetch).toBeUndefined();
    let saved = "";
    const save = async () => { saved = JSON.stringify(turn); return true; };
    expect(await beginPublicFetch(turn, "first", save)).toBe("start");
    const resumed: PendingToolTurn = JSON.parse(saved);
    expect(resumed.public_fetch?.attempts).toBe(1);
    expect(await beginPublicFetch(resumed, "first", async () => false)).toBe("pause");
    expect(resumed.public_fetch?.attempts).toBe(1);
    const persist = async () => { saved = JSON.stringify(resumed); return true; };
    expect(await beginPublicFetch(resumed, "first", persist)).toBe("start");
    expect(await beginPublicFetch(JSON.parse(saved), "first", persist)).toBe("skip");
    expect(() => pendingToolCalls(messages, {
      ...turn, public_fetch: { call_id: "next", attempts: 1 },
    }, "paper", 4)).toThrow("invalid_pending_tool_turn");
  });

  it("blocks I/O pending a durable marker without poisoning the URL cache", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const store = new EvidenceStore();
    const reserve = vi.fn(() => true);
    const result = await runFetch(store, new Map(), { url }, undefined, {
      reserveHttpAttempt: reserve, beforePublicFetch: async () => "pause",
    });
    expect(result.error).toBe("fetch_checkpoint_failed");
    expect(reserve).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(store.all()).toEqual([]);
  });

  it("keeps the failure for a targeted reread or a forced retry of a twice-interrupted URL", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const store = new EvidenceStore();
    const reserve = vi.fn(() => true);
    const options = { reserveHttpAttempt: reserve, beforePublicFetch: async () => "skip" as const };
    const first = await runFetch(store, new Map(), { url }, undefined, options);
    expect(first.fetch_budget_accounted).toBe(true);
    expect(first.error).toBe("fetch_interrupted_twice");
    for (const input of [
      { source_id: first.source_id, query: "בדיקה" },
      { url, refetch_reason: "second copy" },
    ]) {
      const cached = await runFetch(store, new Map(), input, undefined, { reserveHttpAttempt: reserve });
      expect(cached.error).toBe(first.error);
      expect(cached.ok).toBe(false);
      expect(cached.deduped).toBe(true);
      expect(cached.already_read).toBeUndefined();
      expect(cached.http_attempts).toBe(0);
      expect(cached.fetch_budget_accounted).toBe(true);
    }
    expect(store.all()).toHaveLength(1);
    expect(store.readable()).toHaveLength(0);
    expect(reserve).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it("acknowledges an interrupted fetch and its sibling without a third read, new model turn or evidence", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const policy = new StopPolicy(DEFAULT_BUDGETS);
    policy.steps = 4;
    const store = new EvidenceStore();
    const run = await runResearchAgent({
      admin: {} as never, store, policy, usage: newUsageLedger(), model: "offline",
      intake: { run_id: "paper", budgets: DEFAULT_BUDGETS, question: "בדיקה", normalized_question: "בדיקה",
        docket_obligations: [], statute_obligations: [], attachment_text: null },
      priorMessages: messages,
      pendingToolTurn: { ...pending(), public_fetch: { call_id: "first", attempts: 2 } },
      checkpoint: async () => true, maxStepsThisChunk: 1,
    });
    expect(run.error).toBeUndefined();
    expect(run.messages.slice(1).map(m => m.tool_call_id)).toEqual(["first", "next"]);
    for (const message of run.messages.slice(1)) {
      const payload = JSON.parse(message.content);
      expect(payload.ok).toBe(false);
      expect(payload.error).toBe("fetch_interrupted_twice");
      expect(payload.http_attempts).toBe(0);
      expect(payload.already_read).toBeUndefined();
      expect(JSON.parse(message.digest ?? "{}").summary).toBe("failed: fetch_interrupted_twice");
    }
    expect(run.trace.map(entry => entry.summary)).toEqual([
      "failed: fetch_interrupted_twice", "failed: fetch_interrupted_twice",
    ]);
    expect(run.pending_tool_turn).toBeNull();
    expect(policy.steps).toBe(4);
    expect(policy.fetch_calls).toBe(0);
    expect(policy.fetch_retry_calls).toBe(0);
    expect(store.readable()).toHaveLength(0);
    expect(network).not.toHaveBeenCalled();
  });
});

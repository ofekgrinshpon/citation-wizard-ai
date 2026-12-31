import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deserializeAgentState, runResearchAgent, type AgentStateJson,
} from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { newUsageLedger, type ChatMessage } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { RunTimer } from "../../supabase/functions/legal-research-v2/shared/timing.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

const call = (id: string, name = "search", args: object = { query: id, scope: "web" }) =>
  ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
const pin = (id: string) => call(id, "pin_quotes", { quote_ids: [] });
const mixed = [pin("p"), call("a"), call("b"), call("c"), call("d"), pin("q")];
const queries: string[] = [];
let active = 0, peak = 0;

beforeEach(() => {
  resetResultIds();
  queries.length = active = peak = 0;
  vi.stubGlobal("Deno", { env: { get: (name: string) => name === "PERPLEXITY_API_KEY" ? "offline" : undefined } });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    queries.push(query);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return Response.json({ results: [{ title: query, url: "https://court.gov.il/" + query }] });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// Resume one accepted synthetic turn so no author request is needed.
function fixture(calls = mixed, budget = 4, variant: Intake["research_variant"] = "d5") {
  const intake: Intake = {
    run_id: "run", question: "חוזים", normalized_question: "חוזים", attachment_text: null,
    docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS, max_search_calls: budget },
    agent_authored_answer: true, output_mode: "answer", research_variant: variant, ask_user_enabled: true,
  };
  const saves: { state: AgentStateJson; sent: number }[] = [];
  const timer = new RunTimer();
  const run = (state?: AgentStateJson, accept: (s: AgentStateJson) => boolean = () => true) => {
    const resume = state && deserializeAgentState(intake, structuredClone(state));
    const policy = resume?.policy ?? new StopPolicy(intake.budgets);
    if (!resume) policy.steps = 2;
    const priorMessages: ChatMessage[] = resume?.messages ?? [{ role: "assistant", content: "", tool_calls: calls }];
    return runResearchAgent({
      admin: {} as never, store: resume?.store ?? new EvidenceStore(), model: "offline", usage: newUsageLedger(),
      intake, policy, priorMessages, discovered: resume?.discovered, stats: resume?.stats, timer,
      commit: resume?.commit, ledger: resume?.ledger, trace: resume?.trace, maxStepsThisChunk: 1,
      pendingToolTurn: resume?.pending_tool_turn ?? {
        run_id: "run", step: 2, assistant_index: 0, readable_before: 0, model_ms: 1, context_chars: 5,
        prompt_tokens: 3, completion_tokens: 2, tool_ms: 0, turn_action: "", turn_no_op: false,
      },
      checkpoint: async s => { saves.push({ state: structuredClone(s), sent: queries.length }); return accept(s); },
    });
  };
  return { run, timer, saves };
}

describe("D5 adjacent search pairs", () => {
  it("journals each pair before dispatch, commits both replies together, and overlaps at most two searches", async () => {
    const { run, timer, saves } = fixture();
    const result = await run();
    expect(queries).toEqual(["a", "b", "c", "d"]);
    expect(peak).toBe(2);
    expect(result.stats.overlapping_search_pairs).toBe(2);
    expect(timer.toJSON().counts.search).toBe(2);
    expect(timer.turns).toHaveLength(1);
    expect(result.messages.slice(1).map(m => m.tool_call_id)).toEqual(mixed.map(c => c.id));
    expect([...result.discovered.values()].map(r => r.result_id)).toEqual(["R1", "R2", "R3", "R4"]);
    const snapshots = saves.filter(({ state }) => state.pending_tool_turn);
    expect(snapshots.map(({ state: s, sent }) =>
      [s.pending_tool_turn?.parallel_search, s.policy.search_calls.web, s.messages.length, sent])).toEqual([
      [undefined, 0, 2, 0], [["a", "b"], 2, 2, 0], [undefined, 2, 4, 2],
      [["c", "d"], 4, 4, 2], [undefined, 4, 6, 4], [undefined, 4, 7, 4],
    ]);
  });

  it("never resends an uncertain pair, keeps the prefix and runs only the still-unstarted suffix", async () => {
    const { run, saves } = fixture();
    await run();
    const pending = saves.find(s => s.state.pending_tool_turn?.parallel_search?.[0] === "a")!.state;
    queries.length = 0;
    const resumed = await run(pending);
    expect(queries).toEqual(["c", "d"]);
    expect(resumed.messages.slice(2, 4).map(m => JSON.parse(m.content).error)).toEqual(["search_interrupted", "search_interrupted"]);
    expect(resumed.messages.slice(1).map(m => m.tool_call_id)).toEqual(mixed.map(c => c.id));
    expect(resumed.stats).toMatchObject({ pin_updates: 2, interrupted_search_pairs: 1, overlapping_search_pairs: 1 });
    expect(resumed.policy.totalSearchCalls).toBe(4);
    expect(resumed.discovered.size).toBe(2);
    expect(resumed.policy.steps).toBe(2);
  });

  it("rejects a displaced marker, invalid batch or a D5 cursor on another arm before dispatch", async () => {
    const { run, saves } = fixture();
    await run();
    const pending = saves.find(s => s.state.pending_tool_turn?.parallel_search)!.state;
    queries.length = 0;
    expect((await fixture(mixed, 4, "d4_fast").run(pending)).error).toBe("invalid_pending_tool_turn");
    const invalid = structuredClone(pending);
    invalid.messages[0].tool_calls!.push(call("doc", "read_range"));
    expect((await run(invalid)).error).toBe("invalid_pending_tool_turn");
    pending.pending_tool_turn!.parallel_search = ["b", "c"];
    expect((await run(pending)).error).toBe("invalid_pending_tool_turn");
    expect(queries).toEqual([]);
  });

  it("does not dispatch or retain a debit when a later checkpoint is rejected", async () => {
    const { run } = fixture();
    const result = await run(undefined, s => s.pending_tool_turn?.parallel_search?.[0] !== "c");
    expect(result.paused).toBe(true);
    expect(result.pending_tool_turn?.parallel_search).toBeUndefined();
    expect(result.policy.totalSearchCalls).toBe(2);
    expect(queries).toEqual(["a", "b"]);
    expect(result.messages.slice(1).map(m => m.tool_call_id)).toEqual(["p", "a", "b"]);
  });

  it("merges duplicates, reuses a prior result and preserves serial quota denials", async () => {
    const repeat = (id: string) => call(id, "search", { query: "a" });
    const result = await fixture([call("a"), repeat("b"), repeat("c"), call("d"), call("e")], 2).run();
    expect(queries).toEqual(["a", "d"]);
    expect(result.stats).toMatchObject({ merged_search_pairs: 1, direct_search_cache_hits: 2 });
    expect(result.policy.totalSearchCalls).toBe(2);
    expect(JSON.parse(result.messages[result.messages.length - 1].content).error).toContain("budget_exhausted:search");
  });

  it("keeps denied queries local and never prefetches across a clarification", async () => {
    const blocked = call("bad", "search", { query: "person@example.org" });
    const ask = call("ask", "ask_user", { question: "איזה תחום?" });
    const result = await fixture([call("a"), blocked, ask, call("b"), call("c")]).run();
    expect(queries).toEqual(["a"]);
    expect(JSON.parse(result.messages[2].content).error).toBe("public_legal_terms_only");
    expect(result.messages.slice(-2).map(m => JSON.parse(m.content).skipped)).toEqual(["awaiting_user", "awaiting_user"]);
    expect(result.policy.totalSearchCalls).toBe(1);
  });

  it("does not change mixed-turn scheduling for D4 Fast", async () => {
    const result = await fixture(mixed, 4, "d4_fast").run();
    expect(queries).toEqual(["a", "b", "c", "d"]);
    expect(peak).toBe(1);
    expect(result.stats.overlapping_search_pairs).toBe(0);
  });
});

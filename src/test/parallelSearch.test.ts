import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setCostWriter, withCostTelemetry, type CostEvent } from "../../supabase/functions/_shared/costTelemetry.ts";
import { parallelSearchPair } from "../../supabase/functions/legal-research-v2/agent/parallelSearch.ts";
import { pendingToolCalls, type PendingToolTurn } from "../../supabase/functions/legal-research-v2/agent/pendingToolTurn.ts";
import { runResearchAgent, type AgentStateJson } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { newUsageLedger, type ChatMessage, type ChatToolCall } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import { DEFAULT_BUDGETS, type Intake, type SearchResult } from "../../supabase/functions/legal-research-v2/types.ts";

const call = (id: string, query: string, scope = "web", limit = 6): ChatToolCall =>
  ({ id, name: "search", arguments: JSON.stringify({ query, scope, limit }) });

const response = (path: string) => Response.json({
  results: [{ title: "פסק דין", url: "https://court.gov.il/" + path, snippet: "הודעה מוקדמת" }],
});
const net = vi.fn(async (_url: string, _options: RequestInit) => response("result"));
const rpc = vi.fn(async () => ({ data: [
  { document_id: "11111111-1111-4111-8111-111111111111", document_title: "פסק דין", source_type: "caselaw" },
] }));
beforeEach(() => {
  resetResultIds();
  vi.clearAllMocks();
  vi.stubGlobal("Deno", { env: { get: (k: string) => k === "PERPLEXITY_API_KEY" ? "fake" : undefined } });
  vi.stubGlobal("fetch", net);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); __setCostWriter(null); });

function setup(maxSearch = 2) {
  const budgets = { ...DEFAULT_BUDGETS, max_search_calls: maxSearch };
  const policy = new StopPolicy(budgets);
  policy.steps = 2;
  const turn: PendingToolTurn = {
    run_id: "run", step: 2, assistant_index: 0, readable_before: 0, model_ms: 1,
    context_chars: 10, prompt_tokens: 1, completion_tokens: 1, tool_ms: 0, turn_action: "", turn_no_op: false,
  };
  const question = "חוזים בישראל";
  const intake: Intake = {
    run_id: "run", question, normalized_question: question, attachment_text: "confidential",
    budgets, docket_obligations: [], statute_obligations: [],
  };
  return {
    calls: [call("a", "הודעה מוקדמת"), call("b", "הפרת חוזה")], turn, policy,
    discovered: new Map<string, SearchResult>(), intake, admin: { rpc } as never,
    declared: new Set(["search"]), caseLawRequested: false, deadlineAt: Infinity,
    save: vi.fn(async () => true), onStart: vi.fn(),
  };
}
const messages = (calls: ChatToolCall[]): ChatMessage[] => [{
  role: "assistant", content: "", tool_calls: calls.map(({ id, name, arguments: args }) =>
    ({ id, type: "function", function: { name, arguments: args } })),
}];

describe("bounded independent discovery", () => {
  it("starts both requests after the same debit checkpoint and assigns IDs in call order even if the second response wins", async () => {
    const opts = setup();
    opts.discovered.set("R9", { result_id: "R9", origin: "corpus", title: "prior" });
    opts.save.mockImplementationOnce(async () => {
      expect(net).not.toHaveBeenCalled();
      expect(opts.turn.parallel_search).toEqual(["a", "b"]);
      expect(opts.policy.totalSearchCalls).toBe(2);
      return true;
    });
    let release!: (r: Response) => void;
    net.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockImplementationOnce(async () => response("second"));
    const run = parallelSearchPair(opts);
    await vi.waitFor(() => expect(net).toHaveBeenCalledTimes(2));
    release(response("first"));
    const out = await run;
    expect(out.outputs?.get("a")?.results[0]).toMatchObject({ result_id: "R10", url: "https://court.gov.il/first" });
    expect(out.outputs?.get("b")?.results[0]).toMatchObject({ result_id: "R11", url: "https://court.gov.il/second" });
    expect(opts.discovered.size).toBe(1);
  });

  it("shares exactly one billable attempt for an identical search, including empty results", async () => {
    const opts = setup(1);
    opts.calls[1] = call("b", "הודעה  מוקדמת", "web", 8);
    net.mockImplementationOnce(async () => Response.json({ results: [] }));
    const out = await parallelSearchPair(opts);
    expect(net).toHaveBeenCalledOnce();
    expect(JSON.parse(String(net.mock.calls[0][1].body)).max_results).toBe(8);
    expect(opts.policy.totalSearchCalls).toBe(1);
    expect(out.outputs?.get("b")).toMatchObject({ reused: true, results: [] });
  });

  it("records a redacted provider attempt per actual request for parallel and merged searches", async () => {
    const rows: CostEvent[] = [];
    const run = "11111111-1111-4111-8111-111111111111";
    let flushed!: Promise<void>;
    __setCostWriter(async batch => { rows.push(...batch); });
    await withCostTelemetry("legal-research-v2", async () => {
      await parallelSearchPair(setup());
      const same = setup();
      same.calls[1] = call("b", "הודעה מוקדמת");
      await parallelSearchPair(same);
    }, { init: { requestId: run, feature: "legal_research" }, onFlush: pending => { flushed = pending; } });
    await flushed;
    expect(net).toHaveBeenCalledTimes(3);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map(r => r.id)).size).toBe(3);
    for (const r of rows) expect(r).toMatchObject({
      telemetry_request_id: run, stage: "v2_raw_web_search", endpoint: "search", request_count: 1,
    });
    expect(JSON.stringify(rows)).not.toMatch(/הודעה|חוזה|confidential/);
  });

  it("keeps the first web case search constrained and the second broad", async () => {
    const opts = setup();
    opts.caseLawRequested = true;
    opts.calls[1] = call("b", "הודעה מוקדמת");
    await parallelSearchPair(opts);
    const params = net.mock.calls.map(c => JSON.parse(String(c[1].body)));
    expect(params[0].search_domain_filter).toContain("court.gov.il");
    expect(params[1].search_domain_filter).toBeUndefined();
    expect(opts.policy.totalSearchCalls).toBe(2);
  });

  it("preserves a successful local sibling when the remote provider fails", async () => {
    const opts = setup();
    opts.calls[1] = call("b", "פסיקה", "corpus");
    net.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    const out = await parallelSearchPair(opts);
    expect(out.outputs?.get("a")?.error).toContain("503");
    expect(out.outputs?.get("b")?.results[0]).toMatchObject({ candidate_kind: "local_document", result_id: "R1" });
    expect(opts.policy.search_calls).toMatchObject({ web: 1, corpus: 1 });
    expect(net).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledOnce();
  });

  it("does not issue, debit or journal an ineligible pair", async () => {
    const opts = setup();
    const cached = new Map([["R1", { title: "case", url: "https://court.gov.il/1",
      origin: "perplexity:web", result_id: "R1", query_key: "raw:הודעה מוקדמת|" }]]);
    const plan = { search_scope: "corpus", external_search: false } as Intake["task_plan"];
    for (const candidate of [
      setup(1), { ...opts, discovered: cached }, { ...opts, declared: new Set<string>() },
      { ...opts, intake: { ...opts.intake, task_plan: plan } },
      ...[call("b", "הודעה שם-חסוי"), call("b", "נדב 123456789"), call("b", "חוזה", "unknown"),
        call("b", "סיום חוזה שם-חסוי", "corpus"), { ...opts.calls[1], name: "submit_research_memo" },
      ].map(second => ({ ...opts, calls: [opts.calls[0], second] })),
    ]) {
      expect((await parallelSearchPair(candidate)).outputs).toBeUndefined();
      expect(candidate.policy.totalSearchCalls).toBe(0);
      expect(candidate.save).not.toHaveBeenCalled();
    }
    expect(net).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("pauses before dispatch on failed persistence or a deadline crossed during the save", async () => {
    for (const saved of [true, false]) {
      const opts = setup();
      const time = vi.spyOn(Date, "now").mockReturnValue(10);
      opts.deadlineAt = 20;
      opts.save.mockImplementationOnce(async () => { time.mockReturnValue(21); return saved; });
      expect((await parallelSearchPair(opts)).pause).toBe(true);
      expect(opts.turn.parallel_search).toBeUndefined();
      expect(opts.policy.totalSearchCalls).toBe(0);
      expect(opts.save).toHaveBeenCalledTimes(saved ? 2 : 1);
    }
    expect(net).not.toHaveBeenCalled();
  });

  it("rejects a marker with reordered calls, outstanding fetch or partial acknowledgment", () => {
    const { turn, calls } = setup();
    const msg = messages(calls);
    turn.parallel_search = ["a", "b"];
    expect(pendingToolCalls(msg, turn, "run", 2)).toEqual(calls);
    expect(() => pendingToolCalls(msg, { ...turn, parallel_search: ["b", "a"] }, "run", 2)).toThrow();
    expect(() => pendingToolCalls(msg, { ...turn, public_fetch: { call_id: "a", attempts: 1 } }, "run", 2)).toThrow();
    expect(() => pendingToolCalls([...msg, { role: "tool", content: "", tool_call_id: "a" }], turn, "run", 2)).toThrow();
    const prefix = { ...call("doc", "contract"), name: "read_range" };
    expect(() => pendingToolCalls([...messages([prefix, ...calls]),
      { role: "tool", content: "", tool_call_id: "doc" }], turn, "run", 2)).toThrow();
  });
});

describe("research loop paired search integration", () => {
  it("does not pre-dispatch search siblings from an invalid document batch on resume", async () => {
    const opts = setup();
    const preceding = ["x", "y", "z"].map(id => ({ ...call(id, "חוזה"), name: "read_range" }));
    const result = await runResearchAgent({
      admin: opts.admin, store: new EvidenceStore(), usage: newUsageLedger(), model: "offline",
      policy: opts.policy, intake: opts.intake, pendingToolTurn: opts.turn, maxStepsThisChunk: 1,
      priorMessages: [...messages([...preceding, ...opts.calls]), ...preceding.map(c => ({
        role: "tool" as const, tool_call_id: c.id, content: JSON.stringify({ error: "invalid_document_batch" }),
      }))],
    });
    expect(result.messages.slice(-2).map(m => JSON.parse(m.content).error))
      .toEqual(["invalid_document_batch", "invalid_document_batch"]);
    expect(result.policy.totalSearchCalls).toBe(0);
    expect(net).not.toHaveBeenCalled();
  });

  it("keeps the serial budget denial for the second distinct search if only one slot remains", async () => {
    const opts = setup(1);
    const result = await runResearchAgent({
      admin: opts.admin, store: new EvidenceStore(), usage: newUsageLedger(), model: "offline",
      policy: opts.policy, intake: opts.intake, pendingToolTurn: opts.turn, maxStepsThisChunk: 1,
      priorMessages: messages(opts.calls),
    });
    expect(result.policy.totalSearchCalls).toBe(1);
    expect(result.discovered.size).toBe(1);
    expect(JSON.parse(result.messages.at(-1)!.content).error).toContain("budget_exhausted:search");
    expect(net).toHaveBeenCalledOnce();
  });

  it("does not warn about repetition when widening the court filter discovers another judgment", async () => {
    const opts = setup();
    opts.intake.question = "בדוק לפי פסיקה ישראלית";
    opts.calls[1] = call("b", "הודעה מוקדמת");
    net.mockImplementationOnce(async () => response("judgment-a")).mockImplementationOnce(async () => response("judgment-b"));
    const result = await runResearchAgent({
      admin: opts.admin, store: new EvidenceStore(), usage: newUsageLedger(), model: "offline",
      policy: opts.policy, intake: opts.intake, pendingToolTurn: opts.turn, maxStepsThisChunk: 1,
      priorMessages: messages(opts.calls),
    });
    expect(result.discovered.size).toBe(2);
    expect(result.stats.repeated_tool_calls_prevented).toBe(0);
    expect(JSON.parse(result.messages.at(-1)!.content).repetition_warning).toBeUndefined();
    expect(net).toHaveBeenCalledTimes(2);
  });

  it("merges the same query while retaining two replies, one handle and the original repetition warning", async () => {
    const opts = setup(1);
    opts.calls[1] = call("b", "הודעה מוקדמת");
    const result = await runResearchAgent({
      admin: opts.admin, store: new EvidenceStore(), usage: newUsageLedger(), model: "offline",
      policy: opts.policy, intake: opts.intake, pendingToolTurn: opts.turn, maxStepsThisChunk: 1,
      priorMessages: messages(opts.calls),
    });
    expect(result.policy.totalSearchCalls).toBe(1);
    expect(result.stats.merged_search_pairs).toBe(1);
    expect(result.discovered.size).toBe(1);
    const [first, second] = result.messages.slice(1).map(m => JSON.parse(m.content));
    expect(second.results).toEqual(first.results);
    expect(second.repetition_warning).toBeTruthy();
    expect(second.deduped_query).toBe(true);
    expect(net).toHaveBeenCalledOnce();
  });

  it("saves both results before the next model step and never resends either request from an in-flight marker", async () => {
    const opts = setup();
    const saved: AgentStateJson[] = [];
    const run = (state?: AgentStateJson) => runResearchAgent({
      admin: opts.admin, store: new EvidenceStore(), usage: newUsageLedger(), model: "offline",
      policy: state ? StopPolicy.fromJSON(opts.intake.budgets, state.policy) : opts.policy, intake: opts.intake,
      priorMessages: state?.messages ?? messages(opts.calls), pendingToolTurn: state?.pending_tool_turn ?? opts.turn,
      maxStepsThisChunk: 1, checkpoint: async s => { saved.push(structuredClone(s)); return true; },
    });
    const result = await run();
    expect(result.messages.slice(1).map(m => m.tool_call_id)).toEqual(["a", "b"]);
    expect(result.trace.map(t => t.input)).toEqual([{}, {}]);
    expect(result.discovered.size).toBe(2);
    expect(result.stats.overlapping_search_pairs).toBe(1);
    expect(result.policy.totalSearchCalls).toBe(2);
    expect(saved.some(s => s.messages.length === 2)).toBe(false);
    const pending = saved.find(s => s.pending_tool_turn?.parallel_search);
    expect(pending).toBeDefined();
    expect(saved.some(s => s.messages.length === 3 && !s.pending_tool_turn?.parallel_search)).toBe(true);
    const resumed = await run(pending);
    expect(resumed.messages.slice(1).map(m => JSON.parse(m.content).error)).toEqual(["search_interrupted", "search_interrupted"]);
    expect(resumed.discovered.size).toBe(0);
    expect(resumed.stats.interrupted_search_pairs).toBe(1);
    expect(resumed.policy.totalSearchCalls).toBe(2);
    expect(net).toHaveBeenCalledTimes(2);
  });
});

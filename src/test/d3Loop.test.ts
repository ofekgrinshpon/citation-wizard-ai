import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deserializeAgentState, runResearchAgent, serializeAgentState,
} from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, type ChatResult, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger.ts";
import { runAcquireAuthority } from "../../supabase/functions/legal-research-v2/tools/acquisitionOrchestrator.ts";
import { runSearch } from "../../supabase/functions/legal-research-v2/tools/search.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async (original) => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));
vi.mock("../../supabase/functions/legal-research-v2/tools/search.ts", async (original) => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/tools/search.ts")>(), runSearch: vi.fn(),
}));

vi.mock("../../supabase/functions/legal-research-v2/tools/acquisitionOrchestrator.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/tools/acquisitionOrchestrator.ts")>(),
  runAcquireAuthority: vi.fn(),
}));

function fixture(variant: Intake["research_variant"]) {
  const question = "מה נקבע בפסיקה הישראלית על תקופת ההודעה המוקדמת?";
  const intake: Intake = {
    ...ORDINARY_RESEARCH_SETTINGS, run_id: crypto.randomUUID(), question, normalized_question: question,
    attachment_text: null, docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
    agent_authored_answer: true, ask_user_enabled: true, output_mode: "answer",
    ...(variant ? { research_variant: variant } : {}),
  };
  const admin = { from: vi.fn(), rpc: vi.fn(), storage: {}, auth: {}, functions: {} };
  return { intake, store: new EvidenceStore(), admin, usage: newUsageLedger(), model: ORDINARY_RESEARCH_SETTINGS.agent_model };
}

function call(name: string, args: object): ChatResult {
  return {
    ok: true, http_status: 200, terminal: false, content: "", finish_reason: "tool_calls",
    prompt_tokens: 1, completion_tokens: 1,
    tool_calls: [{ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }],
  };
}

const search = vi.mocked(runSearch);
const model = vi.mocked(chat);
beforeEach(() => {
  model.mockReset();
  vi.mocked(runAcquireAuthority).mockReset().mockResolvedValue({
    ok: false, authority_key: "case:1234/01", status: "needs_discovery",
    attempts_used: 0, attempts_remaining: 1, discovery_refresh_available: true, tried: [],
  });
  search.mockReset().mockResolvedValue({ scope: "web", results: [] });
});

describe.each([undefined, "control", "d3"] as const)("research loop for variant %s", (variant) => {
  const d3 = variant === "d3";
  it("accepts quote selection only in D3 without creating evidence or spending a fetch", async () => {
    const opts = fixture(variant);
    const text = "קטע בדיקה מתוך מקור שכבר הגיע לסוכן בריצה זו ונשמר ברשימת הקטעים.";
    const source = await opts.store.append({
      title: "מקור בדיקה", origin: "web", fetch_status: "ok", is_actual_document: true, extracted_text: text,
    });
    const [quote] = opts.store.serveQuotes(source.source_id, [text]);
    model.mockResolvedValueOnce(call("pin_quotes", { quote_ids: [quote.quote_id] }));
    const result = await runResearchAgent({ ...opts, maxStepsThisChunk: 1 });
    expect(opts.store.pinnedQuoteIds()).toEqual(d3 ? [quote.quote_id] : []);
    expect(result.stats.pin_updates ?? 0).toBe(d3 ? 1 : 0);
    expect(result.trace).toEqual([{ step: 1, tool: "pin_quotes", input: {},
      summary: d3 ? "pinned=1" : "tool_outside_plan" }]);
    expect(opts.store.quoteRevision).toBe(1);
    expect(result.policy.steps).toBe(1);
    expect(result.policy.fetch_calls).toBe(0);
    expect(search).not.toHaveBeenCalled();
  });

  it("isolates first-search steering and stale directives, preserving coverage across a pause", async () => {
    const opts = fixture(variant);
    const text = "משך ההודעה תלוי בנסיבות ההתקשרות.";
    const source = await opts.store.append({
      title: "מקור בדיקה", origin: "web", fetch_status: "ok", is_actual_document: true, extracted_text: text,
    });
    model.mockResolvedValueOnce(call("search", { scope: "web", query: "הודעה מוקדמת", limit: 3 }))
      .mockResolvedValueOnce(call("search", { scope: "web", query: "תקופת הודעה", limit: 3 }));
    const first = await runResearchAgent({ ...opts, maxStepsThisChunk: 2 });
    expect(first.paused).toBe(true);
    expect(first.commit.stale_streak).toBe(2);
    expect(first.stats.commit_directives).toEqual(d3 ? [] : ["step2:stale_research"]);
    expect(search.mock.calls[0][1]).toMatchObject({ query: "הודעה מוקדמת", limit: d3 ? 3 : 10 });
    expect(search.mock.calls[0][2]?.israeliCaseDiscovery).toBe(!d3);

    const checkpoint = { intake: opts.intake, state: serializeAgentState({ result: first, store: opts.store }) };
    const saved: typeof checkpoint = JSON.parse(JSON.stringify(checkpoint));
    const prior = deserializeAgentState(saved.intake, saved.state);
    const block = { type: "paragraph", text, claim_ids: ["C1"] };
    model.mockResolvedValueOnce(call("submit_research_memo", {
      issue_summary: "תקופת הודעה", research_complete: true, unresolved_questions: [], answer_blocks: [block],
      claims: [{ claim_id: "C1", proposition: text, importance: "core",
        evidence: [{ source_id: source.source_id, quoted_span: text, reason: "קביעה ישירה" }] }],
    })).mockImplementationOnce(async ({ messages }) => {
      const reply = messages.filter(m => m.role === "tool").at(-1)!;
      const { handle } = JSON.parse(reply.content).confirm_existing_memo;
      return call("confirm_existing_memo", { handle });
    });
    const resumed = await runResearchAgent({
      ...opts, ...prior, intake: saved.intake, priorMessages: prior.messages, pendingCoverage: prior.pending_coverage,
    });
    expect(resumed.error).toBeUndefined();
    expect(resumed.policy.steps).toBe(4);
    expect(resumed.policy.totalSearchCalls).toBe(2);
    expect(resumed.stats.memo_coverage_check_triggered).toBe(1);
    expect(resumed.stats.memo_coverage_confirmed_existing).toBe(1);
    expect(resumed.memo?.answer_blocks).toEqual([block]);
    for (const [request] of model.mock.calls) {
      expect(request.tools?.some(t => t.name === "pin_quotes")).toBe(d3);
    }
  });

  it("leaves an untried acquisition to the D3 agent even when a named authority is still open", async () => {
    const opts = fixture(variant);
    const ledger = new AcquisitionLedger();
    ledger.openTarget("case:1234/01", {
      expected_identity: { docket: "1234/01" },
      candidates: [{ result_id: "R1", url: "https://example.test/judgment.pdf", candidate_kind: "document" }],
    });
    const text = 'בבג"ץ 1234/01 נבחנה השאלה המשפטית לפי מסמך מדומה.';
    model.mockResolvedValueOnce(call("submit_research_memo", {
      issue_summary: "test", research_complete: false, unresolved_questions: ["missing"],
      claims: [{ claim_id: "C1", proposition: text, importance: "core",
        evidence: [{ source_id: "S1", quoted_span: text, reason: "test" }] }],
      answer_blocks: [{ type: "paragraph", text, claim_ids: ["C1"] }],
    }));
    const result = await runResearchAgent({ ...opts, ledger, maxStepsThisChunk: 1 });
    expect(runAcquireAuthority).toHaveBeenCalledTimes(d3 ? 0 : 1);
    expect(result.stats.authority_memo_gate_used).toBe(d3 ? 0 : 1);
  });

  it("rejects a model's attempt to search on the first reserved submission turn", async () => {
    const opts = fixture(variant);
    const policy = new StopPolicy(opts.intake.budgets);
    policy.steps = policy.researchStepLimit - 1;
    model.mockResolvedValueOnce(call("search", { query: "מקור נוסף", scope: "web" }));
    const result = await runResearchAgent({ ...opts, policy });
    expect(model.mock.calls[0][0].toolChoice).toEqual({ name: "submit_research_memo" });
    expect(result.error).toBe("agent_forced_memo_violation");
    expect(search).not.toHaveBeenCalled();
    expect(result.policy.totalSearchCalls).toBe(0);
  });
});

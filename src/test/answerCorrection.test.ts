import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { usesAnswerReview, correctionWindow, buildCorrectionMessage, correctionBlocker, type DeliveryChecks } from "../../supabase/functions/legal-research-v2/agent/answerCorrection.ts";
import { runResearchAgent } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger.ts";
import { pickMemoAcquisitionTarget } from "../../supabase/functions/legal-research-v2/tools/acquisitionOrchestrator.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { newUsageLedger, chat, type ChatResult } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { DEFAULT_BUDGETS, type Intake, type VerificationOutcome } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async orig => ({
  ...await orig<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));
vi.mock("../../supabase/functions/legal-research-v2/tools/search.ts", async orig => ({
  ...await orig<Record<string, unknown>>(), runSearch: vi.fn(async () => ({ scope: "web", results: [] })),
}));
const mock = vi.mocked(chat);
beforeEach(() => {
  mock.mockReset();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network is forbidden"); }));
});
afterEach(() => vi.unstubAllGlobals());

const budgets = { ...DEFAULT_BUDGETS, max_agent_steps: 20 };
const question = "מה קובע הכלל וכיצד חל החריג?";
const intake: Intake = {
  budgets, run_id: "correction", question, normalized_question: question,
  statute_obligations: [], docket_obligations: [], attachment_text: null,
  agent_authored_answer: true, ask_user_enabled: true,
};
const proposition = 'בעניין ע"א 5123/23 נדונה דוגמה סינתטית.';
const memo = {
  issue_summary: question, claims: [{ claim_id: "C1", proposition, importance: "core",
    evidence: [{ source_id: "S1", quoted_span: proposition, reason: "fixture" }] }],
  answer_blocks: [{ type: "paragraph", text: proposition, claim_ids: ["C1"] }],
  unresolved_questions: [], research_complete: true,
};
const call = (id: string, name: string, args: object): ChatResult => ({
  ok: true, http_status: 200, terminal: false, content: "", finish_reason: "tool_calls",
  tool_calls: [{ id, name, arguments: JSON.stringify(args) }], prompt_tokens: 10, completion_tokens: 3,
});
function args(turns = 3) {
  const policy = new StopPolicy(budgets);
  policy.steps = 4;
  return { admin: {} as never, store: new EvidenceStore(), model: "offline", usage: newUsageLedger(), intake,
    priorMessages: [{ role: "user" as const, content: question }], extraUserMessage: "השלם את החסר",
    answerCorrection: true, allowAskUser: false, policy, maxStepsThisChunk: turns, ledger: new AcquisitionLedger() };
}
const baseline: DeliveryChecks = {
  cited: 1, unsafe: false, invariantErrors: 0, coreGaps: 0, coreLost: false, dropped: 0,
  applicationMissing: false, scopeComplete: true, missing: [], unreadable: [], derivative: [], unresolved: 0,
};

describe("one bounded post-verification correction", () => {
  it("keeps the same scope for agent guidance, joint validation and final review", () => {
    expect(usesAnswerReview(intake)).toBe(true);
    expect(usesAnswerReview({ ...intake, task_plan: { kind: "review" } as never })).toBe(true);
    for (const override of [
      { agent_authored_answer: false }, { output_mode: "sources" }, { paper: {} }, { academic_context: {} },
      { agent_direct_provider: {} }, { task_plan: { kind: "paper" } },
    ]) expect(usesAnswerReview({ ...intake, ...override } as Intake)).toBe(false);
  });

  it("cannot reset closed exploration or spend more than three of the remaining turns", () => {
    const p = new StopPolicy(budgets);
    expect(correctionWindow(p, 20)).toBe(3);
    p.steps = p.researchStepLimit;
    expect(correctionWindow(p, 20)).toBe(1);
    p.steps = 20;
    expect(correctionWindow(p, 20)).toBe(0);
  });

  it("shows already used evidence and the rejection reason separately from the missing user need", () => {
    const message = buildCorrectionMessage({ missing: ["החריג"], answer: "תשובה", turns: 1, used: new Set(["C1"]),
      verification: { pack: { claims: [{ claim_id: "C1", proposition, sources: [{ source_id: "S1" }] }],
        unsupported_claims: [{ claim_id: "C2", proposition: "טענה שנדחתה", reasons: ["partial"] }] },
        rejected: [{ claim_id: "C2", source_id: "S2", stage: "support", reason: "partial", detail: "qualification missing" }],
      } as unknown as VerificationOutcome });
    expect(message).toContain("נותר תור הגשה בלבד");
    const feedback = JSON.parse(message.split("\n").at(-1)!);
    expect(feedback.missing).toEqual(["החריג"]);
    expect(feedback.prior[0]).toMatchObject({ id: "C1", used: true, sources: ["S1"] });
    expect(feedback.failed[0].problems[0]).toMatchObject({ source: "S2", detail: "qualification missing" });
  });

  it("uses the same agent and budgets, then reserves turn three even with a workable acquisition target", async () => {
    const input = args();
    const key = "case:5123/23";
    input.ledger.openTarget(key, { expected_identity: { docket: 'ע"א 5123/23' },
      candidates: [{ result_id: "L0", local_document_id: "fixture", candidate_kind: "local_document" }] });
    expect(pickMemoAcquisitionTarget(input.ledger, memo.claims)).toBe(key);
    mock.mockResolvedValueOnce(call("a", "search", { scope: "web", query: "כלל הודעה וסייגים" }))
      .mockResolvedValueOnce(call("b", "search", { scope: "web", query: "חריג תחולה בהעדר הודעה" }))
      .mockResolvedValueOnce(call("c", "submit_research_memo", memo));
    const out = await runResearchAgent(input);
    expect(mock.mock.calls.map(([x]) => x.toolChoice)).toEqual(["auto", "auto", { name: "submit_research_memo" }]);
    expect(out.memo?.claims[0].proposition).toBe(proposition);
    expect(out.stats.authority_memo_gate_used).toBe(0);
    expect(out.stats.memo_coverage_check_triggered).toBe(0);
    expect(out.policy).toBe(input.policy);
    expect(out.policy.steps).toBe(7);
    expect(out.policy.totalSearchCalls).toBe(2);
    expect(out.paused).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses research on the final submission turn, even when exploration is globally open", async () => {
    mock.mockResolvedValueOnce(call("a", "search", { scope: "web", query: "חיפוש אסור" }));
    const out = await runResearchAgent(args(1));
    expect(out.error).toBe("agent_forced_memo_violation");
    expect(out.policy.totalSearchCalls).toBe(0);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it.each(["ordinary_spend_run_cap", "ordinary_spend_day_cap", "ordinary_attempt_limit"])(
    "retains the verified baseline on proven pre-dispatch refusal %s", async error => {
      const a = args(1);
      mock.mockResolvedValueOnce({ ...call("a", "irrelevant", {}), ok: false, error, ordinary_dispatch: "not_sent" });
      const out = await runResearchAgent({ ...a, intake: { ...intake, agent_transport: "openai_direct" } });
      expect(out.error).toBe("correction_budget_denied");
      expect(a.usage.ordinary_direct_failed).toBeFalsy();
      expect(mock).toHaveBeenCalledTimes(1);
    });

  it("does not mask an uncertain direct dispatch or retry it on a different route", async () => {
    const a = args(1);
    mock.mockResolvedValueOnce({ ...call("a", "irrelevant", {}), ok: false, error: "ordinary_spend_run_cap", ordinary_dispatch: "uncertain" });
    await expect(runResearchAgent({ ...a, intake: { ...intake, agent_transport: "openai_direct" } }))
      .rejects.toThrow("ordinary_direct_failed:uncertain:");
    expect(a.usage.ordinary_direct_failed).toBe(true);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("blocks deterministic regressions independently of a favorable second model verdict", () => {
    for (const update of [
      { cited: 0 }, { invariantErrors: 1 }, { unsafe: true }, { applicationMissing: true },
      { scopeComplete: false }, { missing: ["new"] }, { unreadable: ["A"], derivative: ["A"] },
      { coreGaps: 1 }, { coreLost: true }, { unresolved: 1 }, { dropped: 1 },
    ]) expect(correctionBlocker(baseline, { ...baseline, ...update })).toBeTruthy();
    const prior = { ...baseline, unreadable: ["A"], derivative: ["A"] };
    expect(correctionBlocker(prior, { ...prior, derivative: [] })).toBe("authority_regression");
    expect(correctionBlocker(prior, baseline)).toBeNull();
  });
});

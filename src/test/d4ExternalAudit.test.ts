import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertD4Scope, finishD4Evaluation } from "../../supabase/functions/legal-research-v2/verification/externalAudit.ts";
import { auditFinalAnswer } from "../../supabase/functions/legal-research-v2/beta/finalAnswerAudit.ts";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { newAgentStats, type AgentRunResult } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/verification/verify.ts", () => ({ verifyMemo: vi.fn() }));
vi.mock("../../supabase/functions/legal-research-v2/beta/finalAnswerAudit.ts", () => ({ auditFinalAnswer: vi.fn() }));
vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(),
  chat: vi.fn().mockRejectedValue(new Error("No providers in offline tests")),
}));

const text = "This sentence is deliberately unsupported. [17]";
function fixture() {
  const intake: Intake = {
    run_id: crypto.randomUUID(), question: "fixture", normalized_question: "fixture",
    attachment_text: null, docket_obligations: [], statute_obligations: [], budgets: DEFAULT_BUDGETS,
    output_mode: "answer", agent_authored_answer: true, research_variant: "d4", ...ORDINARY_RESEARCH_SETTINGS,
  };
  const agent = { stats: newAgentStats(), policy: new StopPolicy(DEFAULT_BUDGETS),
    memo: { claims: [{ claim_id: "c", importance: "core", proposition: text, evidence: [] }],
      answer_blocks: [{ type: "paragraph", text, claim_ids: ["c"] }], research_complete: false,
      unresolved_questions: [], issue_summary: "" } } as unknown as AgentRunResult;
  return { agent, intake, store: new EvidenceStore(), expected: { dockets: [], statutes: [] },
    usage: { ...newUsageLedger(), model_calls: 6 }, started: 1000, submittedAt: 3000, chunkIndex: 2,
    model: "mock", recovered: false };
}

beforeEach(() => {
  vi.mocked(auditFinalAnswer).mockReset().mockImplementation(async ({ usage }) => {
    usage.model_calls++;
    return { status: "ok", preserves: true, items: [], missing: ["fixture"] };
  });
  vi.mocked(verifyMemo).mockReset().mockImplementation(async ({ memo, usage }) => {
    usage.model_calls++;
    memo.answer_blocks![0].text = "changed by validator";
    return {
      pack: { claims: [], unsupported_claims: [{ claim_id: "c", importance: "core", proposition: text, reasons: ["missing"] }] },
      rejected: [], counters: { total_evidence_pairs: 0, identity_verified_pairs: 0, span_verified_pairs: 0,
        support_verdicts: { supports: 0, supports_partially: 0, does_not_support: 0 } },
    };
  });
});
describe("D4 external validation", () => {
  it("cannot process a user job, a file, a model override, another variant or synchronous request", () => {
    const { intake } = fixture();
    expect(() => assertD4Scope(intake, true, false, false)).not.toThrow();
    for (const patch of [{ agent_model: "other" }, { attachment_text: "secret" },
      { research_variant: "control" as const }, { agent_reasoning_effort: "high" as const }]) {
      expect(() => assertD4Scope({ ...intake, ...patch }, true, false, false)).toThrow();
    }
    expect(() => assertD4Scope(intake, true, true, false)).toThrow();
    expect(() => assertD4Scope(intake, true, false, true)).toThrow();
    expect(() => assertD4Scope(intake, false, false, false)).toThrow();
  });

  it("keeps the submission and separately records rejection and author vs audit usage", async () => {
    const f = fixture();
    const result = await finishD4Evaluation(f);
    expect(result.answer_markdown).toBe(text);
    expect(f.agent.memo?.answer_blocks?.[0].text).toBe(text);
    expect(result.unverified_experiment).toBe(true);
    expect(result.external_audit.evidence?.blocks[0].decision).toBe("flagged");
    expect(result.external_audit.coverage?.missing).toEqual(["fixture"]);
    expect(auditFinalAnswer).toHaveBeenCalledWith(expect.objectContaining({ text }));
    expect(result.telemetry.research_experiment).toMatchObject({
      author_ms: 2000, author: { model_calls: 6 }, audit: { model_calls: 2 }, audit_only: true,
    });
  });

  it("keeps the submitted answer when both auditors fail, without claiming success", async () => {
    vi.mocked(verifyMemo).mockRejectedValueOnce(new Error("test"));
    vi.mocked(auditFinalAnswer).mockRejectedValueOnce(new Error("test"));
    const result = await finishD4Evaluation({ ...fixture(), recovered: true });
    expect(result.answer_markdown).toBe(text);
    expect(result.external_audit).toMatchObject({ status: "incomplete", coverage: null, evidence: null });
    expect(result.telemetry.research_experiment.recovered).toBe(true);
    expect(result.telemetry.research_experiment.author_ms).toBe(2000);
  });

  it("does not manufacture a result when the author did not submit", async () => {
    const f = fixture();
    f.agent.memo = null;
    await expect(finishD4Evaluation(f)).rejects.toThrow("d4_missing_submission");
    expect(verifyMemo).not.toHaveBeenCalled();
  });
});

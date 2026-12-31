import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertD4Scope, finishD4Chat, finishD4Evaluation } from "../../supabase/functions/legal-research-v2/verification/externalAudit.ts";
import { auditFinalAnswer } from "../../supabase/functions/legal-research-v2/beta/finalAnswerAudit.ts";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { newAgentStats, type AgentRunResult } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/verification/verify.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/verification/verify.ts")>(), verifyMemo: vi.fn(),
}));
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

  it("retains A's exact submitted text and fact offsets without converting a premise to authority", async () => {
    const f = fixture();
    f.intake.research_variant = "design_a";
    f.intake.question = "user premise";
    f.agent.memo!.answer_blocks![0].question_excerpts = ["premise"];
    const result = await finishD4Evaluation(f);
    expect(result.answer_markdown).toBe(text);
    expect(result.external_audit).toMatchObject({
      block_premises: [[{ start: 5, length: 7 }]], claims: [{ id: "c", sources: [] }],
    });
    expect(result.external_audit.evidence?.blocks[0].decision).toBe("flagged");
    expect(result.telemetry.research_experiment).toMatchObject({
      variant: "design_a", design_a: { blocks_with_question_excerpts: 1 }, parallel_audit: true,
    });
    expect(result.telemetry.research_experiment).not.toHaveProperty("d7");
    expect(JSON.stringify(result.telemetry)).not.toContain("premise");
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

  it.each(["d4", "d4_fast", "d5", "d6", "d7"] as const)("only overlaps independent checks on efficient arms (%s)", async variant => {
    const f = fixture();
    f.intake.research_variant = variant;
    let rejectEvidence!: (reason: Error) => void;
    vi.mocked(verifyMemo).mockImplementationOnce(() => new Promise((_, reject) => { rejectEvidence = reject; }));
    const pending = finishD4Evaluation(f);
    expect(auditFinalAnswer).toHaveBeenCalledTimes(variant !== "d4" ? 1 : 0);
    rejectEvidence(new Error("unavailable"));
    const result = await pending;
    expect(auditFinalAnswer).toHaveBeenCalledTimes(1);
    expect(result.external_audit.status).toBe("incomplete");
    expect(result.external_audit.coverage?.status).toBe("ok");
    expect(result.answer_markdown).toBe(text);
    expect(result.telemetry.research_experiment.parallel_audit).toBe(variant !== "d4");
    expect(vi.mocked(verifyMemo).mock.calls[0][0].d5Question).toBe((variant === "d5" || variant === "d6" || variant === "d7") ? f.intake.question : undefined);
    expect("overlapping_search_pairs" in result.telemetry.research_experiment).toBe(variant === "d5" || variant === "d6" || variant === "d7");
    expect("d6" in result.telemetry.research_experiment).toBe(variant === "d6" || variant === "d7");
    expect("d7" in result.telemetry.research_experiment).toBe(variant === "d7");
  });

  it.each(["d6", "d7"] as const)("observes failed %s coverage on the frozen copy, with aggregate choices only", async variant => {
    const f = fixture();
    f.intake.research_variant = variant;
    f.agent.stats.d7_bundled_pins = 3;
    f.agent.stats.d7_repeat_quotes = 8;
    f.agent.stats.d7_section_misses = 2;
    f.agent.policy.steps = f.agent.policy.researchStepLimit;
    f.agent.trace = ["pin_quotes", "pin_quotes", "fetch", "fetch"].map((tool, i) => ({
      tool, step: i === 0 ? 1 : 2, summary: "private", input: { query: "private" },
    }));
    f.agent.stats.d6_local_reads = 1;
    vi.mocked(verifyMemo).mockResolvedValueOnce({
      pack: { claims: [{ claim_id: "c", proposition: "Test", importance: "core", support_status: "supported",
        sources: [{ source_id: "S1", display_title: "fixture", support: "supports", verified_span: "Test" }] }],
        unsupported_claims: [] },
      counters: { total_evidence_pairs: 1, identity_verified_pairs: 1, span_verified_pairs: 1,
        support_verdicts: { supports: 1, supports_partially: 0, does_not_support: 0 } },
      rejected: [],
    });
    vi.mocked(chat).mockResolvedValueOnce({ ok: true, http_status: 200, terminal: false, content: "",
      finish_reason: "tool_calls", prompt_tokens: 0, completion_tokens: 0, tool_calls: [{
        id: "one", name: "report_block_coverage",
        arguments: JSON.stringify({ results: [{ block_index: 0, coverage: "covered" }] }),
      }] });
    const out = await finishD4Evaluation(f);
    expect(out.answer_markdown).toBe(text);
    expect(out.external_audit.status).toBe("incomplete");
    expect(out.telemetry.research_experiment.d6).toMatchObject({
      submission_at_limit: true, pin_only_turns: 1, pin_with_other_turns: 1, multi_read_turns: 1,
      evidence_check: "partial", request_check: "ok", same_turn_reads: 1, coverage_passes: [{ pass: "initial", rejected: 1, reasons: { missing_finding: 1 } }],
    });
    expect(JSON.stringify(out.telemetry.research_experiment)).not.toContain("private");
    if (variant === "d7") expect(out.telemetry.research_experiment.d7).toMatchObject({
      bundled_pin_updates: 3, rejected_pin_updates: 0, reads_only_known_quotes: 8, section_misses: 2,
    });
    else expect(out.telemetry.research_experiment.d7).toBeUndefined();
    expect(out.telemetry.repair_cycles).toBe(0);
  });

  it("distinguishes an unavailable provider from a negative finding", async () => {
    const f = fixture();
    f.intake.research_variant = "d4_fast";
    const verify = vi.mocked(verifyMemo).getMockImplementation()!;
    vi.mocked(verifyMemo).mockImplementationOnce(async input => {
      const out = await verify(input);
      out.rejected.push({ claim_id: "c", source_id: "S1", reason: "verifier_unavailable", detail: "private" });
      return out;
    });
    const result = await finishD4Evaluation(f);
    expect(result.external_audit.evidence?.status).toBe("partial");
    expect(result.external_audit.status).toBe("incomplete");
    expect(result.answer_markdown).toBe(text);
  });

  it("renders an enrolled chat without private review data or an edited paragraph", async () => {
    const f = fixture();
    const quote = "נמצא שהבקשה הוגשה לאחר פרסום ההודעה ובסמוך למסירת המכתב.";
    const source = await f.store.append({
      url: "https://example.org/fixture", title: "פסק דין לדוגמה", fetch_status: "ok", origin: "web",
      extracted_text: quote.repeat(20), is_actual_document: true,
    });
    const prose = "הנסיבות אינן ברורות לחלוטין. יש לבדוק את המועד.";
    const memo = f.agent.memo!;
    memo.answer_blocks![0].text = prose;
    memo.claims[0].evidence = [{ source_id: source.source_id, quoted_span: quote, reason: "private_only" }];
    delete f.intake.research_variant;
    f.intake.d4_chat = "v1";
    f.intake.attachment_owner_id = "admin";
    f.intake.model_route = { action: "research", model: "sol", model_id: "fixture", reason: "",
      source: "router", router_model: "test", router_ms: 22, router_prompt_tokens: 2, router_completion_tokens: 1, router_error: null };
    f.intake.task_plan = { version: 1, kind: "answer", as_of: null, document_scope: "none", external_search: true,
      requirements: ["required part"], jurisdictions: [], public_terms: [], chapters: [], target_words: 3, word_limit: "max" };
    await expect(finishD4Evaluation(f)).rejects.toThrow("invalid_d4_scope");
    const result = await finishD4Chat(f);
    expect(result.answer_markdown.startsWith(prose)).toBe(true);
    expect(result.footnotes).toHaveLength(1);
    expect(result.completeness_status).toBe("partial");
    expect(result.gaps.join(" ")).toContain("מילים");
    expect(result.telemetry.d4_chat).toMatchObject({ parallel_audit: true, audit_only: true, planner_ms: 22 });
    expect(JSON.stringify(result)).not.toMatch(/private_only|changed by validator|external_audit|unverified_experiment|unsupported/);
    expect(verifyMemo).toHaveBeenCalledTimes(1);
    expect(auditFinalAnswer).toHaveBeenCalledWith(expect.objectContaining({ text: prose, requirements: ["required part"] }));
  });

  it("does not manufacture a result when the author did not submit", async () => {
    const f = fixture();
    f.agent.memo = null;
    await expect(finishD4Evaluation(f)).rejects.toThrow("d4_missing_submission");
    expect(verifyMemo).not.toHaveBeenCalled();
  });
});

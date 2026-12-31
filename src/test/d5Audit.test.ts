import { beforeEach, describe, expect, it, vi } from "vitest";
import { finishD4Evaluation } from "../../supabase/functions/legal-research-v2/verification/externalAudit.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger, type ChatResult } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { newAgentStats, type AgentRunResult } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { DEFAULT_BUDGETS, type Intake, type ResearchMemo } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/beta/finalAnswerAudit.ts", () => ({
  auditFinalAnswer: async () => ({ status: "ok", preserves: true, items: [], missing: [] }),
}));
vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));

// Synthetic rule, fact and qualified analysis. The source does not and
// should not mention the specific supplier or the order in the question.
const rule = "מי שביקש שינוי לאחר המועד יצרף נימוק בכתב לבקשתו.";
const premise = "הספק ביקש שינוי שבוע אחרי המועד";
const question = premise + ". מהם התנאים האפשריים?";
const application = "אם המועד אכן חל על ההזמנה, ייתכן שהספק יידרש לנמק את בקשתו בכתב עקב האיחור.";
const direct = { pair_id: "C1|S1|1", support: "supports", reason: "הכלל מופיע במקור" };
const mixed = { pair_id: direct.pair_id, support: "application", reason: "מועד הפנייה נתון בשאלה בלבד",
  rule_excerpt: rule, question_excerpt: premise };
const covered = { block_index: 0, coverage: "covered", finding: "application",
  question_excerpts: [premise], reason: "היישום מותנה בכך שהמועד חל" };

function result(name: string, output: unknown): ChatResult {
  return {
    ok: true, http_status: 200, terminal: false, content: "", finish_reason: "tool_calls",
    tool_calls: [{ id: "id", name, arguments: typeof output === "string" ? output : JSON.stringify(output) }],
    prompt_tokens: 10, completion_tokens: 10,
  };
}
async function sample(variant: "d5" | "d4_fast" = "d5") {
  const store = new EvidenceStore();
  await store.append({ origin: "web", title: "חוק לדוגמה", url: "https://example.org/test",
    fetch_status: "ok", is_actual_document: true, extracted_text: "חוק לדוגמה\n1. " + rule +
      "\n2. כל מסמך יימסר לוועדה בכתב במועד שנקבע בהוראות אלה.\n" + "הערה לצורך הבדיקה. ".repeat(30) });
  const intake: Intake = {
    run_id: crypto.randomUUID(), question, normalized_question: question,
    attachment_text: null, docket_obligations: [], statute_obligations: [], budgets: DEFAULT_BUDGETS,
    output_mode: "answer", agent_authored_answer: true, research_variant: variant, ...ORDINARY_RESEARCH_SETTINGS,
  };
  const memo: ResearchMemo = { issue_summary: "", research_complete: true, unresolved_questions: [],
    claims: [{ claim_id: "C1", importance: "core", proposition: rule,
      evidence: [{ source_id: "S1", quoted_span: rule, reason: "quoted" }] }],
    answer_blocks: [{ type: "paragraph", text: application, purpose: "analysis", claim_ids: ["C1"] }],
  };
  const agent = { stats: newAgentStats(), policy: new StopPolicy(DEFAULT_BUDGETS), memo } as AgentRunResult;
  const run = () => finishD4Evaluation({
    agent, intake, store, expected: { dockets: [], statutes: [] }, usage: newUsageLedger(),
    started: 1000, submittedAt: 1500, chunkIndex: 1, model: "offline", recovered: false,
  });
  return { memo, run };
}
beforeEach(() => { vi.mocked(chat).mockReset().mockRejectedValue(new Error("unexpected provider call")); });

describe("D5 private rule and hypothetical review", () => {
  it("traces analysis to both a verified rule and exact facts while preserving the submission", async () => {
    const { memo, run } = await sample();
    vi.mocked(chat).mockResolvedValueOnce(result("report_support", { verdicts: [direct] }))
      .mockResolvedValueOnce(result("report_block_coverage", { results: [covered] }));
    const out = await run();
    expect(out.answer_markdown).toBe(application);
    expect(memo.answer_blocks![0].text).toBe(application);
    expect(out.external_audit.evidence).toMatchObject({
      status: "ok", verified_ids: ["C1"], blocks: [{ decision: "accepted" }],
      coverage: [{ finding: "analysis", question_excerpts: [premise] }],
      d5_review: { application_candidates: [] },
    });
    expect(chat).toHaveBeenCalledTimes(2);
    for (const [input] of vi.mocked(chat).mock.calls) {
      expect(input.messages[0].content).not.toContain(question);
      expect(input.messages[1].content).toContain(question);
    }
    const coverage = vi.mocked(chat).mock.calls[1][0];
    expect(coverage.messages[0].content).toContain("ללא הסתמכות על נתוני השאלה");
    expect(coverage.messages[0].content).toContain("finding=application");
    expect(JSON.stringify(coverage.tools)).not.toContain("document_claim_id");
  });

  it("separates mixed propositions without promoting the whole claim, including via joint support", async () => {
    const { memo, run } = await sample();
    memo.claims[0].proposition += " " + application;
    const second = "כל מסמך יימסר לוועדה בכתב במועד שנקבע בהוראות אלה.";
    memo.claims[0].evidence.push({ source_id: "S1", quoted_span: second, reason: "" });
    vi.mocked(chat).mockResolvedValueOnce(result("report_support", { verdicts: [
      mixed, { pair_id: "C1|S1|2", support: "supports_partially", reason: "חלקי" },
    ] }));
    const out = await run();
    expect(out.external_audit.evidence).toMatchObject({
      status: "ok", verified_ids: [], unsupported: [{ claim_id: "C1" }],
      blocks: [{ decision: "flagged" }], support: { joint_groups_checked: 0 },
      d5_review: { application_candidates: [{ claim_id: "C1", source_id: "S1", rule_excerpt: rule, question_excerpt: premise }] },
    });
    expect(out.answer_markdown).toBe(application);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each([
    { verdicts: [{ ...mixed, rule_excerpt: "הערה לצורך הבדיקה" }] },
    { verdicts: [{ ...mixed, question_excerpt: "הספק כבר קיבל אישור" }] },
    { verdicts: [{ ...mixed, support: "supports" }] },
    { verdicts: [mixed, direct] },
    { verdicts: [{ ...direct, forged_verdict: "yes" }] },
    JSON.stringify({ verdicts: [direct] }).replace('"supports"', '"application","support":"supports"'),
  ])("rejects fabricated, missing or contradictory anchors (%#)", async bad => {
    const { run } = await sample();
    vi.mocked(chat).mockResolvedValueOnce(result("report_support", bad));
    expect((await run()).external_audit.evidence).toMatchObject({
      status: "partial", verified_ids: [], d5_review: { application_candidates: [] },
    });
  });

  it.each([
    { ...covered, question_excerpts: [] },
    { ...covered, question_excerpts: ["אין כאן עיכוב"] },
    { ...covered, question_excerpts: [premise, premise] },
    { ...covered, finding: "direct" },
    { ...covered, application_sources: ["S1", "S2"] },
    { ...covered, unrecognized: true },
  ])("cannot approve analysis with invalid premises or forged fields (%#)", async bad => {
    const { run } = await sample();
    vi.mocked(chat).mockResolvedValueOnce(result("report_support", { verdicts: [direct] }))
      .mockResolvedValueOnce(result("report_block_coverage", { results: [bad] }));
    expect((await run()).external_audit.evidence).toMatchObject({
      status: "partial", verified_ids: ["C1"], blocks: [{ decision: "flagged" }],
    });
  });

  it("does not bypass span or temporal checks", async () => {
    const { memo, run } = await sample();
    memo.claims[0].evidence[0].quoted_span = premise;
    expect((await run()).external_audit.evidence?.rejected[0].reason).toBe("span_not_found");
    expect(chat).not.toHaveBeenCalled();
    memo.claims[0].evidence[0].quoted_span = rule;
    memo.claims[0].current_state_claim = true;
    vi.mocked(chat).mockResolvedValueOnce(result("report_support", { verdicts: [mixed] }));
    expect((await run()).external_audit.evidence).toMatchObject({
      verified_ids: [], d5_review: { application_candidates: [] },
    });
  });

  it("keeps the D4 tool contracts, inputs and reports unchanged", async () => {
    const { run } = await sample("d4_fast");
    vi.mocked(chat).mockResolvedValueOnce(result("report_support", { verdicts: [direct] }))
      .mockResolvedValueOnce(result("report_block_coverage", { results: [{ block_index: 0, coverage: "overclaims" }] }));
    expect((await run()).external_audit.evidence).not.toHaveProperty("d5_review");
    expect(chat).toHaveBeenCalledTimes(2);
    for (const [input] of vi.mocked(chat).mock.calls) {
      expect(JSON.stringify(input.tools)).not.toContain("question_excerpt");
      expect(input.messages[1].content).not.toContain(question);
    }
  });
});

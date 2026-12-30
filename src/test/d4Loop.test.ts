import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deserializeAgentState, runResearchAgent, serializeAgentState,
} from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { autonomousResearch } from "../../supabase/functions/legal-research-v2/agent/autonomy.ts";
import { AGENT_AUTHORED_ANSWER_ADDENDUM, researchSystemPrompt } from "../../supabase/functions/legal-research-v2/agent/prompt.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, type ChatResult, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));

function fixture() {
  const question = "שאלת בדיקה";
  const intake: Intake = {
    ...ORDINARY_RESEARCH_SETTINGS, run_id: crypto.randomUUID(), question, normalized_question: question,
    attachment_text: null, docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
    agent_authored_answer: true, ask_user_enabled: true, output_mode: "answer", research_variant: "d4",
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

const model = vi.mocked(chat);
beforeEach(() => { model.mockReset(); });

describe("independent author (internal D4)", () => {
  it("applies only to eligible text-only research", () => {
    const { intake } = fixture();
    expect(autonomousResearch(intake)).toBe(true);
    for (const other of [
      { ...intake, attachment_text: "private" }, { ...intake, agent_authored_answer: false },
      { ...intake, output_mode: "sources" as const }, { ...intake, research_variant: "control" as const },
      { ...intake, agent_transport: "openai_direct" as const },
    ]) {
      expect(autonomousResearch(other)).toBe(false);
      expect(researchSystemPrompt(other)).not.toContain("הביקורת לא תערוך");
    }
  });

  it("accepts a single submitted answer verbatim, preserving links across checkpoints without a reflection", async () => {
    const opts = fixture();
    const text = "  הטקסט שנכתב [17] בפסקה.\nמראה מקום [^2]  ";
    const source = await opts.store.append({ origin: "web", fetch_status: "ok",
      extracted_text: "קטע בדיקה מתוך מקור שכבר הגיע לסוכן בריצה זו ונשמר ברשימת הקטעים.", title: "בדיקה", is_actual_document: true });
    const [quote] = opts.store.serveQuotes(source.source_id, ["קטע בדיקה מתוך מקור שכבר הגיע לסוכן בריצה זו ונשמר ברשימת הקטעים."]);
    const blocks = [
      { type: "paragraph", text, claim_ids: ["C1"] },
      { type: "paragraph", text: "טענה שלא ניתן לבסס [9]", claim_ids: ["not-found"] },
    ];
    model.mockResolvedValueOnce(call("submit_research_memo", {
      issue_summary: "מקרה מדומה", answer_blocks: blocks, research_complete: false, unresolved_questions: ["פער"],
      claims: [{ claim_id: "C1", proposition: text, importance: "core",
        evidence: [{ source_id: source.source_id, quote_id: quote.quote_id, reason: "תוכן לבדיקה" }] }],
    }));
    const result = await runResearchAgent(opts);
    expect(model).toHaveBeenCalledTimes(1);
    const request = model.mock.calls[0][0];
    expect(request.tools?.map(t => t.name)).toContain("pin_quotes");
    expect(request.tools?.map(t => t.name)).not.toContain("confirm_existing_memo");
    expect(request.messages[0].content).toContain("אסמכתאות מפורשות בגוף התשובה");
    expect(request.messages[0].content).not.toContain(AGENT_AUTHORED_ANSWER_ADDENDUM);
    expect(result.stats.memo_coverage_check_triggered).toBe(0);
    expect(result.stats.memo_evidence_resolved_from_quote_id).toBe(1);
    expect(result.memo?.answer_blocks).toEqual(blocks);
    const checkpoint = serializeAgentState({ result, store: opts.store });
    expect(deserializeAgentState(opts.intake, JSON.parse(JSON.stringify(checkpoint))).memo?.answer_blocks).toEqual(blocks);
  });

  it("keeps the hard research budget even when the author requests another tool", async () => {
    const opts = fixture();
    const policy = new StopPolicy(opts.intake.budgets);
    policy.steps = policy.researchStepLimit - 1;
    model.mockResolvedValueOnce(call("search", { query: "בדיקה", scope: "web" }));
    const result = await runResearchAgent({ ...opts, policy });
    expect(model.mock.calls[0][0].toolChoice).toEqual({ name: "submit_research_memo" });
    expect(result.error).toBe("agent_forced_memo_violation");
    expect(result.policy.totalSearchCalls).toBe(0);
  });

  it("does not return a silently clipped answer if an author exceeds the hard text limit", async () => {
    const opts = fixture();
    const policy = new StopPolicy(opts.intake.budgets);
    policy.steps = opts.intake.budgets.max_agent_steps - 1;
    model.mockResolvedValueOnce(call("submit_research_memo", {
      issue_summary: "מקרה בדיקה", research_complete: true, claims: [], unresolved_questions: [],
      answer_blocks: [{ type: "paragraph", text: "א".repeat(6001), claim_ids: [] }],
    }));
    const result = await runResearchAgent({ ...opts, policy });
    expect(result.memo).toBeNull();
  });
});

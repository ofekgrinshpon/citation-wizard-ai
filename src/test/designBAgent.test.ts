// @vitest-environment node
// Script only the author's choices. The dispatcher, eligibility gates, query
// budget, result allocator, reads, checkpoint and memo submission are real.
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertD4ChatScope, enrollAdminResearch } from "../../supabase/functions/legal-research-v2/beta/d4Pilot";
import { autonomousResearch, isResearchVariant } from "../../supabase/functions/legal-research-v2/agent/autonomy";
import { hasUnseenCitation } from "../../supabase/functions/legal-research-v2/agent/designB";
import { researchSystemPrompt } from "../../supabase/functions/legal-research-v2/agent/prompt";
import {
  deserializeAgentState, runResearchAgent, toolCallKey, type AgentStateJson,
} from "../../supabase/functions/legal-research-v2/agent/researchAgent";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { chat, newUsageLedger, type ChatToolCall } from "../../supabase/functions/legal-research-v2/shared/model";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy";
import { sha256Hex, type SupabaseClient } from "../../supabase/functions/legal-research-v2/shared/primitives";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds";
import { DEFAULT_BUDGETS, type Intake, type ResearchMemo } from "../../supabase/functions/legal-research-v2/types";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));

const question = "אתר את פסק הדין ובדוק את הטענה.";
const query = "ע״א 3141/22";
const intake: Intake = {
  ...ORDINARY_RESEARCH_SETTINGS, run_id: "isolated-design-b", question, normalized_question: question,
  output_mode: "answer", agent_authored_answer: true, attachment_text: null, research_variant: "design_b",
  docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
};
const body = [
  "בבית המשפט העליון", 'ע"א 3141/22', "לפני כבוד השופט א' כהן", "המערער: ראובן", "נגד",
  "המשיבה: חברה בע״מ", "פסק דין", "השופט א' כהן:", "טענות הצדדים",
  "1. טענת המערער היא שהמשיבה נמנעה מלמסור מסמך הנדרש לבירור מלא של המחלוקת.",
  "דיון והכרעה",
  ...Array.from({length: 50}, (_, i) => (i+2) + ". הנימוק הנוגע לבירור מסמכים ועובדות שהוצגו בדיון בעניין זה והוא תלוי בנסיבות המקרה."),
  "סוף דבר", "אשר על כן, הערעור נדחה. ניתן היום בפומבי בפני הצדדים שפורטו לעיל במסמך זה.",
].join("\n");
const call = (id: string, name: string, args: object): ChatToolCall => ({ id, name, arguments: JSON.stringify(args) });
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(chat).mockReset(); resetResultIds(); });

async function resources() {
  const row = {
    id: "11111111-8888-4111-8111-111111111111", title: 'ע"א 3141/22', content: body,
    source_type: "caselaw", case_number: "3141/22", ingestion_status: "complete",
    source_url: "https://supremedecisions.court.gov.il/Home/Download?path=HebrewVerdicts/22/410/031/a01&fileName=22031410.a01&type=4",
    metadata: { design_b: true, body_sha256: await sha256Hex(body), fetched_at: new Date().toISOString(),
      reuse_family: "supreme_judgments", identity_basis: "docket_present_in_body", temporal_validity: "unknown" },
  };
  const load = vi.fn(async () => ({ data: row, error: null }));
  const probe = vi.fn(async () => ({ data: [row], error: null }));
  const rpc = vi.fn(async () => ({ data: [], error: null }));
  const filter = () => ({ limit: () => ({ abortSignal: probe }) });
  const admin = { rpc, from: () => ({ select: () => ({
    eq: () => ({ maybeSingle: load }), in: filter, ilike: filter,
  }) }) } as unknown as SupabaseClient;
  return { admin, load, probe, rpc };
}

const adminJob = { id: "job", user_id: "admin", credit_request_id: null };
function planned(): Intake {
  return { ...intake, research_variant: undefined, attachment_owner_id: "admin",
    model_route: { action: "research", model: "sol", model_id: ORDINARY_RESEARCH_SETTINGS.agent_model,
      reason: "", source: "router", router_model: "fixture", router_ms: 1, router_prompt_tokens: 1,
      router_completion_tokens: 1, router_error: null },
    task_plan: { version: 1, kind: "answer", requirements: [question], jurisdictions: [], as_of: null,
      chapters: [], document_scope: "none", external_search: true, public_terms: [] } };
}

describe("admin Design B enrollment and saved job", () => {
  it("pins the tested author and rejects cross-owner, conflicting and paid checkpoints", () => {
    const first = planned();
    const saved = JSON.parse(JSON.stringify(enrollAdminResearch(first, adminJob, undefined, undefined)));
    expect(saved.d4_chat).toBe("design_b");
    expect(saved.research_variant).toBeUndefined();
    expect(researchSystemPrompt(saved)).toBe(researchSystemPrompt(intake));
    expect(enrollAdminResearch(first, adminJob, "v2", undefined)).toBe(first);
    expect(() => assertD4ChatScope({ ...saved, agent_transport: "openai_direct" }, true, adminJob, false)).toThrow();
    expect(() => assertD4ChatScope(saved, true, adminJob, false)).not.toThrow();
    for (const job of [null, { ...adminJob, user_id: "other" }, { ...adminJob, credit_request_id: "paid" }]) {
      expect(() => assertD4ChatScope(saved, true, job, false)).toThrow();
    }
    expect(() => assertD4ChatScope(saved, true, adminJob, true)).toThrow();
    expect(() => assertD4ChatScope({ ...saved, research_variant: "design_b" }, true, adminJob, false)).toThrow();
    expect(() => enrollAdminResearch(intake, adminJob, undefined, undefined)).toThrow();
    expect(() => enrollAdminResearch(saved, adminJob, undefined, undefined)).toThrow();
  });
  it("preserves regular routing for private, specialized or restricted questions", () => {
    const base = planned();
    const cases: Partial<Intake>[] = [
      { task_plan: undefined }, { task_plan: { ...base.task_plan!, external_search: false } },
      { task_plan: { ...base.task_plan!, as_of: "2020" } }, { question: "רק במאגר המקומי בלבד" },
      { attachment_text: "private" }, { conversation_context: "previous turn" }, { output_mode: "sources" },
      { agent_transport: "openai_direct", attachment_text: "private" }, { agent_authored_answer: false },
    ];
    for (const patch of cases) {
      const candidate = { ...base, ...patch };
      expect(enrollAdminResearch(candidate, adminJob, "design_b", undefined)).toBe(candidate);
    }
  });
});

describe("Design B through the autonomous D6 loop", () => {
  it("keeps the private variant opt-in and the research protocol optional", () => {
    expect(isResearchVariant("design_b")).toBe(true);
    expect(autonomousResearch(intake)).toBe(true);
    expect(autonomousResearch({ ...intake, attachment_text: "private" })).toBe(false);
    expect(researchSystemPrompt({ ...intake, research_variant: "d6" })).not.toContain("passages");
    expect(researchSystemPrompt(intake)).toContain("same_turn_result");
    expect(toolCallKey("fetch", { source_id: "S1", passages: [{ position: "start" }] }))
      .not.toEqual(toolCallKey("fetch", { source_id: "S1", passages: [{ position: "end" }] }));
  });

  it("honors an explicit web search even after an exact match for the same query", async () => {
    const { admin, probe } = await resources();
    vi.stubGlobal("Deno", { env: { get: (k: string) => k === "PERPLEXITY_API_KEY" ? "fixture" : undefined } });
    const url = "https://www.court.gov.il/fixture";
    const network = vi.fn(async () => Response.json({ results: [{ title: query, url }] }));
    vi.stubGlobal("fetch", network);
    let step = 0;
    vi.mocked(chat).mockImplementation(async ({ messages, toolChoice }) => {
      expect(toolChoice).toBe("auto");
      const reply = (id: string) => JSON.parse(messages.find(m => m.tool_call_id === id)!.content);
      if (step === 1) {
        expect(reply("local")).toMatchObject({ scope: "corpus", local_check: "exact" });
        expect(reply("live")).toMatchObject({ scope: "web", results: [{ url }] });
      }
      const next = step++ === 0 ? [call("local", "search", { query, scope: "auto" }),
        call("live", "search", { query, scope: "web" })] : [call("done", "submit_research_memo", {
        issue_summary: "איתור", research_complete: false, unresolved_questions: ["נדרשת קריאה"],
        claims: [], answer_blocks: [{ type: "paragraph", text: "נדרשת קריאה לפני הכרעה.", claim_ids: [] }],
      })];
      return { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
        prompt_tokens: 0, completion_tokens: 0, tool_calls: next };
    });
    const result = await runResearchAgent({ intake, admin, model: intake.agent_model!, usage: newUsageLedger(),
      store: new EvidenceStore() });
    expect(result.error).toBeUndefined();
    expect(result.policy.search_calls).toMatchObject({ web: 1, corpus: 1 });
    expect(network).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
    expect(step).toBe(2);
  });

  it.each([[false, false], [true, false], [true, true]] as const)(
    "keeps the author text and discovery across restart=%s, admin chat=%s", async (restart, adminChat) => {
    const selected = adminChat ? enrollAdminResearch(planned(), adminJob, undefined, undefined) : intake;
    const { admin, load, probe, rpc } = await resources();
    const network = vi.fn(() => { throw new Error("network forbidden"); });
    vi.stubGlobal("fetch", network);
    const text = "לפי עותק הניסוי הערעור נדחה. מגבלות ההשוואה טעונות בדיקה נפרדת.";
    const choices = [
      [call("s", "search", { query }), call("dup", "search", { query, scope: "auto" })],
      [call("f", "fetch", { result_id: "R1", passages: [
        { query: "טענת המערער" }, { query: "הערעור נדחה" }, { query: "צירוף שאיננו במסמך" },
      ] }), call("again", "fetch", { same_turn_result: "R1", passages: [{ position: "end" }] })],
    ];
    let step = 0;
    const submit = (id: string, ev: object) => call(id, "submit_research_memo", {
      issue_summary: "בדיקה", research_complete: true, unresolved_questions: [],
      claims: [{ claim_id: "C1", proposition: "הערעור נדחה", evidence: [{ source_id: "S1", ...ev }] }],
      answer_blocks: [{ type: "paragraph", text, claim_ids: ["C1"] }],
    });
    let quoteId = "";
    vi.mocked(chat).mockImplementation(async ({ messages, tools, toolChoice }) => {
      expect(toolChoice).toBe("auto");
      expect(tools?.find(t => t.name === "fetch")?.parameters.properties).toHaveProperty("passages");
      const reply = (id: string) => JSON.parse(messages.find(m => m.tool_call_id === id)!.content);
      if (step === 1) {
        for (const id of ["s", "dup"]) {
          expect(reply(id)).toMatchObject({ local_check: "exact", scope: "corpus", results: [{ result_id: "R1" }] });
          expect(reply(id).results[0]).not.toHaveProperty("local_document_id");
        }
      }
      if (step === 2) {
        const first = reply("f");
        expect(first.passage_reads.map((r: { status: string }) => r.status)).toEqual(["found", "found", "not_found"]);
        quoteId = first.passage_reads[1].quote_id;
        expect(reply("again")).toMatchObject({ source_id: "S1", already_read: true,
          passage_reads: [{ status: "found" }] });
      }
      if (step === 3) expect(reply("bad").error).toBe("citation_not_served");
      const next = choices[step] ?? [step === 2
        ? submit("bad", { quoted_span: "27. הנימוק הנוגע לבירור מסמכים" })
        : submit("ok", { quote_id: quoteId })];
      step++;
      return { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
        prompt_tokens: 0, completion_tokens: 0, tool_calls: next };
    });
    const opts = { intake: selected, admin, model: selected.agent_model!, usage: newUsageLedger() };
    let checkpoint: AgentStateJson | undefined;
    let store = new EvidenceStore();
    let result = await runResearchAgent({ ...opts, store, checkpoint: async state => {
      if (!restart || !state.pending_tool_turn || state.messages.slice(-1)[0]?.tool_call_id !== "f") return true;
      checkpoint = JSON.parse(JSON.stringify(state));
      return false;
    } });
    if (restart) {
      expect(result.paused).toBe(true);
      const prior = deserializeAgentState(selected, checkpoint!);
      store = prior.store;
      result = await runResearchAgent({ ...opts, store, priorMessages: prior.messages, pendingToolTurn: prior.pending_tool_turn,
        policy: prior.policy, discovered: prior.discovered, commit: prior.commit, ledger: prior.ledger,
        stats: prior.stats, trace: prior.trace });
    }
    expect(result.error).toBeUndefined();
    expect(result.memo?.answer_blocks?.[0].text).toBe(text);
    expect(result.memo?.claims[0].evidence[0].quoted_span).toContain("הערעור נדחה");
    expect(hasUnseenCitation(result.memo as ResearchMemo, store)).toBe(false);
    expect(result.stats.design_b).toEqual({ local_checks: 1, local_only_hits: 1, passage_requests: 4,
      passages_with_quote: 3, refused_citations: 1 });
    expect(result.policy.search_calls).toEqual({ web: 0, corpus: 1, official: 0, academic: 0 });
    expect(result.policy.fetch_calls).toBe(1);
    expect(load).toHaveBeenCalledTimes(2); // preflight and actual read revalidate the same revision
    expect(probe).toHaveBeenCalledOnce();
    expect(rpc).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(step).toBe(4);
  });
});

// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  deserializeAgentState, runResearchAgent, type AgentStateJson,
} from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger, type ChatToolCall } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));

// Only the model and HTTP endpoints are simulated. Discovery returns no passage.
const search = "https://api.perplexity.ai/search";
const target = "https://example.org/test-opinion";
const title = 'בית המשפט העליון – פסק דין בג"ץ 5658/23';
const branch = {
  query: "בדיקת הליך פומבי", scope: "web", court: "supreme", docket: "בג״ץ 5658/23", kind: "judgment", paragraphs: [3],
};
const paragraph = "3. לאחר שעיינתי בטענות שהוגשו אני סבור שיש לקרוא את הוראות המסמך לפי הקשרן המלא.";
const body = [
  "בבית המשפט העליון", 'בג״ץ 5658/23', "בפני:", "כבוד השופט א׳ לדוגמה",
  "העותר: פלוני", "נגד", "המשיב: אלמוני", "פסק דין", "השופט א׳ לדוגמה:",
  "טענות הצדדים", "2. לטענת העותר אין יסוד לקריאה זו של הוראות המסמך המצורף להודעה.",
  "דיון והכרעה", paragraph, "4. להלן המשך הדיון במסמך." + " זהו טקסט מלאכותי המיועד לבדיקה בלבד.".repeat(55),
  "ניתן היום, 1.1.2024",
].join("\n");
const fact = "הוצגה רק פסקה אחת";
const question = `${fact} מהמסמך. כיצד יש לקרוא אותה לפי פסק הדין?`;
const text = "  יש לקרוא את ההוראות בהקשרן המלא [17] (פס׳ 3).\n ";
const analysis = {
  type: "paragraph", purpose: "analysis", claim_ids: ["C1"], question_excerpts: [fact],
  text: "אם אכן הוצגה רק פסקה אחת, ייתכן שחסר הקשר חיוני להבנתה.",
};
const call = (id: string, name: string, args: object): ChatToolCall => ({ id, name, arguments: JSON.stringify(args) });
const net = vi.fn<(url: string) => Promise<Response>>();

beforeEach(() => {
  vi.stubGlobal("Deno", { env: { get: (k: string) => k === "PERPLEXITY_API_KEY" ? "offline" : undefined } });
  vi.stubGlobal("fetch", net);
});
afterEach(() => {
  vi.mocked(chat).mockReset();
  net.mockReset();
  vi.unstubAllGlobals();
  resetResultIds();
});

function options() {
  const intake: Intake = {
    run_id: "design-a-replay", ...ORDINARY_RESEARCH_SETTINGS, output_mode: "answer", agent_authored_answer: true,
    question, normalized_question: question, attachment_text: null, research_variant: "design_a",
    docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS, max_fetch_calls: 1 },
  };
  return { intake, admin: {} as never, usage: newUsageLedger(), model: intake.agent_model!, store: new EvidenceStore() };
}

function restore(intake: Intake, snapshot: AgentStateJson) {
  const prior = deserializeAgentState(intake, snapshot);
  return { store: prior.store, priorMessages: prior.messages, pendingToolTurn: prior.pending_tool_turn,
    policy: prior.policy, discovered: prior.discovered, commit: prior.commit, ledger: prior.ledger,
    stats: prior.stats, trace: prior.trace };
}

async function replay(mode: "unique" | "resume" | "ambiguous") {
  const ambiguous = mode === "ambiguous";
  const opts = options();
  net.mockImplementation(async url => {
    if (url === search) return Response.json({ results: [
      ...(ambiguous ? [{ title, url: "https://example.org/alternative" }] : []), { title, url: target },
    ] });
    if (url === target) return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    throw new Error("unexpected destination");
  });
  let quote: { quote_id: string; text: string };
  function submit() {
    expect(quote.text).toContain(paragraph);
    return call("done", "submit_research_memo", {
      issue_summary: "בדיקה", research_complete: true, unresolved_questions: [],
      answer_blocks: [
        { type: "paragraph", text, bindings: [{ claim_id: "C1", quote_ids: [quote.quote_id] }] }, analysis,
      ],
    });
  }
  vi.mocked(chat).mockImplementation(async ({ messages, tools, toolChoice }) => {
    expect(toolChoice).toBe("auto");
    expect(tools!.map(t => t.name)).toEqual(expect.arrayContaining(["research_plan", "fetch", "submit_research_memo"]));
    const latest = messages.filter(m => m.role === "tool").at(-1);
    let next: ChatToolCall;
    if (!latest) {
      next = call("plan", "research_plan", { branches: [branch] });
    } else if (latest.tool_call_id === "plan") {
      const result = JSON.parse(latest.content).branches[0];
      if (ambiguous) {
        expect(result).toMatchObject({ reason: "select_manually", candidates: [{ result_id: "R1" }, { result_id: "R2" }] });
        expect(net.mock.calls.map(([url]) => url)).toEqual([search]);
        next = call("manual", "fetch", { result_id: "R2", query: "הוראות המסמך", locator: "פסקה 3" });
      } else {
        expect(result).toMatchObject({ result_id: "R1", source_id: "S1", identity_match: true, missing: [],
          excerpts: [{ paragraph: 3, text: paragraph, quote_id: "S1-q1" }] });
        quote = result.excerpts[0];
        next = submit();
      }
    } else {
      expect(latest.tool_call_id).toBe("manual");
      const read = JSON.parse(latest.content);
      expect(read).toMatchObject({ ok: true, source_id: "S1" });
      quote = read.exact_source_text[0];
      next = submit();
    }
    return { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
      prompt_tokens: 0, completion_tokens: 0, tool_calls: [next] };
  });

  let snapshot: AgentStateJson | undefined;
  const checkpoint = async (state: AgentStateJson) => {
    if (mode !== "resume" || snapshot || state.pending_tool_turn?.plan?.phase !== "opened") return true;
    snapshot = JSON.parse(JSON.stringify(state));
    return false;
  };
  let result = await runResearchAgent({ ...opts, checkpoint });
  if (mode === "resume") {
    expect(result.paused).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(net.mock.calls.map(([url]) => url)).toEqual([search, target]);
    result = await runResearchAgent({ ...opts, ...restore(opts.intake, snapshot!), checkpoint });
  }
  expect(result.error).toBeUndefined();
  expect(result.paused).toBe(false);
  expect(result.messages.filter(m => m.role === "tool").map(m => m.tool_call_id))
    .toEqual(ambiguous ? ["plan", "manual", "done"] : ["plan", "done"]);
  expect(net.mock.calls.map(([url]) => url)).toEqual([search, target]);
  expect(result.policy.totalSearchCalls).toBe(1);
  expect(result.policy.fetch_calls).toBe(1);
  expect(result.policy.steps).toBe(ambiguous ? 3 : 2);
  expect(result.stats.design_a).toMatchObject({ plans: 1, branches: 1, search_requests: 1,
    read_requests: ambiguous ? 0 : 1, excerpts: ambiguous ? 0 : 1, gaps: ambiguous ? 1 : 0 });
  expect(result.stats.design_a_compact).toBe(1);
  expect(result.stats.memo_evidence_resolved_from_quote_id).toBe(1);
  expect(result.memo?.answer_blocks).toEqual([{ type: "paragraph", text, claim_ids: ["C1"] }, analysis]);
  expect(result.memo?.claims).toMatchObject([{ claim_id: "C1", proposition: text.trim(),
    evidence: [{ source_id: "S1", quote_id: quote!.quote_id, quoted_span: quote!.text }] }]);
}

it("binds the verified paragraph to the author's exact answer and retains the question premise", () => replay("unique"));
it("resumes after opening, with one download, one quote and one reply for the plan", () => replay("resume"));
it("leaves ambiguous results unopened until the model chooses a manual fetch", () => replay("ambiguous"));

it("blocks unsaved dispatch and never resends a model call whose outcome is uncertain", async () => {
  const opts = options();
  let snapshot: AgentStateJson | undefined;
  await expect(runResearchAgent({ ...opts, checkpoint: async state => {
    if (state.stats.design_a_pending_charge !== "model") return true;
    snapshot = JSON.parse(JSON.stringify(state));
    return false;
  } })).rejects.toThrow("design_a_dispatch_not_saved");
  await expect(runResearchAgent({ ...opts, ...restore(opts.intake, snapshot!), checkpoint: async () => true }))
    .rejects.toThrow("design_a_dispatch_uncertain");
  expect(chat).not.toHaveBeenCalled();
  expect(net).not.toHaveBeenCalled();
});

it("lets the author skip the plan, recover from an invalid link and explicitly leave a gap", async () => {
  const opts = options();
  const gap = "אין בידי מקור מספיק להכרעה. חסר פסק הדין המלא.";
  const answer = { issue_summary: "דוגמה", research_complete: false,
    unresolved_questions: ["חסר פסק הדין המלא"], answer_blocks: [{ type: "paragraph", text: gap }] };
  vi.mocked(chat).mockImplementation(async ({ messages, tools }) => {
    const prior = messages.filter(m => m.role === "tool").at(-1);
    expect(tools!.map(t => t.name)).toEqual(expect.arrayContaining(["search", "raw_web_search", "fetch", "research_plan"]));
    if (prior) expect(JSON.parse(prior.content)).toMatchObject({ received: false, error: "invalid_evidence_binding" });
    return { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
      prompt_tokens: 0, completion_tokens: 0, tool_calls: [prior
        ? call("corrected", "submit_research_memo", answer)
        : call("bad", "submit_research_memo", { ...answer,
          answer_blocks: [{ ...answer.answer_blocks[0], bindings: [{ quote_ids: ["S1-q99"] }] }] })] };
  });
  const result = await runResearchAgent({ ...opts, checkpoint: async () => true });
  expect(result.memo?.answer_blocks?.[0].text).toEqual(gap);
  expect(result.memo?.claims).toEqual([]);
  expect(result.memo?.research_complete).toBe(false);
  expect(result.stats.design_a).toBeUndefined();
  expect(chat).toHaveBeenCalledTimes(2);
  expect(net).not.toHaveBeenCalled();
});

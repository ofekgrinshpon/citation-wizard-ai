import { compactAgentMessages } from "../../supabase/functions/legal-research-v2/agent/contextWindow";
import { describe, it, expect, vi, afterEach } from "vitest";
import { CommitTracker } from "../../supabase/functions/legal-research-v2/agent/commitPolicy";
import { researchSystemPrompt } from "../../supabase/functions/legal-research-v2/agent/prompt";
import {
  runResearchAgent, toolCallKey, serializeAgentState, deserializeAgentState,
} from "../../supabase/functions/legal-research-v2/agent/researchAgent";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { newUsageLedger, type ChatMessage } from "../../supabase/functions/legal-research-v2/shared/model";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy";
import { RunTimer } from "../../supabase/functions/legal-research-v2/shared/timing";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types";

const q = "מה קובעים סעיפים 17 ו־20 בחוק הבדיקה?";
const intake: Intake = {
  question: q, normalized_question: q, run_id: "fixture", attachment_text: null,
  docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
};
const read = (locator: string) => ({ source_id: "S1", want: "relevant_section", locator });

function statute() {
  const text = Array.from({ length: 28 }, (_, i) =>
    (i+1) + ". " + ("פסקת ניסוי סינתטית בלבד מתוך סעיף " + (i+1) + " במסמך. ").repeat(18)).join("\n");
  return EvidenceStore.fromJSON({
    seq: 1, sources: [{
      source_id: "S1", title: "חוק הבדיקה", url: "https://example.test/statute",
      origin: "web", sha256: "test", fetched_at: "2026-10-01T00:00:00Z",
      fetch_status: "ok", is_actual_document: true, text_length: text.length, extracted_text: text,
      identity_fields: { dockets: [], statutes: ["חוק הבדיקה"], sections: ["17", "20"] },
    }],
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("agent evidence progress", () => {
  it("distinguishes an exact retry from a different legal locator, term or identity", () => {
    const key = (x: Record<string, unknown>) => toolCallKey("fetch", x);
    expect(key(read("17"))).toBe(key({ locator: "17", want: "relevant_section", source_id: "S1" }));
    for (const args of [read("20"), { ...read("17"), find: ["חריג"] },
      { ...read("17"), expected_identity: { section: "17(ב)" } }, { ...read("17"), want: "later_pages" }]) {
      expect(key(args)).not.toBe(key(read("17")));
    }
  });

  it.each([false, true])("keeps two distinct sections, including across worker boundaries (grouped %s)", async grouped => {
    const net = vi.fn(() => { throw Error("no network"); });
    vi.stubGlobal("fetch", net);
    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    const timer = new RunTimer();
    const initial = new StopPolicy(intake.budgets);
    const usage = newUsageLedger();
    let state: ReturnType<typeof deserializeAgentState> | undefined;
    for (const locators of grouped ? [["17", "20"]] : [["17"], ["20"]]) {
      const store = state?.store ?? statute();
      const policy = state?.policy ?? initial;
      policy.steps++;
      const messages: ChatMessage[] = [...(state?.messages ?? []), {
        role: "assistant", content: "", tool_calls: locators.map(locator => ({
          type: "function", id: "read" + locator,
          function: { name: "fetch", arguments: JSON.stringify(read(locator)) },
        })),
      }];
      const result = await runResearchAgent({
        admin: {} as never, model: "offline", usage, intake, store, policy, timer, maxStepsThisChunk: 1,
        stats: state?.stats, commit: state?.commit, ledger: state?.ledger, priorMessages: messages,
        pendingToolTurn: { run_id: intake.run_id, step: policy.steps, assistant_index: messages.length-1,
          readable_before: 1, quotes_before: store.quoteRevision, units_before: 0, model_ms: 1, context_chars: 10,
          prompt_tokens: 1, completion_tokens: 1, tool_ms: 0, turn_action: "", turn_no_op: false },
      });
      expect(result.commit.stale_streak).toBe(0);
      expect(result.stats.noop_already_read_suppressed).toBe(0);
      expect(result.policy.fetch_calls).toBe(0);
      state = deserializeAgentState(intake, JSON.parse(JSON.stringify(serializeAgentState({ result, store }))));
    }
    const seen = state!.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content));
    expect(seen.map(r => r.section_requested)).toEqual(["17", "20"]);
    for (const r of seen) {
      expect(r.section_found).toBe(true);
      expect(r.exact_source_text.some((e: { quote_id: string }) =>
        state!.store.quote(e.quote_id)?.text.includes("מתוך סעיף " + r.section_requested))).toBe(true);
    }
    expect(timer.turns.every(t => !t.no_op && t.added_evidence)).toBe(true);
    expect(state!.stats.productive_read_turns).toBe(grouped ? 1 : 2);
    expect(net).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the final chance to read a new case after a section read (worker expires %s)", async expires => {
    const budgets = { ...intake.budgets, max_agent_steps: 18 };
    const policy = new StopPolicy(budgets);
    policy.steps = 12;
    const store = statute();
    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    vi.stubGlobal("fetch", vi.fn(() => { throw Error("no network"); }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const result = await runResearchAgent({
        admin: { rpc: async () => ({ data: [{ document_id: "11111111-1111-4111-8111-111111111111",
          document_title: "פסק דין בעניין הסכם", source_type: "caselaw" }] }) } as never,
        model: "offline", usage: newUsageLedger(), store, policy, maxStepsThisChunk: 1,
        intake: { ...intake, budgets, question: "בדוק את הסעיף לפי הפסיקה" },
        deadlineAt: 5000, heartbeat: async () => { if (expires && policy.totalSearchCalls) clock.mockReturnValue(5100); },
        priorMessages: [{ role: "assistant", content: "", tool_calls: [
          { type: "function", id: "read", function: { name: "fetch", arguments: JSON.stringify(read("17")) } },
          { type: "function", id: "search", function: { name: "search", arguments: JSON.stringify({ scope: "corpus", query: "פסיקה" }) } },
        ] }],
        pendingToolTurn: { run_id: intake.run_id, step: policy.steps, assistant_index: 0,
          readable_before: 1, quotes_before: store.quoteRevision, units_before: 0, model_ms: 1, context_chars: 10,
          prompt_tokens: 1, completion_tokens: 1, tool_ms: 0, turn_action: "", turn_no_op: false },
      });
      expect(result.discovered.size).toBe(1);
      expect(result.stats.productive_read_turns).toBe(1);
      if (expires) expect(Date.now()).toBeGreaterThan(5000);
      expect(result.stats.commit_directives).toEqual(["step12:read_alternative"]);
      expect(result.policy.fetch_calls).toBe(0);
    } finally { clock.mockRestore(); }
  });

  it("retains a missing locator and the available section range after a five-section batch", async () => {
    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    vi.stubGlobal("fetch", vi.fn(() => { throw Error("no network"); }));
    const policy = new StopPolicy(intake.budgets);
    policy.steps = 1;
    const store = statute();
    const result = await runResearchAgent({
      admin: {} as never, model: "offline", usage: newUsageLedger(), intake, store, policy, maxStepsThisChunk: 1,
      priorMessages: [{ role: "assistant", content: "", tool_calls: ["88", "17", "18", "19", "20"].map(locator => ({
        type: "function", id: "read" + locator,
        function: { name: "fetch", arguments: JSON.stringify(read(locator)) },
      })) }],
      pendingToolTurn: { run_id: intake.run_id, step: policy.steps, assistant_index: 0,
        readable_before: 1, quotes_before: store.quoteRevision, model_ms: 1, context_chars: 10,
        prompt_tokens: 1, completion_tokens: 1, tool_ms: 0, turn_action: "", turn_no_op: false },
    });
    const first = compactAgentMessages(result.messages).messages[1];
    expect(JSON.parse(first.content)).toMatchObject({
      source_id: "S1", section_requested: "88", section_found: false, section_coverage: { last: "28" },
    });
  });

  it("warns only when a repeated operation stops adding material", () => {
    const tracker = new CommitTracker();
    const key = toolCallKey("fetch", { source_id: "S1", want: "later_pages" });
    expect(tracker.noteToolKey(key, true)).toBeNull();
    expect(tracker.noteToolKey(key, true)).toBeNull();
    expect(CommitTracker.fromJSON(tracker.toJSON()).noteToolKey(key)).toBeTruthy();
  });

  it("persists outstanding guidance and only offers permitted research tools", () => {
    const c = new CommitTracker();
    c.nextDirective = "read candidate";
    expect(CommitTracker.fromJSON(JSON.parse(JSON.stringify(c.toJSON()))).nextDirective).toBe(c.nextDirective);
    const closed: Intake = { ...intake, task_plan: { version: 1, kind: "answer", requirements: [q],
      chapters: [], jurisdictions: [], as_of: null, external_search: false, public_terms: [], document_scope: "targeted" } };
    const prompt = researchSystemPrompt(closed);
    expect(prompt).not.toMatch(/lookup_authority|raw_web_search|acquire_authority/);
    expect(prompt).toContain("quote_id");
    expect(prompt).toContain("unresolved_questions");
    expect(researchSystemPrompt(intake)).toContain("current_state_claim=true");
  });
});

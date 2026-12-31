import { afterEach, expect, it, vi } from "vitest";
import { deserializeAgentState, runResearchAgent, type AgentStateJson } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger, type ChatToolCall } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));
afterEach(() => {
  vi.mocked(chat).mockReset();
  vi.unstubAllGlobals();
  resetResultIds();
});

const docs = ["אלפא", "ביתא"].map((name, i) => ({
  id: "00000000-0000-0000-0000-00000000000" + (i + 1), title: "חוק הניסוי " + name,
  content: [1, 2, 3, 4].map(n => n + ". " + ("הוראה " + n + " במסמך " + name + " היא דוגמה מלאכותית לבדיקה. ").repeat(20)).join("\n"),
}));
const call = (id: string, name: string, args: object): ChatToolCall => ({ id, name, arguments: JSON.stringify(args) });
const first = ["S1-q1"];
const open = call("second", "fetch", { result_id: "R2", keep_quote_ids: first });
const linked = (keep_quote_ids: string[]) => call("linked", "fetch", {
  same_turn_result: "R2", locator: "2", want: "relevant_section", keep_quote_ids,
});

// The local corpus and author are fixtures. The search, reader, policy, store,
// paired scheduler, checkpoint serialization and memo binding are real.
async function exercise(extra: ChatToolCall[][], options: { variant?: "d6" | "d7"; pauseAfter?: string } = {}) {
  resetResultIds();
  const net = vi.fn(() => { throw new Error("unexpected network"); });
  vi.stubGlobal("fetch", net);
  const find = vi.fn(async (_name: string, _args: object) => ({ data: docs.map(d => ({
    document_id: d.id, document_title: d.title, chunk_content: "תקציר בלבד",
  })) }));
  const load = vi.fn(async (id: string) => ({ data: docs.find(d => d.id === id) }));
  const admin = { rpc: find, from: () => ({
    select: () => ({ eq: (_: string, id: string) => ({ maybeSingle: () => load(id) }) }),
  }) } as unknown as Parameters<typeof runResearchAgent>[0]["admin"];
  const intake: Intake = {
    run_id: "pin-test", ...ORDINARY_RESEARCH_SETTINGS, output_mode: "answer", agent_authored_answer: true,
    question: "בדיקת הוראות", normalized_question: "בדיקת הוראות", attachment_text: null,
    research_variant: options.variant ?? "d7", docket_obligations: [], statute_obligations: [],
    budgets: { ...DEFAULT_BUDGETS, max_fetch_calls: 2 },
  };
  const turns = [
    [call("find", "search", { scope: "corpus", query: "חוק הניסוי" })],
    [call("first", "fetch", { result_id: "R1" })],
    ...extra,
    [call("done", "submit_research_memo", {
      issue_summary: "בדיקה", research_complete: true, unresolved_questions: [],
      claims: [{ claim_id: "C1", proposition: "הוראה לדוגמה", evidence: [{ source_id: "S1", quote_id: first[0] }] }],
      answer_blocks: [{ type: "paragraph", text: "במסמך הראשון הוראה לדוגמה.", claim_ids: ["C1"] }],
    })],
  ];
  let turn = 0;
  vi.mocked(chat).mockImplementation(async ({ tools }) => {
    for (const name of ["search", "fetch", "raw_web_search"]) {
      const fields = tools!.find(t => t.name === name)!.parameters.properties!;
      expect(Object.keys(fields).includes("keep_quote_ids")).toBe(intake.research_variant === "d7");
    }
    const calls = turns[turn++];
    if (!calls) throw new Error("unexpected extra model request");
    return { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
      prompt_tokens: 0, completion_tokens: 0, tool_calls: calls };
  });
  const opts = { intake, admin, model: intake.agent_model!, usage: newUsageLedger() };
  let store = new EvidenceStore();
  let saved: AgentStateJson | undefined;
  let result = await runResearchAgent({ ...opts, store, checkpoint: async state => {
    if (!options.pauseAfter || !state.pending_tool_turn ||
      state.messages[state.messages.length - 1].tool_call_id !== options.pauseAfter) return true;
    saved = JSON.parse(JSON.stringify(state));
    return false;
  } });
  if (options.pauseAfter) {
    expect(result.paused).toBe(true);
    const prior = deserializeAgentState(intake, saved!);
    store = prior.store;
    result = await runResearchAgent({ ...opts, store, priorMessages: prior.messages, pendingToolTurn: prior.pending_tool_turn,
      policy: prior.policy, discovered: prior.discovered, commit: prior.commit, ledger: prior.ledger,
      stats: prior.stats, trace: prior.trace });
  }
  expect(result.error).toBeUndefined();
  expect(result.stats.memo_evidence_resolved_from_quote_id).toBe(1);
  expect(result.policy.steps).toBe(turns.length);
  expect(turn).toBe(turns.length);
  expect(net).not.toHaveBeenCalled();
  expect(JSON.stringify(find.mock.calls)).not.toContain("keep_quote_ids");
  if (intake.research_variant === "d7") expect(JSON.stringify(result.trace)).not.toContain("keep_quote_ids");
  const reply = (id: string) => JSON.parse(result.messages.find(m => m.tool_call_id === id)!.content);
  return { ...result, reply, pins: store.pinnedQuoteIds(), find, load };
}

it("pins a prior quote while fetching and rejects an unknown replacement without dropping the read or pin", async () => {
  const r = await exercise([[open], [call("read", "fetch", {
    source_id: "S2", locator: "2", want: "relevant_section", keep_quote_ids: ["S2-q9999"],
  })]]);
  expect(r.reply("second")).toMatchObject({ source_id: "S2", ok: true, pins_updated: true });
  expect(r.reply("read")).toMatchObject({ section_found: true, pins_updated: false });
  expect(r.pins).toEqual(first);
  expect(r.stats).toMatchObject({ pin_updates: 1, d7_bundled_pins: 1, d7_invalid_pins: 1 });
  expect(r.policy.fetch_calls).toBe(2);
});

it("ignores selections on denied operations and unresolved links", async () => {
  const r = await exercise([[open], [
    call("blocked", "search", { scope: "web", query: "person@example.org", keep_quote_ids: [] }),
    call("unknown", "fetch", { same_turn_result: "R5", locator: "3", keep_quote_ids: [] }),
    call("over", "fetch", { result_id: "R1", keep_quote_ids: [] }),
  ]]);
  expect(r.reply("blocked").error).toBe("public_legal_terms_only");
  expect(r.reply("unknown").error).toBe("unresolved_turn_read");
  expect(r.reply("over").error).toContain("budget_exhausted:fetch");
  expect(r.pins).toEqual(first);
  expect(r.stats.pin_updates).toBe(1);
  expect(r.stats.d7_invalid_pins ?? 0).toBe(0);
  expect(r.policy.totalSearchCalls).toBe(1);
});

it("resumes an unanswered local read, clears the selection once and never replays a fetch", async () => {
  const r = await exercise([[open, linked([])]], { pauseAfter: "second" });
  expect(r.reply("linked")).toMatchObject({ source_id: "S2", section_found: true, pins_updated: true });
  expect(r.pins).toEqual([]);
  expect(r.stats).toMatchObject({ pin_updates: 2, d7_bundled_pins: 2, d6_local_reads: 1 });
  expect(r.load.mock.calls).toEqual(docs.map(d => [d.id]));
  expect(r.policy.fetch_calls).toBe(2);
});

it("keeps the original quote cutoff across a resume, rejecting even an existing sibling quote", async () => {
  const r = await exercise([[open, linked(["S2-q2"])]], { pauseAfter: "second" });
  expect(r.reply("second").exact_source_text[0].quote_id).toBe("S2-q2");
  expect(r.reply("linked")).toMatchObject({ section_found: true, pins_updated: false });
  expect(r.pins).toEqual(first);
  expect(r.stats).toMatchObject({ pin_updates: 1, d7_bundled_pins: 1, d7_invalid_pins: 1 });
});

it("merges identical paired searches regardless of pin metadata and journals the update only once", async () => {
  const args = { scope: "corpus", query: "חוק אחר" };
  const r = await exercise([[
    call("a", "search", { ...args, keep_quote_ids: first }), call("b", "search", args),
    call("tail", "fetch", { result_id: "R2" }),
  ]], { pauseAfter: "b" });
  expect(r.reply("a").pins_updated).toBe(true);
  expect(r.reply("b")).toMatchObject({ deduped_query: true });
  expect(r.pins).toEqual(first);
  expect(r.stats).toMatchObject({ merged_search_pairs: 1, pin_updates: 1, d7_bundled_pins: 1 });
  expect(r.policy.totalSearchCalls).toBe(2);
  expect(r.find).toHaveBeenCalledTimes(2);
  expect(r.load).toHaveBeenCalledTimes(2);
});

it("does not expose or honor bundled pins on D6", async () => {
  const r = await exercise([[open]], { variant: "d6" });
  expect(r.reply("second").ok).toBe(true);
  expect(r.reply("second")).not.toHaveProperty("pins_updated");
  expect(r.pins).toEqual([]);
  expect(r.stats.pin_updates ?? 0).toBe(0);
  expect(r.stats.d7_bundled_pins).toBeUndefined();
});

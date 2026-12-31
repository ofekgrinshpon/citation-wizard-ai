import { afterEach, expect, it, vi } from "vitest";
import { deserializeAgentState, runResearchAgent, type AgentStateJson } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger, toResponsesInput, type ChatToolCall } from "../../supabase/functions/legal-research-v2/shared/model.ts";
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
  content: Array.from({ length: 6 }, (_, j) =>
    (j + 1) + ". " + ("הוראה " + (j + 1) + " במסמך " + name + " היא דוגמה מלאכותית לבדיקת המערכת. ").repeat(20)
  ).join("\n"),
}));
const call = (id: string, name: string, args: object): ChatToolCall => ({ id, name, arguments: JSON.stringify(args) });

// Only the model and database are simulated. The agent, lookup, section reader,
// quote store, compaction, budget ledger and checkpoint path are real.
async function replay(mode: "single" | "wait" | "linked", restart = false, variant: "d5" | "d6" | "d7" = "d6") {
  resetResultIds();
  const net = vi.fn(() => { throw new Error("unexpected network"); });
  vi.stubGlobal("fetch", net);
  const find = vi.fn(async () => ({ data: docs.map(d => ({
    document_id: d.id, document_title: d.title, chunk_content: "תקציר בלבד",
  })) }));
  const load = vi.fn(async (id: string) => ({ data: docs.find(d => d.id === id) }));
  const admin = {
    rpc: find,
    from: () => ({ select: () => ({ eq: (_: string, id: string) => ({ maybeSingle: () => load(id) }) }) }),
  } as unknown as Parameters<typeof runResearchAgent>[0]["admin"];
  const question = "השווה בין מסמכי הניסוי.";
  const intake: Intake = {
    run_id: "d6-replay", ...ORDINARY_RESEARCH_SETTINGS, output_mode: "answer", agent_authored_answer: true,
    question, normalized_question: question, attachment_text: null, research_variant: variant,
    docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS, max_fetch_calls: 2 },
  };
  const opens = [1, 2].map(n => call("open" + n, "fetch", { result_id: "R" + n }));
  // Alternate sources so the most recent document is not always the right one.
  const targets = [[1, 2], [2, 3], [1, 4], [2, 5], [1, 77]];
  const reads = targets.map(([n, section], i) => call("read" + i, "fetch", {
    ...(mode === "linked" ? { same_turn_result: "R" + n } : { source_id: "S" + n }),
    locator: String(section), want: "relevant_section",
  }));
  const all = [...opens, ...reads];
  const turns = [
    [call("find", "search", { scope: "corpus", query: "חוק הניסוי" })],
    ...(mode === "linked" ? [all] : mode === "wait" ? [opens, reads] : all.map(c => [c])),
  ];
  const evidence: { source_id: string; quote_id: string }[] = [];
  const text = "השוואה בין מסמכי הניסוי. סעיף 77 לא נמצא בגוף שנקרא.";
  let steps = 0, bytes = 0;
  vi.mocked(chat).mockImplementation(async ({ messages, toolChoice, tools, replayReasoning }) => {
    const fields = tools!.find(t => t.name === "fetch")!.parameters.properties!;
    expect(Object.keys(fields).includes("same_turn_result")).toBe(variant !== "d5");
    expect(messages[0].content.includes("same_turn_result")).toBe(variant !== "d5");
    const input = toResponsesInput(messages, replayReasoning);
    const specs = tools!.map(({ name, description, parameters }) => ({ type: "function", name, description, parameters, strict: false }));
    bytes += new TextEncoder().encode(JSON.stringify({ input, tools: specs })).length;
    expect(toolChoice).toBe("auto");
    const previous = turns[steps - 1] ?? [];
    const replies = messages.filter(m => m.role === "tool").slice(-previous.length);
    expect(replies.map(m => m.tool_call_id)).toEqual(previous.map(c => c.id));
    for (const reply of replies) {
      const id = reply.tool_call_id!;
      const row = JSON.parse(reply.content);
      if (id.startsWith("open")) {
        expect(row).toMatchObject({ ok: true, source_id: "S" + id.slice(4), is_actual_document: true });
        expect(row.exact_source_text[0].text).toContain("הוראה 1");
      }
      if (!id.startsWith("read")) continue;
      const [n, section] = targets[Number(id.slice(4))];
      expect(row).toMatchObject({ source_id: "S" + n, section_requested: String(section),
        already_read: true, section_found: section !== 77, ok: section !== 77 });
      if (section === 77) continue;
      const q = row.exact_source_text[0];
      expect(q.text).toContain("הוראה " + section + " במסמך " + (n === 1 ? "אלפא" : "ביתא"));
      evidence.push({ source_id: row.source_id, quote_id: q.quote_id });
    }
    const next = turns[steps++] ?? [call("done", "submit_research_memo", {
      issue_summary: "בדיקה", research_complete: false, unresolved_questions: ["סעיף 77"],
      claims: [{ claim_id: "C1", proposition: "ארבע הוראות בשני מסמכי ניסוי", evidence }],
      answer_blocks: [{ type: "paragraph", text, claim_ids: ["C1"] }],
    })];
    return { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
      prompt_tokens: 0, completion_tokens: 0, tool_calls: next };
  });

  const opts = { intake, admin, model: intake.agent_model!, usage: newUsageLedger() };
  let store = new EvidenceStore();
  let snapshot: AgentStateJson | undefined;
  let result = await runResearchAgent({ ...opts, store, checkpoint: async state => {
    // Lose the acknowledgement after saving both bodies, before any linked read.
    if (!restart || !state.pending_tool_turn || state.messages[state.messages.length - 1].tool_call_id !== "open2") return true;
    snapshot = JSON.parse(JSON.stringify(state));
    return false;
  } });
  if (restart) {
    expect(result.paused).toBe(true);
    expect(steps).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
    const prior = deserializeAgentState(intake, snapshot!);
    store = prior.store;
    result = await runResearchAgent({ ...opts, store, priorMessages: prior.messages, pendingToolTurn: prior.pending_tool_turn,
      policy: prior.policy, discovered: prior.discovered, commit: prior.commit, ledger: prior.ledger,
      stats: prior.stats, trace: prior.trace });
  }
  expect(result.error).toBeUndefined();
  expect(result.memo?.answer_blocks?.[0].text).toBe(text);
  expect(result.stats.memo_evidence_resolved_from_quote_id).toBe(4);
  expect(result.stats.d6_local_reads ?? 0).toBe(mode === "linked" ? 5 : 0);
  expect(result.stats.d6_local_reads_new_quote ?? 0).toBe(mode === "linked" ? 4 : 0);
  expect(result.stats.d6_unresolved_reads ?? 0).toBe(0);
  expect(result.policy.steps).toBe(steps);
  expect(result.policy.fetch_calls).toBe(2);
  expect(result.policy.totalSearchCalls).toBe(1);
  expect(load.mock.calls).toEqual(docs.map(d => [d.id]));
  expect(find).toHaveBeenCalledTimes(1);
  expect(net).not.toHaveBeenCalled();
  if (variant === "d7") expect(result.stats.d7_section_misses).toBe(1);
  return { steps, bytes, memo: result.memo, quotes: store.servedQuotes() };
}

it("allows single, grouped and same-turn reads with identical evidence, including a mid-batch resume", async () => {
  const linked = await replay("linked");
  const wait = await replay("wait");
  const single = await replay("single");
  const baseline = await replay("wait", false, "d5");
  expect([linked.steps, wait.steps, single.steps]).toEqual([3, 4, 9]);
  // Wire size is a deterministic proxy, not a token count, bill or timing measurement.
  console.info("D6 fixture bytes", { linked: linked.bytes, wait: wait.bytes, single: single.bytes, d5: baseline.bytes });
  expect(linked.bytes).toBeLessThan(wait.bytes);
  for (const alternative of [wait, single, baseline]) {
    expect(alternative.memo).toEqual(linked.memo);
    expect(alternative.quotes).toEqual(linked.quotes);
  }
  expect(await replay("linked", true)).toEqual(linked);
});

// A short run may give its new tools little opportunity to repay their schema
// overhead. Keep that case in the measurements even if D7 is larger.
it("keeps full passages, the missing section and linked reads in short D7 runs after a restart", async () => {
  const control = await replay("linked");
  const d7 = await replay("linked", false, "d7");
  expect(d7.memo).toEqual(control.memo);
  expect(d7.quotes).toEqual(control.quotes);
  expect(d7.steps).toBe(control.steps);
  expect(await replay("linked", true, "d7")).toEqual(d7);
  console.info("D7 short fixture bytes", { d6: control.bytes, d7: d7.bytes });
});

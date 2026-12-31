import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compactD4Readings } from "../../supabase/functions/legal-research-v2/agent/d4Context.ts";
import { autonomousResearch } from "../../supabase/functions/legal-research-v2/agent/autonomy.ts";
import { assertD4ChatScope, enrollD4Chat } from "../../supabase/functions/legal-research-v2/beta/d4Pilot.ts";
import { assertD4Scope } from "../../supabase/functions/legal-research-v2/verification/externalAudit.ts";
import { runResearchAgent, serializeAgentState, deserializeAgentState } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger, toResponsesInput, type ChatMessage, type ChatResult } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));
const mock = vi.mocked(chat);
const net = vi.fn(() => { throw new Error("no network"); });
beforeEach(() => { mock.mockReset(); net.mockClear(); vi.stubGlobal("fetch", net); });
afterEach(() => { vi.unstubAllGlobals(); });

const q = "השווה בין ההוראות במסמך הבדיקה ופרט את החריגים.";
function intake(): Intake {
  return {
    run_id: "unit", ...ORDINARY_RESEARCH_SETTINGS, output_mode: "answer", agent_authored_answer: true,
    question: q, normalized_question: q, attachment_text: null, attachment_owner_id: "admin",
    docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS }, ask_user_enabled: true,
    model_route: { action: "research", model: "sol", model_id: ORDINARY_RESEARCH_SETTINGS.agent_model, reason: "answer",
      source: "router", router_model: "fixture", router_ms: 1, router_prompt_tokens: 2, router_completion_tokens: 1, router_error: null },
    task_plan: { version: 1, kind: "answer", requirements: [q], jurisdictions: [], as_of: null, chapters: [],
      document_scope: "none", external_search: true, public_terms: [], target_words: 300, word_limit: "max" },
  };
}
const job = { user_id: "admin", id: "job", credit_request_id: null };
describe("D4 enrollment boundary", () => {
  it("pins an eligible chat, separate from both private experiments", () => {
    const candidate = intake();
    expect(autonomousResearch(candidate)).toBe(false);
    for (const cohort of [undefined, "", "*", "other"]) {
      expect(enrollD4Chat(candidate, job, cohort)).toBe(candidate);
    }
    const saved = JSON.parse(JSON.stringify(enrollD4Chat(candidate, job, "other, admin")));
    expect(autonomousResearch(saved)).toBe(true);
    expect(saved.research_variant).toBeUndefined();
    expect(() => assertD4ChatScope(saved, true, job, false)).not.toThrow();
    expect(() => assertD4Scope(saved, true, false, false)).toThrow();
    for (const other of [null, { ...job, user_id: "other" }, { ...job, credit_request_id: "paid" }]) {
      expect(() => assertD4ChatScope(saved, true, other, false)).toThrow();
    }
    expect(() => assertD4ChatScope(saved, true, job, true)).toThrow();
    expect(() => assertD4ChatScope(saved, false, job, false)).toThrow();
  });

  it("declines non-text, restricted, specialized and otherwise incompatible work", () => {
    const i = intake();
    const patches: Partial<Intake>[] = [
      { attachment_text: "file" }, { question: "ללא מחקר חיצוני" }, { conversation_context: "previous" },
      { research_variant: "d4_fast" }, { agent_transport: "openai_direct" }, { agent_reasoning_effort: "high" },
      { agent_authored_answer: false }, { model_route: null }, { agent_model: "other" }, { output_mode: "sources" },
      { task_plan: { ...i.task_plan!, kind: "paper" } }, { task_plan: { ...i.task_plan!, as_of: "2001" } },
      { task_plan: { ...i.task_plan!, search_scope: "corpus" } }, { task_plan: { ...i.task_plan!, external_search: false } },
      { task_plan: { ...i.task_plan!, document_scope: "targeted" } }, { task_plan: undefined },
    ];
    for (const patch of patches) {
      const candidate = { ...i, ...patch };
      expect(enrollD4Chat(candidate, job, "admin")).toBe(candidate);
      expect(() => assertD4ChatScope({ ...candidate, d4_chat: "v1" }, true, job, false)).toThrow();
    }
  });
});

async function statute() {
  const store = new EvidenceStore();
  const text = Array.from({ length: 12 }, (_, i) =>
    (i+1) + ". " + ("פסקת ניסוי סינתטית בלבד מתוך סעיף " + (i+1) + " במסמך. ").repeat(18)).join("\n");
  await store.append({ origin: "web", title: "חוק הבדיקה", is_actual_document: true,
    url: "https://example.org/fixture", extracted_text: text, fetch_status: "ok" });
  return store;
}

describe("compact readings", () => {
  it("preserves a full literal across digest rotation, differing text, dissent, failed reads and unrelated calls", async () => {
    const store = await statute();
    const [quote] = store.serveQuotes("S1", [store.get("S1")!.extracted_text.slice(0, 410)]);
    const original = { quote_id: quote.quote_id, text: quote.text, role: "dissent", dissent: true, locator: "17" };
    const row = (id: string, text: string, extra = {}, name = "fetch"): ChatMessage[] => [{
      role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
    }, { role: "tool", tool_call_id: id, content: JSON.stringify({
      ok: true, source_id: "S1", title: "title", exact_source_text: [{ ...original, text }], ...extra,
    }) }];
    const reads = [...row("a", quote.text), ...row("b", quote.text),
      ...row("c", quote.text + "X"), ...row("d", quote.text, { source_id: "S2" }),
      ...row("e", quote.text, { ok: false, section_found: false }), ...row("f", quote.text, {}, "search")];
    const saved = structuredClone(reads);
    const { wire, saved: chars } = compactD4Readings(reads, store);
    expect(reads).toEqual(saved);
    expect(chars).toBeGreaterThan(300);
    expect(JSON.parse(wire[1].content).exact_source_text[0]).toEqual(original);
    expect(JSON.parse(wire[3].content).exact_source_text[0]).toMatchObject({
      quote_id: quote.quote_id, same_text_as: quote.quote_id, locator: "17", dissent: true,
    });
    expect(wire[5].content).toContain(quote.text + "X");
    expect(wire.slice(6)).toEqual(reads.slice(6));
    const rotated = compactD4Readings(reads.slice(2), store);
    expect(rotated.wire[1]).toEqual(reads[3]);
  });
});

// Fixed replay, not a model benchmark. All arms perform the same eight reads.
// Count UTF-8 bytes of provider input + schema only. Bytes are not billable tokens.
async function replay(variant: "d4" | "d4_fast", batchSize: number) {
  const i = { ...intake(), research_variant: variant, task_plan: undefined, model_route: null };
  const store = await statute();
  const sizes: number[] = [];
  const seen = new Set<string>();
  let n = 0;
  mock.mockImplementation(async opts => {
    const input = toResponsesInput(opts.messages);
    const tools = opts.tools!.map(t => ({ type: "function", ...t, strict: false }));
    sizes.push(new TextEncoder().encode(JSON.stringify({ input, tools })).length);
    const memo = tools.find(t => t.name === "submit_research_memo")!;
    expect("drafting_brief" in (memo.parameters.properties as object)).toBe(variant === "d4");
    expect("claims" in (memo.parameters.properties as object)).toBe(true);
    expect(tools.some(t => t.name === "confirm_existing_memo")).toBe(false);
    for (const m of opts.messages) {
      if (m.role !== "tool" || !m.content.startsWith('{"ok":true')) continue;
      const data = JSON.parse(m.content);
      if (data.section_found && data.exact_source_text.some((e: { text?: string }) =>
        e.text?.includes("מתוך סעיף " + data.section_requested + " במסמך"))) seen.add(data.section_requested);
    }
    const out: ChatResult = { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
      prompt_tokens: 1, completion_tokens: 1, tool_calls: [] };
    if (n === 8) {
      out.tool_calls.push({ id: "submit", name: "submit_research_memo", arguments: JSON.stringify({
        issue_summary: "סיכום ניסוי", claims: [], research_complete: false, unresolved_questions: ["ניסוי"],
        answer_blocks: [{ type: "paragraph", text: "סיום בדיקה", claim_ids: [] }],
      }) });
    } else {
      for (let j = 0; j < batchSize; j++) {
        const locator = String(++n);
        out.tool_calls.push({ id: "read" + n, name: "fetch", arguments: JSON.stringify({
          source_id: "S1", want: "relevant_section", locator,
        }) });
      }
    }
    return out;
  });
  const result = await runResearchAgent({ intake: i, admin: {} as never, usage: newUsageLedger(),
    store, model: i.agent_model! });
  expect(result.error).toBeUndefined();
  expect(result.memo?.answer_blocks?.[0].text).toEqual("סיום בדיקה");
  expect(seen.size).toBe(8);
  expect(result.policy.fetch_calls).toBe(0);
  const checkpoint = serializeAgentState({ result, store });
  const restored = deserializeAgentState(i, JSON.parse(JSON.stringify(checkpoint)));
  expect(restored.store.servedQuotes()).toEqual(store.servedQuotes());
  return { calls: sizes.length, bytes: sizes.reduce((a,b) => a+b,0), quotes: store.servedQuotes().map(e => e.text) };
}
it("reduces transmitted bytes with the same readings and retains all evidence when the model groups pairs", async () => {
  const base = await replay("d4", 1);
  const lean = await replay("d4_fast", 1);
  const pairs = await replay("d4_fast", 2);
  expect(lean.quotes).toEqual(base.quotes);
  expect(pairs.quotes).toEqual(base.quotes);
  expect(lean.bytes).toBeLessThan(base.bytes);
  expect(pairs.bytes).toBeLessThan(lean.bytes);
  expect([base.calls, lean.calls, pairs.calls]).toEqual([9, 9, 5]);
  expect(net).not.toHaveBeenCalled();
  console.info("D4 offline fixture, UTF-8 bytes:", base.bytes, lean.bytes, pairs.bytes);
});

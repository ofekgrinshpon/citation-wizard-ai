import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deserializeAgentState, runResearchAgent, serializeAgentState } from "../../supabase/functions/legal-research-v2/agent/researchAgent.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { QUOTE_LIMITS } from "../../supabase/functions/legal-research-v2/evidence/quotable.ts";
import { chat, newUsageLedger, toResponsesInput, type ChatToolCall } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));
const net = vi.fn(() => { throw new Error("unexpected network request"); });
beforeEach(() => { net.mockClear(); vi.stubGlobal("fetch", net); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(chat).mockReset();
  resetResultIds();
  expect(net).not.toHaveBeenCalled();
});

// In-memory search and body rows. Run actual discovery, reading, quote retention,
// tool projection, checkpoint and resume. No external services or legal claims.
const documents = ["אלפא", "ביתא"].map((name, i) => ({
  id: "00000000-0000-0000-0000-00000000000" + (i + 1),
  title: "חוק הניסוי " + name,
  content: Array.from({ length: 10 }, (_, n) =>
    `${n + 1}. ` + Array.from({ length: 16 }, (_, j) =>
      `טקסט מלאכותי מתוך הוראה ${n + 1} במסמך ${name} לבדיקת קריאה חוזרת בקטע ${j + 1}.`
    ).join(" ")).join("\n"),
}));
const admin = {
  rpc: async () => ({ data: documents.map(d => ({
    document_id: d.id, document_title: d.title, chunk_content: "תקציר תוצאת חיפוש בלבד",
  })) }),
  from: () => ({ select: () => ({ eq: (_: string, id: string) => ({
    maybeSingle: async () => ({ data: documents.find(d => d.id === id) }),
  }) }) }),
} as unknown as Parameters<typeof runResearchAgent>[0]["admin"];

function call(id: string, name: string, args: object): ChatToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

const response = { ok: true, terminal: false, http_status: 200, content: "", finish_reason: "tool_calls",
  prompt_tokens: 0, completion_tokens: 0 };
const submit = call("done", "submit_research_memo", {
  issue_summary: "בדיקה", claims: [], research_complete: false, unresolved_questions: ["בדיקה"],
  answer_blocks: [{ type: "paragraph", text: "סיום בדיקה", claim_ids: [] }],
});

function resume(opts: Omit<Parameters<typeof runResearchAgent>[0], "store">, prior: ReturnType<typeof deserializeAgentState>) {
  return runResearchAgent({ ...opts, store: prior.store, priorMessages: prior.messages,
    policy: prior.policy, discovered: prior.discovered, commit: prior.commit, ledger: prior.ledger,
    stats: prior.stats, trace: prior.trace });
}

async function replay(variant: "d4_fast" | "d5" | "d6" | "d7", grouped: boolean, pinMode: "alone" | "sibling" | "inline" = "alone") {
  resetResultIds();
  const question = "השווה את ההוראות בשני מסמכי הניסוי.";
  const intake: Intake = {
    run_id: "fixture", ...ORDINARY_RESEARCH_SETTINGS, output_mode: "answer", agent_authored_answer: true,
    question, normalized_question: question, attachment_text: null, research_variant: variant,
    docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
  };
  let store = new EvidenceStore();
  const turns: ChatToolCall[][] = [
    [call("find", "search", { scope: "corpus", query: "חוק הניסוי" })],
    [call("first", "fetch", { result_id: "R1" }), call("second", "fetch", { result_id: "R2" })],
  ];
  // The last pair revisits older passages after they have rotated out of recent tool results.
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 4]) {
    const pair = ["S1", "S2"].map(source_id => call("read" + turns.length + source_id, "fetch", {
      source_id, want: "relevant_section", locator: String(n),
    }));
    turns.push(...(grouped ? [pair] : pair.map(c => [c])));
    if (n === 2 && pinMode === "alone") turns.push([]); // Select the newly issued quote IDs at runtime.
  }
  turns.push([submit]);

  const totals = { steps: 0, wireChars: 0, wireBytes: 0, inputChars: 0, inputBytes: 0, toolsChars: 0, toolsBytes: 0 };
  const encoder = new TextEncoder();
  let pins: string[] = [];
  vi.mocked(chat).mockImplementation(async opts => {
    const input = toResponsesInput(opts.messages, opts.replayReasoning);
    const tools = opts.tools!.map(({ name, description, parameters }) => ({
      type: "function", name, description, parameters, strict: false,
    }));
    // The combined size includes the small JSON wrapper, unlike the per-field sizes.
    const wire = JSON.stringify({ input, tools });
    const request = JSON.stringify(input);
    const schemas = JSON.stringify(tools);
    totals.wireChars += wire.length;
    totals.wireBytes += encoder.encode(wire).length;
    totals.inputChars += request.length;
    totals.inputBytes += encoder.encode(request).length;
    totals.toolsChars += schemas.length;
    totals.toolsBytes += encoder.encode(schemas).length;
    const text = opts.messages.map(m => m.content).join("\n");
    const visible = (s: string) => text.includes(s) || text.includes(JSON.stringify(s).slice(1, -1));
    for (const prev of turns[totals.steps - 1] ?? []) {
      if (prev.name === "search") {
        for (const [i, doc] of documents.entries()) {
          expect(text).toContain(doc.title);
          expect(text).toContain("R" + (i + 1));
        }
        expect(store.servedQuotes()).toHaveLength(0);
      }
      if (prev.name !== "fetch") continue;
      const { source_id, locator, result_id } = JSON.parse(prev.arguments);
      if (result_id) {
        const hit = store.servedQuotes(result_id.replace("R", "S"));
        expect(hit).toHaveLength(1);
        expect(visible(hit[0].text)).toBe(true);
        continue;
      }
      const q = store.servedQuotes(source_id).find(x => x.issue === "סעיף " + locator)!;
      expect(q.text).toContain("מתוך הוראה " + locator + " במסמך");
      expect(visible(q.text)).toBe(true);
    }
    // Old unpinned passages can be archived, but their handles must remain usable.
    for (const q of store.servedQuotes()) expect(text).toContain(q.quote_id);
    expect(store.pinnedQuoteIds()).toEqual(pins);
    for (const id of pins) {
      const pinned = store.quote(id)!.text;
      expect(pinned.length).toBeGreaterThan(QUOTE_LIMITS.STATE_CHARS);
      expect(visible(variant === "d4_fast" ? pinned.slice(0, QUOTE_LIMITS.STATE_CHARS) : pinned)).toBe(true);
    }
    const next = turns[totals.steps++];
    if (!next.length || (pinMode !== "alone" && !pins.length && JSON.parse(next[0].arguments).locator === "3")) {
      pins = store.servedQuotes().filter(q => q.issue === "סעיף 2").map(q => q.quote_id);
      expect(pins).toHaveLength(2);
      if (pinMode === "inline") next[0].arguments = JSON.stringify({ ...JSON.parse(next[0].arguments), keep_quote_ids: pins });
      else next.unshift(call("pin", "pin_quotes", { quote_ids: pins }));
    }
    return { ...response, tool_calls: next };
  });
  const opts = { intake, admin, model: intake.agent_model!, usage: newUsageLedger() };
  const first = await runResearchAgent({ ...opts, store, maxStepsThisChunk: 7 });
  expect(first.paused).toBe(true);
  const snapshot = serializeAgentState({ result: first, store });
  const prior = deserializeAgentState(intake, JSON.parse(JSON.stringify(snapshot)));
  expect(prior.store.servedQuotes()).toEqual(store.servedQuotes());
  store = prior.store;
  const result = await resume(opts, prior);
  expect(result.error).toBeUndefined();
  expect(result.memo?.answer_blocks?.[0].text).toBe("סיום בדיקה");
  expect(result.policy.steps).toBe(turns.length);
  expect(result.stats).toMatchObject({ targeted_rereads: 18, targeted_rereads_new_quote: 16,
    targeted_rereads_no_new_quote: 2, local_corpus_acquisitions: 2, pin_updates: 1 });
  expect(store.all().map(s => s.extracted_text)).toEqual(documents.map(d => d.content));
  expect(store.servedQuotes()).toHaveLength(18);
  if (variant === "d7") {
    expect(result.stats.d7_bundled_pins ?? 0).toBe(pinMode === "inline" ? 1 : 0);
    expect(result.stats.d7_repeat_quotes).toBe(2);
    expect(result.stats.d7_catalog_chars).toBeGreaterThan(0);
    expect(result.stats.d7_history_chars).toBeGreaterThan(0);
  }
  return { totals, quotes: store.servedQuotes() };
}

// The model script, acquired sources and workload are held fixed within each pair.
// Character and byte counts are neither provider token counts nor a latency estimate.
it("compares D5 with D4 Fast on matched single and paired reads through a restart", async () => {
  for (const grouped of [false, true]) {
    const base = await replay("d4_fast", grouped);
    const d5 = await replay("d5", grouped);
    expect(d5.quotes).toEqual(base.quotes);
    expect(d5.totals.steps).toBe(base.totals.steps);
    console.info("Offline serialized input + tools", { grouped, d4_fast: base.totals, d5: d5.totals });
    expect(d5.totals.wireChars).toBeLessThan(base.totals.wireChars);
    expect(d5.totals.wireBytes).toBeLessThan(base.totals.wireBytes);
  }
});

it("shows all five fresh D5 readings to the next model call even across a checkpoint", async () => {
  const question = "השווה את חמש ההוראות במסמך הניסוי.";
  const intake: Intake = {
    run_id: "large-turn", ...ORDINARY_RESEARCH_SETTINGS, output_mode: "answer", agent_authored_answer: true,
    question, normalized_question: question, attachment_text: null, research_variant: "d5",
    docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
  };
  const store = new EvidenceStore();
  await store.append({ title: documents[0].title, extracted_text: documents[0].content,
    origin: "web", url: "https://example.org/fixture", is_actual_document: true, fetch_status: "ok" });
  const opts = { intake, admin, model: intake.agent_model!, usage: newUsageLedger() };
  const reads = ["2", "3", "4", "5", "6"].map(locator => call("read" + locator, "fetch", {
    source_id: "S1", want: "relevant_section", locator,
  }));
  vi.mocked(chat).mockResolvedValueOnce({ ...response, tool_calls: reads });
  const first = await runResearchAgent({ ...opts, store, maxStepsThisChunk: 1 });
  expect(first.paused).toBe(true);
  const snapshot = serializeAgentState({ result: first, store });
  const prior = deserializeAgentState(intake, JSON.parse(JSON.stringify(snapshot)));
  const quotes = prior.store.servedQuotes();
  expect(quotes).toHaveLength(5);
  vi.mocked(chat).mockImplementationOnce(async ({ messages }) => {
    const replies = messages.filter(m => m.role === "tool");
    expect(replies.map(r => r.tool_call_id)).toEqual(reads.map(c => c.id));
    for (const [i, reply] of replies.entries()) {
      expect(JSON.parse(reply.content)).toMatchObject({
        section_found: true, section_requested: String(i + 2), source_id: "S1",
        exact_source_text: [{ quote_id: quotes[i].quote_id, text: quotes[i].text }],
      });
    }
    return { ...response, tool_calls: [submit] };
  });
  const result = await resume(opts, prior);
  expect(result.error).toBeUndefined();
  expect(result.memo?.answer_blocks?.[0].text).toBe("סיום בדיקה");
  expect(result.stats.targeted_rereads).toBe(5);
  expect(prior.store.servedQuotes()).toEqual(quotes);
  expect(chat).toHaveBeenCalledTimes(2);
});

// Split the request-size effect of projection alone from the optional choice
// to attach the same selection to the next read. No real provider is called.
it.each([false, true])("compares D7 vs D6 with identical evidence after a restart, grouped=%s", async grouped => {
  const control = await replay("d6", grouped);
  const plain = await replay("d7", grouped);
  // D6 also supports a separate pin tool in a mixed turn. Compare against
  // that strategy too, so a change of author behavior is not a version gain.
  const sibling = await replay("d6", grouped, "sibling");
  const combined = await replay("d7", grouped, "inline");
  console.info("D7 fixture bytes", JSON.stringify({ grouped, d6: control.totals, sibling: sibling.totals, plain: plain.totals, combined: combined.totals }));
  for (const arm of [plain, combined]) {
    expect(arm.quotes).toEqual(control.quotes);
    expect(arm.totals.wireBytes).toBeLessThan(control.totals.wireBytes);
  }
  expect(sibling.quotes).toEqual(combined.quotes);
  expect(combined.totals.steps).toBe(sibling.totals.steps);
  expect(combined.totals.wireBytes).toBeLessThan(sibling.totals.wireBytes);
  expect(plain.totals.steps).toEqual(control.totals.steps);
  expect(combined.totals.steps).toEqual(control.totals.steps - 1);
  expect(combined.totals.wireBytes).toBeLessThan(plain.totals.wireBytes);
});

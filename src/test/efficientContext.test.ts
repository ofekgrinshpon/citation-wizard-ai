// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildResearchStateMessage, compactAgentMessages, CONTEXT } from "../../supabase/functions/legal-research-v2/agent/contextWindow";
import { AGENT_AUTHORED_ANSWER_ADDENDUM, AGENT_SYSTEM_PROMPT, buildAgentUserMessage } from "../../supabase/functions/legal-research-v2/agent/prompt";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { resolveMemoQuoteRefs } from "../../supabase/functions/legal-research-v2/evidence/quoteResolution";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger";
import { clampFetchOutput, serveExactText } from "../../supabase/functions/legal-research-v2/tools/fetch";
import type { ChatMessage } from "../../supabase/functions/legal-research-v2/shared/model";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types";

const question = "בחן את תקופת ההודעה לפי פסיקה והבחן בין הכלל לבין החריג.";
function setup() {
  const intake = { normalized_question: question, question, docket_obligations: [], statute_obligations: [],
    budgets: DEFAULT_BUDGETS, agent_authored_answer: true } as unknown as Intake;
  return { intake, store: new EvidenceStore(), policy: new StopPolicy(intake.budgets), ledger: new AcquisitionLedger() };
}
const tool = (data: unknown, id = "t"): ChatMessage => ({
  role: "tool", tool_call_id: id, content: JSON.stringify(data), digest: "fetch S1",
});
const rule = "הצדדים הסכימו כי הודעה בכתב תימסר שלושים ימים מראש בכפוף להוראות הנספח.";
const exception = "למרות האמור, בשנה הראשונה תימסר הודעה ארבעה עשר ימים מראש בלבד.";

describe("research evidence visible once per input", () => {
  it("preserves all eight literal excerpts, call order, IDs and limitations in a four-read fixture", async () => {
    const state = setup();
    const history: ChatMessage[] = [
      { role: "system", content: AGENT_SYSTEM_PROMPT + AGENT_AUTHORED_ANSWER_ADDENDUM },
      { role: "user", content: buildAgentUserMessage(state.intake) },
    ];
    for (let n = 1; n <= 4; n++) {
      const title = "פסק דין לדוגמה " + n;
      const paragraphs = [rule, exception].map((clause, i) =>
        `פסקה ${n}.${i}. ${clause} ` + "לשם כך עיין בית המשפט במסמכים שצורפו ובתנאים שנקבעו בין הצדדים במועד הכריתה. ".repeat(7).trim());
      const { source_id } = await state.store.append({
        title, origin: "web", is_actual_document: true, fetch_status: "ok", extracted_text: paragraphs.join("\n"),
      });
      const result = clampFetchOutput({ ok: true, source_id, title, is_actual_document: true,
        ...serveExactText(state.store, source_id, paragraphs, "הודעה מוקדמת"),
        instruction: "זהו מקרה להשוואה בלבד", expected_identity_conflict: "different_party",
      });
      const id = "read" + n;
      history.push({ role: "assistant", content: "", replay_seq: ["c:" + id],
        tool_calls: [{ id, type: "function", function: { name: "fetch", arguments: JSON.stringify({ result_id: "R" + n }) } }] },
      tool(result, id));
    }
    const before = JSON.stringify(history);
    const compact = compactAgentMessages(history);
    const originalState = buildResearchStateMessage(state);
    let savings = 0;
    const afterState = buildResearchStateMessage({ ...state, visibleMessages: compact.messages, onSavings: n => { savings += n; } });
    expect(originalState.length - afterState.length).toBe(savings);
    expect(JSON.stringify(history)).toBe(before);
    const beforeChars = history.reduce((sum, m) => sum + m.content.length, originalState.length);
    const afterChars = compact.messages.reduce((sum, m) => sum + m.content.length, afterState.length);
    expect(beforeChars - afterChars).toBe(compact.chars_saved + savings);
    expect(beforeChars - afterChars).toBeGreaterThan(7500);
    expect(compactAgentMessages(compact.messages).chars_saved).toBe(0);
    const seen = compact.messages.flatMap((msg, i) => {
      if (msg.role !== "tool") { expect(msg).toEqual(history[i]); return []; }
      const original = JSON.parse(history[i].content);
      expect(original.windows).toEqual(original.exact_source_text.map((q: { text: string }) => q.text));
      delete original.windows;
      expect(msg).toEqual({ ...history[i], content: JSON.stringify(original) });
      return original.exact_source_text;
    });
    expect(seen).toHaveLength(8);
    const claims = state.store.servedQuotes().map(q => {
      expect(afterState).toContain(q.quote_id);
      expect(seen).toContainEqual({ quote_id: q.quote_id, text: q.text });
      return { claim_id: q.quote_id, proposition: "דוגמה", importance: "core" as const, evidence: [
        { source_id: q.source_id, quote_id: q.quote_id, quoted_span: "", reason: "תנאי" },
      ] };
    });
    const resolved = resolveMemoQuoteRefs({ claims, issue_summary: "", unresolved_questions: [], research_complete: false }, state.store);
    expect(resolved.memo!.claims.map(c => c.evidence[0].quoted_span)).toEqual(state.store.servedQuotes().map(q => q.text));
  });

  it("restores literals after the tool falls out of view and the checkpoint is reloaded", () => {
    const state = setup();
    const [q] = state.store.serveQuotes("S1", [exception.repeat(5)], "החריג");
    const read = tool({ ok: true, source_id: "S1", exact_source_text: [q] });
    expect(buildResearchStateMessage({ ...state, visibleMessages: [read] })).not.toContain(exception);
    const more = Array.from({ length: CONTEXT.KEEP_RECENT_TOOL_MESSAGES }, (_, n) => tool({ result_id: "R" + n }, "t" + n));
    const visibleMessages = compactAgentMessages([read, ...more]).messages;
    expect(visibleMessages[0].content).toBe(read.digest);
    const store = EvidenceStore.fromJSON(JSON.parse(JSON.stringify(state.store.toJSON())));
    expect(buildResearchStateMessage({ ...state, store, visibleMessages })).toContain(q.text);
    const protectedInput = { ...state, intake: { ...state.intake, agent_direct_provider: { provider: "anthropic" } } as Intake };
    expect(buildResearchStateMessage({ ...protectedInput, visibleMessages: [read] })).toBe(buildResearchStateMessage(protectedInput));
  });

  it("never treats a partial, mismatched, failed or untrusted message as equivalent evidence", () => {
    const state = setup();
    const [q] = state.store.serveQuotes("S1", [exception]);
    const payload = { ok: true, source_id: "S1", windows: [exception], exact_source_text: [{quote_id: q.quote_id, text: exception}] };
    const exact = tool(payload);
    for (const sample of [
      tool({ ...payload, ok: false }), tool({ ...payload, source_id: "S2" }),
      tool({ ...payload, exact_source_text: [{ quote_id: q.quote_id, text: exception.slice(1) }] }),
      tool({ ...payload, exact_source_text: [{ quote_id: "S2-q1", text: exception }] }),
      { ...exact, content: exact.content.slice(0, -1) }, { ...exact, role: "user" as const },
    ]) {
      const visibleMessages = compactAgentMessages([sample]).messages;
      expect(visibleMessages).toEqual([sample]);
      expect(buildResearchStateMessage({ ...state, visibleMessages })).toContain(exception);
    }
    const unique = tool({ ...payload, windows: [rule, exception] });
    expect(compactAgentMessages([unique]).messages).toEqual([unique]);
  });

  it("uses only exact document windows with valid page-relative offsets and preserves unseen previews", () => {
    const state = setup();
    const [old] = state.store.serveQuotes("S1", [rule]);
    state.store.serveQuotes("S2", Array.from({ length: 6 }, (_, n) => n + rule.repeat(3)));
    const [q] = state.store.serveQuotes("S1", [exception]);
    const doc = (start: number) => tool({ source_id: "S1", private_data: true, truncated: true, unavailable: [5],
      units: [{ unit: 17, offset: 11, text: "..." + exception, quote_windows: [{ offset: start, end: 14 + exception.length, quote_id: q.quote_id }] }],
    });
    const visibleMessages = compactAgentMessages([doc(14)]).messages;
    expect(visibleMessages).toEqual([doc(14)]);
    const text = buildResearchStateMessage({ ...state, visibleMessages });
    expect(text).not.toContain(exception);
    expect(text).toContain(old.quote_id + ' | "' + rule);
    expect(buildResearchStateMessage({ ...state, visibleMessages: [doc(11)] })).toContain(exception);
  });
});

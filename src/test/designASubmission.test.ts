import { describe, expect, it } from "vitest";
import {
  DESIGN_A_WRITING_GUIDANCE, designASubmissionSpec, expandDesignASubmission,
} from "../../supabase/functions/legal-research-v2/agent/designASubmission.ts";
import { d4SubmissionSpec } from "../../supabase/functions/legal-research-v2/agent/d4Context.ts";
import { AGENT_ANSWER_MEMO_TOOL } from "../../supabase/functions/legal-research-v2/agent/prompt.ts";
import { AGENT_ANSWER_LIMITS } from "../../supabase/functions/legal-research-v2/drafting/draft.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { resolveMemoQuoteRefs } from "../../supabase/functions/legal-research-v2/evidence/quoteResolution.ts";
import { createSpanMatcher } from "../../supabase/functions/legal-research-v2/verification/spanMatch.ts";
import type { ResearchMemo } from "../../supabase/functions/legal-research-v2/types.ts";

const rule = "בקשה לשינוי שהוגשה באיחור טעונה הנמקה בכתב, אלא אם ניתן פטור מראש.";
const exception = "אפשר לבקש פטור רק אם צורפו מסמכים המבססים את הצורך בדחייה.";
const fact = "הבקשה הוגשה אחרי המועד";
const question = fact + ". האם נדרש נימוק? המועד נקבע בתקנון.";
const base = { issue_summary: "הנמקה", research_complete: true, unresolved_questions: [] };
const block = { type: "paragraph", text: "  " + rule + " [17]\n" };
const binding = { quote_ids: ["S1-q1"], claim_id: "R1", current_state_claim: true };
const submitted = { ...base, answer_blocks: [{ ...block, bindings: [binding] }] };

async function fixture() {
  const store = new EvidenceStore();
  for (const source of ["web", "corpus", "user_document"]) {
    await store.append({ origin: source, title: "מסמך ניסוי", fetch_status: "ok", is_actual_document: true,
      extracted_text: [rule, exception, "רקע למסמך הבדיקה. ".repeat(30)].join("\n") });
  }
  store.serveQuotes("S1", [rule]);
  store.serveQuotes("S2", [exception]);
  store.serveQuotes("S3", [rule]);
  return store;
}

describe("Design A single-copy submission", () => {
  it("keeps the existing tool name and the D6 schema intact", () => {
    const before = structuredClone(AGENT_ANSWER_MEMO_TOOL);
    const next = designASubmissionSpec();
    expect(next.name).toBe(AGENT_ANSWER_MEMO_TOOL.name);
    expect(next.parameters).toMatchObject({ properties: { answer_blocks: {
      items: { properties: { bindings: { items: { properties: {
        quote_ids: { type: "array" }, spans: { items: { required: ["source_id", "quoted_span"] } },
      } } } } },
    } } });
    expect(next.parameters.required).not.toContain("claims");
    expect(JSON.stringify(d4SubmissionSpec(AGENT_ANSWER_MEMO_TOOL))).not.toContain("bindings");
    expect(AGENT_ANSWER_MEMO_TOOL).toEqual(before);
    expect(DESIGN_A_WRITING_GUIDANCE).toContain("question_excerpts");
  });

  it("uses exactly the submitted text for one rule and resolves the same public quote after restoration", async () => {
    const store = await fixture();
    const prior = structuredClone(store.toJSON());
    const raw = structuredClone(submitted);
    const expanded = expandDesignASubmission(raw, store, question);
    expect(expanded).toEqual({ ...base, answer_blocks: [{ ...block, claim_ids: ["R1"] }],
      claims: [{ claim_id: "R1", importance: "core", current_state_claim: true, proposition: block.text,
        evidence: [{ source_id: "S1", quote_id: "S1-q1", reason: "" }] }] });
    const resolved = resolveMemoQuoteRefs(expanded as unknown as ResearchMemo, store);
    expect(resolved.stats.memo_evidence_resolved_from_quote_id).toBe(1);
    expect(resolved.memo?.claims[0].evidence[0].quoted_span).toBe(rule);
    expect(expandDesignASubmission(raw, EvidenceStore.fromJSON(prior), question)).toEqual(expanded);
    expect(store.toJSON()).toEqual(prior);
    expect(raw).toEqual(submitted);
    expect(JSON.stringify(raw).length).toBeLessThan(JSON.stringify(expanded).length);
  });

  it("keeps separate propositions, forward references, facts and caveats without making an inference into evidence", async () => {
    const store = await fixture();
    const analysis = { type: "paragraph", purpose: "analysis", text: "אם לא ניתן פטור מראש, האיחור יחייב הנמקה.",
      claim_ids: ["R1", "R2"], question_excerpts: [fact] };
    const mixed = { type: "list_item", text: rule + " " + exception, bindings: [
      { ...binding, proposition: rule },
      { claim_id: "R2", proposition: exception, quote_ids: ["S2-q2"], importance: "supporting" },
    ] };
    const gap = { type: "paragraph", text: "לא צוין אם ניתן פטור מראש." };
    const raw = { ...base, research_complete: false, unresolved_questions: ["האם ניתן פטור?"],
      answer_blocks: [analysis, mixed, gap] };
    expect(expandDesignASubmission(raw, store, question)).toEqual({
      ...raw, answer_blocks: [analysis, { type: mixed.type, text: mixed.text, claim_ids: ["R1", "R2"] },
        { ...gap, claim_ids: [] }],
      claims: [
        { claim_id: "R1", importance: "core", current_state_claim: true, proposition: rule,
          evidence: [{ source_id: "S1", quote_id: "S1-q1", reason: "" }] },
        { claim_id: "R2", importance: "supporting", proposition: exception,
          evidence: [{ source_id: "S2", quote_id: "S2-q2", reason: "" }] },
      ],
    });
  });

  it("generates stable claim IDs and keeps all contributing excerpts in order", async () => {
    const store = await fixture();
    const raw = { ...base, answer_blocks: [{ type: "heading", text: "הכלל" },
      { ...block, bindings: [{ quote_ids: ["S2-q2", "S1-q1"] }] }] };
    expect(expandDesignASubmission(raw, store, question)).toMatchObject({
      claims: [{ claim_id: "B2.1", evidence: [{ source_id: "S2" }, { source_id: "S1" }] }],
      answer_blocks: [{ claim_ids: [] }, { claim_ids: ["B2.1"] }],
    });
  });

  it("keeps legacy spans available for normal verification but refuses contradictory pointers", async () => {
    const store = await fixture();
    const evidence = { source_id: "S1", quoted_span: rule, reason: "לשון הכלל" };
    const claim = { claim_id: "C1", importance: "core", proposition: rule, evidence: [evidence] };
    const raw = { ...base, claims: [claim], answer_blocks: [{ ...block, claim_ids: ["C1"] }] };
    expect(expandDesignASubmission(raw, store, question)).toEqual(raw);
    for (const bad of [{ quote_id: "S1-q1", quoted_span: exception }, { quote_id: "S2-q2" },
      { quote_id: "S1-q77" }, { quoted_span: "" }, { quoted_span: 42 }, { source_id: "S3" },
      { source_id: "S99" }, { reason: [] }, { locator: 7 }, { support: "supports" }]) {
      expect(expandDesignASubmission({ ...raw, claims: [{ ...claim, evidence: [{ ...evidence, ...bad }] }] },
        store, question)).toBeNull();
    }
    for (const bad of [null, [claim, claim], [{ ...claim, evidence: [] }], [{ ...claim, evidence: [null] }],
      [{ ...claim, proposition: " " }], [{ ...claim, importance: "top" }], [{ ...claim, claim_id: "C9" }]]) {
      expect(expandDesignASubmission({ ...raw, claims: bad }, store, question)).toBeNull();
    }
  });

  it("advertises direct spans and passes the exact literal on to the same independent matcher", async () => {
    const store = await fixture();
    const literal = { source_id: "S1", quoted_span: exception };
    const raw = (spans: unknown[]) => ({ ...base, answer_blocks: [
      { type: "paragraph", text: exception, bindings: [{ spans }] },
    ] });
    expect(store.servedQuotes("S1").some(q => q.text === exception)).toBe(false);
    const match = createSpanMatcher();
    for (const quoted_span of [exception, "לא פורסמה כל הנחיה הקשורה להנמקת בקשה שהוגשה באיחור."]) {
      const out = expandDesignASubmission(raw([{ ...literal, quoted_span }]), store, question) as unknown as ResearchMemo;
      const ev = resolveMemoQuoteRefs(out, store).memo!.claims[0].evidence[0];
      expect(ev).toEqual({ source_id: "S1", quoted_span, reason: "" });
      expect(match(store.get("S1")!.extracted_text, ev.quoted_span!).matched).toBe(quoted_span === exception);
    }
    for (const bad of [{ source_id: "S3" }, { source_id: "S8" }, { quoted_span: "" }, { quote_id: "S1-q1" }]) {
      expect(expandDesignASubmission(raw([literal, { ...literal, ...bad }]), store, question)).toBeNull();
    }
  });

  it("rejects an evicted, private, mismatched, repeated or malformed reference without dropping only the bad member", async () => {
    const store = await fixture();
    const payload = (quote_ids: unknown) => ({ ...base, answer_blocks: [{ ...block, bindings: [{ quote_ids }] }] });
    for (const bad of ["S2-q1", "S3-q3", "S1-q1", "S1-q42", " S1-q1", 3, null]) {
      expect(expandDesignASubmission(payload(["S1-q1", bad]), store, question)).toBeNull();
    }
    store.serveQuotes("S1", Array.from({ length: 30 }, (_, i) => rule + i));
    expect(store.quote("S1-q1")).toBeNull();
    expect(expandDesignASubmission(submitted, store, question)).toBeNull();
  });

  it("fails closed on broken links, ambiguous claims, false premises, unsupported analysis and clipping", async () => {
    const store = await fixture();
    const { MAX_BLOCK_CHARS, MAX_BLOCKS, MAX_CLAIM_REFS } = AGENT_ANSWER_LIMITS;
    const invalid = [
      { bindings: [binding, { ...binding, claim_id: "R2" }] },
      { bindings: [{ ...binding, proposition: rule }, { ...binding, proposition: exception }] },
      { bindings: [{ ...binding, current_state_claim: "false" }] },
      { bindings: [{ ...binding, quote_ids: [] }] },
      { bindings: [{ ...binding, proposition: "" }] }, { bindings: [{ ...binding, verified: true }] },
      { bindings: [binding], purpose: "analysis" }, { purpose: "analysis" },
      { claim_ids: ["R9"] }, { claim_ids: ["R1", "R1"] }, { bindings: [binding], claim_ids: ["R1"] },
      { claim_ids: Array.from({ length: MAX_CLAIM_REFS + 1 }, (_, i) => String(i)) },
      { question_excerpts: ["המועד"] }, { question_excerpts: ["ניתן פטור"] }, { question_excerpts: [fact, fact] },
      { question_excerpts: [fact], bindings: [binding] }, { question_excerpts: null },
      { text: "x".repeat(MAX_BLOCK_CHARS + 1) }, { text: "" }, { type: "heading", bindings: [binding] },
      { bindings: [] }, { claim_ids: [] }, { type: "heading" },
      { type: "unexpected" }, { purpose: "legal" }, { bindings: null },
    ];
    for (const bad of invalid) {
      expect(expandDesignASubmission({ ...base, answer_blocks: [{ ...block, ...bad }] }, store, question)).toBeNull();
    }
    for (const bad of [null, {}, { ...submitted, claims: null }, { ...submitted, research_complete: 1 },
      { ...submitted, answer_blocks: [] }, { ...submitted, answer_blocks: Array(MAX_BLOCKS + 1).fill(block) }]) {
      expect(expandDesignASubmission(bad, store, question)).toBeNull();
    }
  });
});

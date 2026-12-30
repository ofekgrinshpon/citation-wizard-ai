import { describe, expect, it } from "vitest";
import { buildResearchStateMessage } from "../../supabase/functions/legal-research-v2/agent/contextWindow.ts";
import { autonomousResearch, autonomySpec } from "../../supabase/functions/legal-research-v2/agent/autonomy.ts";
import { AGENT_SYSTEM_PROMPT, researchSystemPrompt } from "../../supabase/functions/legal-research-v2/agent/prompt.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { resolveMemoQuoteRefs } from "../../supabase/functions/legal-research-v2/evidence/quoteResolution.ts";
import { QUOTE_LIMITS } from "../../supabase/functions/legal-research-v2/evidence/quotable.ts";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

const intake: Intake = {
  research_variant: "d3", agent_authored_answer: true, output_mode: "answer",
  run_id: "fixture", question: "שאלת בדיקה", normalized_question: "שאלת בדיקה", attachment_text: null,
  docket_obligations: [], statute_obligations: [], budgets: { ...DEFAULT_BUDGETS },
};

async function evidence() {
  const store = new EvidenceStore();
  const excerpts = Array.from({ length: 60 }, (_, i) => "קטע סינתטי מתועד בעל תוכן מובחן שמיועד לבדיקה מקומית בלבד מספר " + i);
  const source = await store.append({ origin: "web", title: "בדיקה", fetch_status: "ok",
    extracted_text: excerpts.join("\n"), is_actual_document: true });
  const add = (from: number, to: number) => store.serveQuotes(source.source_id, excerpts.slice(from, to));
  return { store, excerpts, add, ids: add(0, 5).map(q => q.quote_id) };
}

describe("D3 selective evidence retention", () => {
  it("retains chosen evidence across eviction, compaction and resume in the original space", async () => {
    const { store, add, ids, excerpts } = await evidence();
    const keep = ids.slice(0, 4);
    const control = EvidenceStore.fromJSON(structuredClone(store.toJSON()));
    expect(store.pinQuotes(keep)).toBe(true);
    expect(store.quoteRevision).toBe(5);
    add(5, 55);
    control.serveQuotes("S1", excerpts.slice(5, 55));
    expect(control.quote(ids[0])).toBeNull();
    expect(store.quote(ids[4])).toBeNull();
    const restored = EvidenceStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(restored.pinnedQuoteIds()).toEqual(keep);
    expect(restored.servedQuotes()).toHaveLength(QUOTE_LIMITS.MAX_KEPT);
    expect(restored.quoteRevision).toBe(control.quoteRevision);
    const state = buildResearchStateMessage({ intake, store: restored, ledger: new AcquisitionLedger(),
      policy: new StopPolicy(intake.budgets), directive: "unexpected-steering" });
    expect(state).not.toContain("unexpected-steering");
    expect(state).toContain("raw_web_search");
    const literals = Array.from(state.matchAll(/\[(S\d+-q\d+)\]/g), m => m[1]);
    expect(literals).toEqual([...keep, "S1-q54", "S1-q55"]);
    expect(restored.pinQuotes([])).toBe(true);
    restored.serveQuotes("S1", excerpts.slice(55));
    expect(restored.quote(ids[0])).toBeNull();
    expect(restored.toJSON()).not.toHaveProperty("pinned_quote_ids");
  });

  it("rejects invalid or private selections as a unit and preserves source binding", async () => {
    const { store, ids, excerpts } = await evidence();
    const source = await store.append({ origin: "user_document", title: "private", fetch_status: "ok",
      extracted_text: excerpts[0], is_actual_document: true });
    const [doc] = store.serveQuotes(source.source_id, [excerpts[0]]);
    expect(store.pinQuotes([ids[0]])).toBe(true);
    for (const invalid of [[ids[1], "S1-q999"], ids, [doc.quote_id], [ids[1], ids[1]], "S1-q1", [null]]) {
      expect(store.pinQuotes(invalid)).toBe(false);
      expect(store.pinnedQuoteIds()).toEqual([ids[0]]);
    }
    const { stats, memo } = resolveMemoQuoteRefs({
      issue_summary: "test", research_complete: false, unresolved_questions: [],
      claims: [{ claim_id: "C1", proposition: "test", importance: "core",
        evidence: ["S1", "S2"].map(source_id => ({ source_id, quote_id: ids[0], reason: "test" })) }],
    }, store);
    expect(stats.quote_source_mismatch).toBe(1);
    expect(memo?.claims[0].evidence).toHaveLength(1);
    expect(memo?.claims[0].evidence[0].quoted_span).toBe(excerpts[0]);
  });

  it("respects a narrower correction window when reporting available research turns", () => {
    const options = { intake, store: new EvidenceStore(), ledger: new AcquisitionLedger(),
      policy: new StopPolicy(intake.budgets) };
    expect(buildResearchStateMessage({ ...options, correctionResearchTurns: 1 })).toContain("צעדי מחקר 1,");
    const last = buildResearchStateMessage({ ...options, correctionResearchTurns: 0 });
    expect(last).toContain("צעדי מחקר 0,");
    expect(last).toContain("נותרה הגשה או אישור בלבד.");
  });

  it("keeps the regular prompt and tool schema isolated from experimental changes", () => {
    expect(researchSystemPrompt(intake)).toContain("pin_quotes");
    expect(researchSystemPrompt({ ...intake, research_variant: "control" })).toBe(AGENT_SYSTEM_PROMPT);
    for (const changes of [{ attachment_text: "private" }, { agent_authored_answer: false },
      { output_mode: "sources" as const }, { agent_transport: "openai_direct" as const }]) {
      expect(autonomousResearch({ ...intake, ...changes })).toBe(false);
    }
    const fetch = { name: "fetch", description: "fixture", parameters: { properties: { query: {} } } };
    expect(autonomySpec(fetch).parameters.properties).toHaveProperty("recover_same_work");
    expect(fetch.parameters.properties).toEqual({ query: {} });
  });
});

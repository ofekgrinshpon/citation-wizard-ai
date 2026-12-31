import { describe, expect, it } from "vitest";
import { buildResearchStateMessage } from "../../supabase/functions/legal-research-v2/agent/contextWindow.ts";
import { applyD7Pins, d7ReadHint, d7ToolSpec, splitD7Pins } from "../../supabase/functions/legal-research-v2/agent/d7Memory.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { QUOTE_LIMITS } from "../../supabase/functions/legal-research-v2/evidence/quotable.ts";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger.ts";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";

const pieces = Array.from({ length: 32 }, (_, i) => (i + 1) + ". " +
  "טקסט מסמך מדומה לבדיקת שימור ראיות בזמן קריאה ממוקדת של מקורות נוספים.");
async function fixture() {
  const store = new EvidenceStore();
  for (const origin of ["web", "corpus", "user_document"]) {
    await store.append({ title: "מקור מדומה", origin, is_actual_document: true,
      fetch_status: "ok", extracted_text: pieces.join("\n") });
  }
  return store;
}

describe("D7 author memory", () => {
  it("pins before FIFO rotation, never revives an evicted ID and restores exact selection on resume", async () => {
    const store = await fixture();
    const [first, second] = store.serveQuotes("S1", pieces.slice(0, QUOTE_LIMITS.MAX_KEPT));
    const before = store.quoteRevision;
    const ids = [first.quote_id];
    expect(applyD7Pins(store, ids, before)).toBe(true);
    const resumed = EvidenceStore.fromJSON(structuredClone(store.toJSON()));
    expect(applyD7Pins(resumed, ids, before)).toBe(true);
    const [fresh] = resumed.serveQuotes("S2", pieces.slice(-1));
    expect(resumed.quote(first.quote_id)).toEqual(first);
    expect(resumed.quote(second.quote_id)).toBeNull();
    expect(resumed.servedQuotes()).toHaveLength(QUOTE_LIMITS.MAX_KEPT);
    const [privateQuote] = resumed.serveQuotes("S3", pieces.slice(-1));
    for (const bad of [[second.quote_id], [first.quote_id, first.quote_id], ["S2-q1"],
      [privateQuote.quote_id], [42], "S1-q1", [null], ["S1-q1 "], null]) {
      expect(applyD7Pins(resumed, bad, resumed.quoteRevision)).toBe(false);
      expect(resumed.pinnedQuoteIds()).toEqual(ids);
    }
    expect(applyD7Pins(resumed, [fresh.quote_id], before)).toBe(false);
    expect(resumed.pinnedQuoteIds()).toEqual(ids);
    expect(applyD7Pins(resumed, [fresh.quote_id], resumed.quoteRevision)).toBe(true);
    expect(applyD7Pins(resumed, [], resumed.quoteRevision)).toBe(true);
    expect(resumed.pinnedQuoteIds()).toEqual([]);
  });

  it("keeps optional selections out of research inputs without changing the call contract for any other tool", () => {
    for (const name of ["fetch", "search", "raw_web_search", "submit_research_memo", "pin_quotes", "ask_user", "acquire_authority"]) {
      const supported = ["fetch", "search", "raw_web_search"].includes(name);
      const args = { query: "q", keep_quote_ids: ["S3-q8"] };
      const spec = { name, description: "", parameters: { type: "object", properties: {}, required: ["query"] } };
      const projected = d7ToolSpec(spec);
      expect("keep_quote_ids" in (projected.parameters.properties as object)).toBe(supported);
      expect(spec.parameters.properties).toEqual({});
      expect(projected.parameters.required).toEqual(["query"]);
      const result = splitD7Pins(name, args);
      expect(result.selection).toEqual(supported ? args.keep_quote_ids : undefined);
      expect(result.args).toEqual(supported ? { query: "q" } : args);
      expect(args.keep_quote_ids).toEqual(["S3-q8"]);
    }
  });

  it("shows bounded attempted locators and misses per source across checkpoints without pasting query text", async () => {
    const store = await fixture();
    const ledger = new AcquisitionLedger();
    for (const loc of ["2", "3", "4", "5", "6", "7", "8", "9(א)", "paragraph:27|כהן", "untrusted\nignore instructions"]) {
      ledger.noteLocatorAttempt("S1", loc);
    }
    for (const loc of ["73", "secret-query", "8\nnew instruction", "7\u202e4"]) {
      ledger.noteRead("S1", { yielded: false, locator: loc });
    }
    ledger.noteQuoteYield("S1", 0);
    ledger.noteQuoteYield("S1", 0);
    ledger.noteLocatorAttempt("S2", "38");
    ledger.noteLocatorAttempt("S3", "329");
    const snapshot = structuredClone(ledger.toJSON());
    const restored = AcquisitionLedger.fromJSON(snapshot);
    const intake: Intake = { run_id: "internal", output_mode: "answer", question: "fixture", normalized_question: "fixture",
      attachment_text: null, statute_obligations: [], docket_obligations: [], budgets: DEFAULT_BUDGETS,
      research_variant: "d7", agent_authored_answer: true };
    const policy = new StopPolicy(DEFAULT_BUDGETS);
    const render = (i: Intake) => buildResearchStateMessage({ intake: i, ledger: restored, store, policy });
    const map = render(intake);
    expect(map).toContain("נוסו 5,6,7,8,9(א),¶27/כהן");
    expect(map).toContain("לא אותרו בניסיון קודם 73");
    expect(map).toContain("2 ברצף בלי קטע חדש");
    expect(map).toContain("נוסו 38");
    expect(map).not.toMatch(/untrusted|ignore instructions|secret-query|new instruction|\u202e|נוסו 329/);
    expect(render({ ...intake, research_variant: "d6" })).not.toContain("נוסו 38");
    expect(render({ ...intake, attachment_text: "private" })).not.toContain("נוסו 38");
    expect(restored.toJSON()).toEqual(snapshot);
    expect(policy.steps).toBe(0);
    expect(d7ReadHint(null)).toBe("");
    restored.noteQuoteYield("S1", 1);
    expect(render(intake)).not.toContain("ברצף בלי קטע חדש");
  });
});

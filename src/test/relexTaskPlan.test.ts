import { describe, it, expect } from "vitest";
import { parseTurn, checkRequirements, plannerEnabled, planBrief } from "../../supabase/functions/legal-research-v2/beta/taskPlan.ts";
import { planTurn, performEdit, unmetRequirements } from "../../supabase/functions/legal-research-v2/beta/plannedTurn.ts";
import { toBetaResult, isDelivered } from "../../supabase/functions/legal-research-v2/beta/job.ts";
import { newUsageLedger, type chat } from "../../supabase/functions/legal-research-v2/shared/model.ts";

const base = {
  intent: "perform", kind: "answer", external_search: true, document_scope: "none",
  requirements: ["ניתוח", "חלופה"], jurisdictions: ["ישראל"],
};
const first = { storage_path: "owner/1.pdf", file_name: "חוזה.pdf", mime_type: "application/pdf" };
const next = { ...first, storage_path: "owner/2.pdf" };
const conv = { conversationId: "c", turnIndex: 3, context: null, triggerAttachments: [], previousAttachments: [next, first] };
const mock = (body: unknown) => (async () => ({
  ok: true, content: typeof body === "string" ? body : JSON.stringify(body),
  completion_tokens: 5, prompt_tokens: 20, finish_reason: "stop",
})) as unknown as typeof chat;

describe("legal task plan and delivery", () => {
  it("is server opt-in, never a global or substring match", () => {
    expect(plannerEnabled("id", " other, id ")).toBe(true);
    expect(plannerEnabled("id", "id2,*")).toBe(false);
    expect(plannerEnabled("id", undefined)).toBe(false);
  });
  it("separates a closed edit, sources only and a combined answer", async () => {
    const closed = await planTurn("קצר את המסמך. אל תחפש בחוץ", conv, [first], mock({ ...base, kind: "edit" }));
    expect(closed?.route.action).toBe("chat");
    const sources = await planTurn("רק מקורות", conv, [], mock({ ...base, kind: "sources" }));
    expect(sources?.turn.plan.kind).toBe("sources");
    const full = await planTurn("תשווה בין המקורות ותציע נוסח חלופי", conv, [], mock(base));
    expect(full?.route.action).toBe("research");
    expect(planBrief(full!.turn.plan)).toContain("חלופה");
  });
  it("rejects malformed plans without falling through to paid research", async () => {
    expect(await planTurn("בדוק את הנושא", conv, [], mock("not JSON"))).toBeNull();
    expect(parseTurn({ ...base, requirements: [] }, "בדוק", [], [])).toBeNull();
    expect(parseTurn({ ...base, prior_documents: [1, 1] }, "בדוק", [], [first])).toBeNull();
    expect(parseTurn({ ...base, prior_documents: [3] }, "בדוק", [], [first])).toBeNull();
  });
  it("resolves an earlier version without relying on a display name or model paths", () => {
    const p = parseTurn({ ...base, prior_documents: [2], attachments: [{ storage_path: "other" }] }, "בדוק את המקור", [], [next, first]);
    expect(p?.attachments).toEqual([first]);
    expect(p?.plan.document_scope).toBe("full");
  });
  it("asks for missing material and preserves an explicit restriction", () => {
    const q = parseTurn({ ...base, kind: "review", document_scope: "full" }, "בדוק את החוזה", [], []);
    expect(q?.action).toBe("clarify");
    expect(parseTurn(base, "לפי המסמך בלבד", [], [])?.action).toBe("clarify");
    expect(parseTurn(base, "אל תשתמש במקורות חיצוניים", [next], [])?.plan.external_search).toBe(false);
    const local = parseTurn(base, "חפש במאגר המקומי בלבד", [], []);
    expect(local?.plan.search_scope).toBe("corpus");
    expect(local?.plan.external_search).toBe(false);
    expect(local?.action).toBe("research");
  });
  it("keeps word count semantics and edits separate from reordering", () => {
    const plan = parseTurn({ ...base, kind: "paper", target_words: 3000, word_limit: "max",
      count_footnotes: true, edit_sections: [2, 4], order: [1, 2, 4, 3] }, "עד 3,000 מילים", [], [])!.plan;
    expect(plan.word_limit).toBe("max");
    expect(plan.count_footnotes).toBe(true);
    expect(plan.edit_sections).toEqual([2,4]);
    expect(plan.order).toEqual([1,2,4,3]);
    expect(parseTurn({ ...base, kind: "paper", order: [1,1] }, "סדר מחדש", [], [])).toBeNull();
  });
  it("never accepts unverifiable, duplicate or absent requirement assessments", async () => {
    const plan = parseTurn(base, "הצע חלופה", [], [])!.plan;
    const ok = { id: 1, covered: true, excerpt: "בסעיף" };
    const bad = { id: 2, covered: true, excerpt: "אינו מופיע" };
    expect(checkRequirements(plan, [ok, bad], "בסעיף")).toEqual(["חלופה"]);
    expect(checkRequirements(plan, [ok, ok], "בסעיף")).toEqual(plan.requirements);
    const result = await unmetRequirements(plan, "בדוק", "בסעיף", "mock", newUsageLedger(),
      mock({ checks: [ok, bad], additional_gap: true }));
    expect(result.length).toBe(2);
    expect(await unmetRequirements(plan, "בדוק", "", "mock", newUsageLedger(), mock({}))).toEqual(plan.requirements);
  });
  it("uses an edited response as the next input, asks before crossing into new research", async () => {
    let called = 0;
    const call: typeof chat = async args => {
      called++;
      expect(JSON.stringify(args.messages)).toContain("גרסה שנייה");
      return await mock("NEED_RESEARCH")(args);
    };
    const response = await performEdit({} as never, { question: "קצר שוב" } as never,
      { ...conv, previousEdit: { content: "גרסה שנייה" } }, call);
    expect(called).toBe(1);
    expect(response.content).toContain("מחקר משפטי");
  });
  it("keeps warnings on delivery without exposing private chapter state", () => {
    const result = toBetaResult({ run_id: "r", task_kind: "paper", completeness_status: "partial",
      answer_markdown: "חלק", gaps: ["עמוד חסר"], paper_snapshot: { owner: "private" },
      document_coverage: { complete: false }, academic: { kind: "paper", revision: 2 } });
    expect(result.gaps).toEqual(["עמוד חסר"]);
    expect(result.completeness_status).toBe("partial");
    expect(JSON.stringify(result).includes("private")).toBe(false);
    expect(isDelivered(result)).toBe(false);
    expect(isDelivered(toBetaResult({ output_mode: "sources", source_pack: { recommended: [{}] } }))).toBe(true);
  });
});

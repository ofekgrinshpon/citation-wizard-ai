import { describe, expect, it } from "vitest";
import { parseTurn, planBrief, requiresApplication } from "../../supabase/functions/legal-research-v2/beta/taskPlan";
import { assessDelivery } from "../../supabase/functions/legal-research-v2/beta/plannedTurn";
import { applyResearchBudget } from "../../supabase/functions/legal-research-v2/beta/researchBudget";
import { assessDocumentCoverage } from "../../supabase/functions/legal-research-v2/evidence/documentTools";
import { newUsageLedger, type chat } from "../../supabase/functions/legal-research-v2/shared/model";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types";

const file = { storage_path: "owner/test.pdf", file_name: "חוזה.pdf", mime_type: "application/pdf" };
const raw = { kind: "answer", intent: "perform", external_search: true, document_scope: "targeted",
  prior_documents: [1], requirements: ["פרט סיכון והצע תיקון"], target_words: 220, word_limit: "max" };
const review = "בחוזה הקודם שצירפתי, קרא את כל 20 העמודים ובדוק את הסדר ההודעה לפי פסיקה ישראלית. פרט סיכון אחד והצע נוסח חלופי לסעיף 8. עד 220 מילים.";
const mock = (report: unknown) => (async () => ({
  ok: true, finish_reason: "stop", content: JSON.stringify(report), prompt_tokens: 1, completion_tokens: 1,
})) as unknown as typeof chat;
const row = (id: number, ...paragraph_ids: number[]) => ({ id, paragraph_ids, covered: true });

describe("mixed document review", () => {
  it("binds the whole-document request and legal application to the selected file without changing the cap", () => {
    const turn = parseTurn(raw, review, [], [file])!;
    expect(turn.plan).toMatchObject({ kind: "review", document_scope: "full", apply_law_to_document: true,
      target_words: 220, word_limit: "max" });
    expect(turn.attachments).toEqual([file]);
    expect(planBrief(turn.plan)).toContain("יישום");
    const intake: Intake = { question: review, normalized_question: review, run_id: "offline", task_plan: turn.plan,
      attachments: turn.attachments, attachment_text: null, docket_obligations: [], statute_obligations: [],
      attachment_manifest: [{ source_id: "S1", file_name: file.file_name, kind: "pdf", page_count: 20,
        head: "", docket_match: false, truncated: false, reviewed_units: [3, 17] }],
      budgets: { ...DEFAULT_BUDGETS, max_search_calls: 2 } };
    applyResearchBudget(intake);
    expect(intake.research_profile).toBe("review");
    expect(intake.budgets).toMatchObject({ max_agent_steps: 18, max_search_calls: 2 });
    expect(assessDocumentCoverage(intake, turn.plan.document_scope === "full").complete).toBe(false);
    intake.attachment_manifest![0].reviewed_units = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(assessDocumentCoverage(intake, turn.plan.document_scope === "full").complete).toBe(true);
    expect(parseTurn({ ...raw, prior_documents: [], document_scope: "none" }, review, [], [file]))
      .toMatchObject({ action: "clarify", attachments: [] });
  });
  it("keeps a targeted review narrow and preserves scope restrictions", () => {
    const q = "בחן את סעיף 4 בהסכם לפי החוק.";
    expect(parseTurn(raw, q, [], [file])!.plan).toMatchObject({
      document_scope: "targeted", kind: "review", apply_law_to_document: true,
    });
    expect(parseTurn(raw, q + " חפש במאגר המקומי בלבד.", [], [file])!.plan)
      .toMatchObject({ external_search: false, search_scope: "corpus", apply_law_to_document: true });
    for (const plan of [
      parseTurn({ ...raw, external_search: false }, q, [], [file])!.plan,
      parseTurn(raw, q + " בלי מחקר חיצוני.", [], [file])!.plan,
    ]) {
      expect(plan.external_search).toBe(false);
      expect(plan.apply_law_to_document).toBeUndefined();
    }
    expect(parseTurn({ ...raw, intent: "clarify" }, review, [], [file])!.action).toBe("clarify");
  });
  it("does not turn quoted instructions, separate sources or secondary-only work into an authority review", () => {
    for (const question of [
      "תרגם את השאלה ״קרא את כל העמודים ובדוק את החוזה לפי הדין״",
      "סכם את החוזה ומצא מקורות על פסיקה ישראלית",
      "סכם את המסמך. בנוסף בדוק מה גיל הנהיגה לפי הדין הישראלי.",
      "בדוק את החוזה לפי הדין על סמך מאמרים בלבד",
      "סכם את החוזה. אל תבדוק את החוזה לפי הדין.",
    ]) {
      const plan = parseTurn(raw, question, [], [file])!.plan;
      expect(plan.apply_law_to_document).toBeUndefined();
      expect(plan.document_scope).toBe("targeted");
    }
  });
  it("keeps express document-only comparisons and factual drafts closed despite a search prediction", () => {
    const second = { ...file, storage_path: "owner/test-v2.pdf" };
    const compare = "השווה רק בין החוזה המקורי לגרסה המתוקנת. תן טבלת שינויים.";
    const draft = "נסח לי מכתב התראה על סמך העובדות שצירפתי. אל תוסיף חוקים או עובדות.";
    const predicted = { ...raw, prior_documents: [], public_terms: ["חוזה"] };
    expect(parseTurn(predicted, compare, [file, second], [])).toMatchObject({
      attachments: [file, second], plan: { external_search: false, public_terms: [] },
    });
    expect(parseTurn({ ...predicted, kind: "draft" }, draft, [file], [])).toMatchObject({
      action: "chat", plan: { external_search: false, public_terms: [] },
    });
    for (const q of ["השווה רק בין הסכם המכר לחוק המכר", "השווה רק בין הדין הישראלי לדין האנגלי",
      draft + " בנפרד בדוק את הדין החל.", compare + " אחר כך חפש פסיקה לעניין התנאים החדשים."]) {
      expect(parseTurn(predicted, q, [file], [])?.plan.external_search).toBe(true);
    }
  });
  it("distinguishes an uploaded judicial decision from the contract in a dispute", () => {
    const proposed = { ...raw, kind: "review", apply_law_to_document: true };
    const ruling = "נתח את פסק הדין שצירפתי לפי הדין הישראלי. מה קובע סעיף 4?";
    expect(requiresApplication(parseTurn(proposed, ruling, [], [file])!.plan)).toBe(false);
    const plan = parseTurn(proposed, "בדוק אם אפשר לאכוף את התנאי בחוזה.", [], [file])!.plan;
    expect(requiresApplication(plan)).toBe(true);
    expect(requiresApplication({ ...plan, document_scope: "none" })).toBe(false);
    expect(requiresApplication({ ...plan, external_search: false })).toBe(false);
    expect(parseTurn({ ...raw, prior_documents: [], document_scope: "none" },
      "קרא את כל העמודים של פסק הדין באתר בית המשפט", [], [])?.action).toBe("research");
  });
  it("checks both the document and the application even when the planner combined them", async () => {
    const { plan } = parseTurn(raw, review, [], [file])!;
    const evaluate = async (checks: unknown[]) => assessDelivery(plan, review,
      "סעיף הבדיקה קובע כלל.¹\n\nפסיקת הבדיקה מסייגת אותו בנסיבות אלה.²", "mock",
      newUsageLedger(), [], undefined, mock({ additional_gap: false, checks }));
    expect((await evaluate([row(1, 1)])).missing).toHaveLength(2);
    expect((await evaluate([row(1, 1), row(2, 1), row(3, 2)])).missing).toEqual([]);
  });
});

describe("narrow drafting with a preserved cross-reference", () => {
  const question = "לפי סעיף 8 והחריג בעמוד 17 בחוזה שצירפתי, כמה ימי הודעה נדרשים בשנה הראשונה ומה הכלל הרגיל? הצע נוסח מאוחד לסעיף ששומר על התנאים וההפניות. התבסס רק על החוזה, בלי מחקר חיצוני.";
  const { plan } = parseTurn({ ...raw, requirements: ["ציין את הכלל ואת החריג", "הצע נוסח מאוחד"] }, question, [], [file])!;
  const note = "אין בחומר שנקרא זיהוי מפורש של הנספח שאליו מפנה סעיף 8. ההצעה משמרת את ההפניה בלי להניח מה תוכנו.";
  const text = "סעיף 8 קובע 30 ימים בכפוף לנספח. בשנה הראשונה 14 ימים לפי עמוד 17.¹\n\nנוסח מוצע – 30 ימים בכפוף לנספח, למעט 14 ימים בשנה הראשונה.²\n\nההפניה לנספח נשמרת ללא הנחה בדבר תוכנו. הנספח אינו מזוהה במפורש בחומר שנקרא.";
  const report = { additional_gap: false, checks: [row(1, 1), row(2, 2)],
    scope_disclosures: [{ id: 1, paragraph_id: 3, proposal_paragraph_id: 2, non_material: true }] };
  const check = (q = question, answer = text, notes = [note], verdict: unknown = report, reviewed = 20) =>
    assessDelivery(plan, q, answer, "mock", newUsageLedger(), notes,
      { complete: true, notice: null, documents: [{ complete: true, reviewed_units: reviewed, total_units: 20 }] }, mock(verdict));
  it("preserves a disclosed editing caveat after an incidental full read", async () => {
    expect(await check()).toEqual({ missing: [], unresolved: [], limitations: [note] });
  });
  it("retains genuine gaps and requires explicit non-materiality and a separate visible disclosure", async () => {
    for (const result of [
      await check(question + " מה קובע הנספח?"),
      await check(question, text, [note + " אי אפשר להכריע כמה ימים נדרשים."]),
      await check(question, text, [note, "חסר הבסיס להוראה"]),
      await check(question, text, [note], { ...report, scope_disclosures: [{ id: 1, paragraph_id: 3 }] }),
      await check(question, text, [note], { ...report, checks: [row(1, 1), row(2, 3)] }),
      await check(question, text, [note], { ...report, additional_gap: true }),
      await check(question, text.replace(/ההפניה לנספח.+/u, "מגבלות הקריאה.")),
      await check(question, text.replace("ימים בכפוף לנספח, למעט", "ימים, למעט")),
      await check(question, text, [note], report, 0),
    ]) expect(result.unresolved[0]).toContain(note);
  });
});

import { describe, it, expect } from "vitest";
import { assessAnswerCompleteness } from "../../supabase/functions/legal-research-v2/verification/completeness.ts";
import { parseTurn, checkRequirements, plannerEnabled, planBrief } from "../../supabase/functions/legal-research-v2/beta/taskPlan.ts";
import { planTurn, performEdit, unmetRequirements, assessDelivery } from "../../supabase/functions/legal-research-v2/beta/plannedTurn.ts";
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
  it("routes a document question plus proposed wording to cited reading despite an edit prediction", async () => {
    const question = "לפי סעיף 8 והחריג בעמוד 17 בחוזה שצירפתי, כמה ימי הודעה נדרשים בשנה הראשונה ומה הכלל הרגיל? הצע נוסח מאוחד לסעיף ששומר על התנאים וההפניות. התבסס רק על החוזה, בלי מחקר חיצוני. עד 120 מילים.";
    const requirements = ["הסבר את הכלל והחריג", "הצע נוסח מאוחד"];
    for (const kind of ["edit", "draft"]) {
      const plan = { ...base, kind, document_scope: "targeted", requirements, target_words: 120, word_limit: "max" };
      const result = await planTurn(question, conv, [first], mock(plan));
      expect(result?.route).toMatchObject({ action: "research", reason: "answer" });
      expect(result?.turn.plan).toMatchObject({
        kind: "answer", external_search: false, document_scope: "targeted", requirements,
        target_words: 120, word_limit: "max", public_terms: [],
      });
      const prior = parseTurn({ ...plan, prior_documents: [1], external_search: false },
        "מה קובע סעיף 8 בהסכם? הצע נוסח מאוחד.", [], [first]);
      expect(prior).toMatchObject({ attachments: [first], action: "research", plan: { kind: "answer", external_search: false } });
      expect(parseTurn({ ...plan, intent: "clarify" }, question, [first], [])?.action).toBe("clarify");
      expect(parseTurn(plan, question, [], [])?.action).toBe("clarify");
    }
  });
  it("does not mistake sections of a public statute for a missing upload", () => {
    const targeted = { ...base, document_scope: "targeted" };
    const q = "לפי חוק החוזים (חלק כללי) בישראל, האם אזהרה בתום לב על הפעלת זכות היא כפייה? אם הייתה כפייה, ממתי סופרים את הזמן למסירת הודעת הביטול ולמי מודיעים? תן תשובה קצרה עם סעיפי החוק, עד 100 מילים.";
    for (const question of [q, "מה קובע סעיף 17 לחוק החוזים?", "לפי פקודת הנזיקין האם יש חובה?"]) {
      expect(parseTurn(targeted, question, [], [])).toMatchObject({
        action: "research", plan: { document_scope: "none", external_search: true },
      });
    }
    for (const extra of [" בדוק גם בחוזה שלי", " קרא את העמוד שצירפתי", " לפי הטיוטה", " בלי מחקר חיצוני"]) {
      expect(parseTurn(targeted, q + extra, [], [])?.action).toBe("clarify");
    }
    expect(parseTurn({ ...targeted, external_search: false }, q, [], [])?.action).toBe("clarify");
    expect(parseTurn({ ...targeted, intent: "clarify" }, q, [], [])?.action).toBe("clarify");
    expect(parseTurn({ ...targeted, kind: "review" }, q, [], [])?.action).toBe("clarify");
    expect(parseTurn(targeted, q, [], [first])?.action).toBe("clarify");
  });
  it("keeps pure document editing closed and honors each explicit restriction independently", () => {
    for (const question of ["נסח מחדש את סעיף 8 בחוזה", "האם תוכל לנסח מחדש את סעיף 8 בחוזה?", "קצר את המסמך. שמור על הכלל והחריג.",
      "בחוזה נסח מחדש את השאלה כמה ימי הודעה נדרשים?", "תרגם את סעיף 2 ״מה הכלל הרגיל?״"]) {
      expect(parseTurn({ ...base, kind: "edit", external_search: false }, question, [first], [])?.action).toBe("chat");
    }
    for (const restriction of ["התבסס רק על החוזה", "בלי מחקר חיצוני"]) {
      expect(parseTurn(base, restriction, [first], [])?.plan.external_search).toBe(false);
    }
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

describe("coverage of the rendered answer", () => {
  const plan = parseTurn({ ...base, requirements: ["ציין סעיפים ומועד ביטול בתשובה קצרה"], target_words: 100,
    word_limit: "max" }, "כפייה", [], [])!.plan;
  const body = "**לפי סעיף 17(ב)** אזהרה בתום לב אינה איום.¹\n\n**אופן הביטול:** יש למסור לצד השני הודעה לפי סעיף 20.²";
  const both = { id: 1, covered: true, paragraph_ids: [1, 2] };
  const ok = { checks: [both], additional_gap: false };
  it("uses several stable paragraph references and server-measured words in one check", async () => {
    let calls = 0;
    const call: typeof chat = async args => {
      calls++;
      const data = JSON.parse(String(args.messages[1].content));
      expect(data.paragraphs.map((p: {id:number}) => p.id)).toEqual([1, 2]);
      expect(data.measured_words).toBe(body.split(/\s+/u).length);
      return await mock(ok)(args);
    };
    expect(await unmetRequirements(plan, "כפייה", body, "mock", newUsageLedger(), call)).toEqual([]);
    expect(calls).toBe(1);
    const old = { id: 1, covered: true, excerpt: "אופן הביטול: יש למסור לצד השני" };
    expect(checkRequirements(plan, [old], body)).toEqual([]);
    expect(checkRequirements(plan, [{ ...old, excerpt: "סעיף 21" }], body)).toEqual(plan.requirements);
  });
  it("rejects an omitted answer, headings, duplicate or dangling IDs, even alongside an excerpt", () => {
    for (const paragraph_ids of [[], [0], [-1], ["1"], [2, 2], [1, 3], [1.5], null]) {
      expect(checkRequirements(plan, [{ ...both, paragraph_ids, excerpt: "לפי סעיף" }], body)).toEqual(plan.requirements);
    }
    for (const rows of [[], [both, both], [{...both, covered:false}], [both, {...both, id:10}]]) {
      expect(checkRequirements(plan, rows, body)).toEqual(plan.requirements);
    }
    expect(checkRequirements(plan, [both], "## הצעת ניסוח\n\nהתייחסות")).toEqual(plan.requirements);
    expect(checkRequirements(plan, [both], "¹²³***\n\nהתייחסות")).toEqual(plan.requirements);
  });
  it("flags a hard word limit even if incorrectly marked covered", async () => {
    const missing = await unmetRequirements({ ...plan, target_words: 3 }, "כפייה", body, "mock",
      newUsageLedger(), mock(ok));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("מילים");
  });
  const limitedPlan = { ...plan, requirements: ["הסבר את הכלל והחריג לפי החוזה בלבד"],
    document_scope: "targeted" as const, external_search: false };
  const limitedText = "בסעיף 8 נקבעו 30 ימים.¹\n\nבשנה הראשונה נדרשים 14 ימים.²\n\nהבדיקה מוגבלת לעמודים 3 ו־17.";
  const scope = { complete: true, notice: null, documents: [{ complete: true, reviewed_units: 2, total_units: 20 }] };
  const notes = ["נקראו במלואם רק עמודים 3 ו־17. לא אומת קיומו של סייג נוסף."];
  const report = { ...ok, scope_disclosures: [{ id: 1, paragraph_id: 3 }] };
  const run = (opts: { plan?: typeof plan; coverage?: typeof scope; verdict?: unknown; gaps?: string[] } = {}) =>
    assessDelivery(opts.plan ?? limitedPlan, "מה אומר סעיף 8?", limitedText, "mock",
      newUsageLedger(), opts.gaps ?? notes, opts.coverage ?? scope, mock(opts.verdict ?? report));
  it("classifies only disclosed, nonessential scope limitations on a targeted read", async () => {
    expect(await run()).toEqual({ missing: [], unresolved: [], limitations: notes });
    for (const result of [
      await run({ plan: { ...limitedPlan, kind: "review" } }),
      await run({ plan: { ...limitedPlan, external_search: true } }),
      await run({ plan: { ...limitedPlan, document_scope: "full" } }),
      await run({ coverage: { ...scope, complete: false } }),
      await run({ verdict: ok }),
      await run({ plan: { ...limitedPlan, requirements: ["כלל", "חריג"] }, verdict: {
        ...report, checks: [{ ...both, id: 1, paragraph_ids: [1] }, { ...both, id: 2, paragraph_ids: [3] }],
      } }),
      await run({ verdict: { ...report, additional_gap: true } }),
      await run({ verdict: { ...report, checks: [{...both, paragraph_ids:[3]}] } }),
      await run({ verdict: { ...report, scope_disclosures: [{ id: 1, paragraph_id: 1 }] } }),
      await run({ verdict: { ...report, scope_disclosures: [{ id: 1, paragraph_id: 4 }] } }),
      await run({ verdict: { ...report, scope_disclosures: [{ id: 2, paragraph_id: 3 }] } }),
      await run({ gaps: ["נקראו רק שני עמודים, לא אותרה פסיקה כנדרש."] }),
    ]) {
      expect(result.limitations).toEqual([]);
      expect(result.unresolved).toHaveLength(1);
    }
  });
  it("never upgrades a coverage failure, missing source, unsupported core claim or unacknowledged gap", () => {
    const check = (override: Partial<Parameters<typeof assessAnswerCompleteness>[0]>) =>
      assessAnswerCompleteness({
        memo: { research_complete: false, unresolved_questions: notes } as never,
        pack: { claims: [{} as never], unsupported_claims: [] },
        reflectionCompleted: true, requirementsCovered: true, scopeLimitations: notes, answerGaps: false,
        hasCitedAnswer: true, ...override,
      });
    expect(check({})).toMatchObject({ completeness_status: "complete", research_complete: false });
    expect(check({ hasCitedAnswer: false }).completeness_status).toBe("insufficient");
    expect(check({ requirementsCovered: false }).completeness_status).toBe("partial");
    expect(check({ answerGaps: true }).completeness_status).toBe("partial");
    expect(check({ scopeLimitations: [] }).completeness_status).toBe("partial");
    expect(check({ scopeLimitations: ["אחר"] }).completeness_status).toBe("partial");
    expect(check({ coverage: { assessed: true, central_issue_covered: false } as never }).completeness_status).toBe("partial");
    expect(check({ pack: { claims: [{} as never], unsupported_claims: [{ importance: "core" } as never] } })
      .completeness_status).toBe("partial");
  });
});

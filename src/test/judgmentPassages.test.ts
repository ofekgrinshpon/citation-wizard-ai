import { describe, expect, it } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { judgmentIndex, judgmentPassageForSpan, judgmentWindows, looksLikeJudgment } from "../../supabase/functions/legal-research-v2/evidence/judgmentPassages";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";

const reasoning = "צורת ההתחשבנות תיקבע על בסיס הנוסחה המפורטת בחוזה ובכפוף לסייג שנקבע בו.";
const view = "לשיטת המערערת ההתחשבנות צריכה להיעשות בסוף תקופת ההתקשרות ולא בתחילתה.";
const body = [
  'בבית המשפט העליון', 'ע"א 1234/12', 'בפני:', "כבוד השופטת ד' לוי", "כבוד השופט א' כהן",
  '1. בעלת הדין הראשונה', 'מיני-רציו:', 'לפי התקציר ההתחשבנות תקופתית.',
  '### פסק-דין', "  ####   השופט א' כהן:  ",
  'א.ערעור על פסק דינו של בית המשפט הנכבד שהכריע בשאלת הגמול המגיע למבקשת.',
  '#### טענות הצדדים בהליך הראשון', 'י"ז', 'התבקש עיכוב ביישום ההסדר המפורט.',
  '**ניתוח משפטי**', 'כ"ד.', '', reasoning, '17.6.2008 הוא מועד כריתת החוזה.',
  'ל"ד.', '', view,
  'מ"ג.', 'סוף דבר, אציע לחבריי לקבל את הערעור באופן חלקי, ללא צו להוצאות.',
  "#### השופטת ד' לוי (בדעת מיעוט):", 'דיון והכרעה', 'כ״ד. דעתי שונה בכל הנוגע להתחשבנות. ההסדר הותנה בתנאי אחר.',
  "#### השופט ב' מאיר:", 'א. אני מסכים למסקנה של השופט כהן, הגם שהנמקתי שונה מהנמקתו של חברי.',
].join("\n");

describe("judgment role and pinpoint binding", () => {
  it("uses opinion headings, split markers and no-space numbering in the original text", () => {
    const index = judgmentIndex(body);
    const first = index.forSpan(reasoning);
    expect(first).toMatchObject({ role: "reasoning", paragraph: "כ״ד", judge: "השופט א' כהן" });
    expect(body.slice(first!.start, first!.end)).toContain('כ"ד.\n\n' + reasoning);
    expect(index.forSpan("17.6.2008 הוא מועד")?.paragraph).toBe("כ״ד");
    expect(index.forSpan("ערעור על פסק דינו")).toMatchObject({ role: "background", paragraph: "א" });
    expect(index.forSpan("התבקש עיכוב")).toMatchObject({ role: "argument", paragraph: "י״ז" });
    expect(index.forSpan(view)).toMatchObject({ role: "argument", paragraph: "ל״ד" });
    expect(index.forSpan("אציע לחבריי")).toMatchObject({ role: "order", paragraph: "מ״ג" });
    expect(index.forSpan("לפי התקציר")?.role).toBe("headnote");
    expect(index.forSpan("בעלת הדין הראשונה")?.locator).toBeUndefined();
  });

  it("restarts numbering per judge, with dissent scoped to one opinion", () => {
    const index = judgmentIndex(body);
    expect(index.forSpan("דעתי שונה")).toMatchObject({ dissent: true, locator: "פסקה כ״ד (השופטת ד' לוי)" });
    expect(index.forSpan(reasoning)?.dissent).toBeFalsy();
    expect(index.forSpan("אני מסכים")?.dissent).toBeFalsy();
    expect(index.forSpan("אני מסכים")?.judge).toBe("השופט ב' מאיר");
    expect(judgmentWindows(body, [], { locator: "פס׳ כד לפסק דינה של השופטת ד' לוי" })?.[0]).toContain("דעתי שונה");
  });

  it("withholds labels for duplicate markers, repeated quotes, and spans crossing roles", () => {
    const repeated = body + "\nא. פסקה שמספרה מופיע פעמיים אצל אותו השופט.\nב. " + reasoning;
    const index = judgmentIndex(repeated);
    expect(index.forSpan(reasoning)).toBeUndefined();
    expect(index.forSpan("אני מסכים")?.locator).toBeUndefined();
    expect(index.forSpan('כריתת החוזה.\nל"ד.')).toBeUndefined();
    expect(judgmentPassageForSpan(body, "נוסח שאינו מופיע במסמך")).toBeUndefined();
  });

  it("prefers separate paragraphs, deduplicates prose under repeated headings and preserves all three capped quotes", async () => {
    const long = [
      "פסק דין", "השופט א' כהן:", "דיון והכרעה",
      ...[1, 2, 3, 4].map(i => i + ". " + ("הסדר התשלום בשלב " + Math.max(2, i) + " לפי תחשיב מומחה מוסכם. ").repeat(80)),
    ].join("\n");
    const store = new EvidenceStore();
    const { source_id } = await store.append({ title: "מסמך", origin: "local_corpus", fetch_status: "ok",
      is_actual_document: true, extracted_text: long });
    const out = await runFetch(store, new Map(), { source_id, query: "הסדר התשלום" });
    const quotes = out.exact_source_text!;
    expect(quotes).toHaveLength(3);
    expect(quotes.map(q => q.locator)).toEqual(["פסקה 1 (השופט א' כהן)", "פסקה 3 (השופט א' כהן)", "פסקה 4 (השופט א' כהן)"]);
    expect(out.new_quote_count).toBe(quotes.length);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(6500);
    const targeted = await runFetch(store, new Map(), { source_id, query: "פסקה 4" });
    expect(targeted.exact_source_text?.[0]?.text).toContain("בשלב 4");
    expect(targeted.exact_source_text?.[0]?.text).not.toContain("בשלב 3");
  });

  it("can ask for a role heading without having to reproduce the exact heading text", () => {
    expect(judgmentWindows(body, ["דיון והכרעה"])?.[0]).toContain(reasoning);
    expect(judgmentWindows(body, ["סוף דבר"])?.[0]).toContain("אציע לחבריי");
    expect(judgmentWindows(body, ["טענות הצדדים"])?.[0]).toContain(view);
  });

  it("does not route uploaded documents, statutes, or academic references through judgment retrieval", async () => {
    expect(looksLikeJudgment('חוק לדוגמה\n1. הגדרות\n2. דיון והכרעה')).toBe(false);
    expect(looksLikeJudgment('ניתוח משפטי\nבית המשפט קבע בע"א 1234/12 כי מדובר בשאלה פרשנית.')).toBe(false);
    const store = new EvidenceStore();
    const { source_id } = await store.appendUserDocument({
      file_name: "file.pdf", kind: "pdf", mime_type: "application/pdf", storage_path: "fixture",
      text: body, pages: [{ page: 1, start: 0, end: body.length }], truncated: false, docket_match: false, matched_dockets: [],
    });
    const out = await runFetch(store, new Map(), { source_id, query: "צורת ההתחשבנות" });
    expect(out.exact_source_text![0]).not.toHaveProperty("role");
    expect(out.exact_source_text![0]).not.toHaveProperty("locator");
  });
});

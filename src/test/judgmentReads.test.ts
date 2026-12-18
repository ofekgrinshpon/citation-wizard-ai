// Synthetic public judgments. Exercise the production fetch path without HTTP.
import { describe, expect, it } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger";
import { runFetch, FETCH_LIMITS } from "../../supabase/functions/legal-research-v2/tools/fetch";
import type { SearchResult } from "../../supabase/functions/legal-research-v2/types";

const notice = "הודעה מוקדמת";
const body = [
  'בבית המשפט העליון', 'ע"א 1234/12', "המערערת: חברה לדוגמה", "נגד", "המשיבה: חברה אחרת",
  'מיני-רציו:', 'הודעה מוקדמת צריכה להינתן זמן סביר לפני ביטול. כותרת מערכת בלבד.',
  'טקסט מערכתי הנלווה לתקציר ואינו חלק מהנמקת בית המשפט. '.repeat(30),
  'פסק דין', "השופט א' לוי:", 'טענות הצדדים',
  'ח. המערערת טענה כי הודעה מוקדמת אינה דרושה כלל לטובת המשיבה.',
  'חזרה על עמדתה בכתב התשובה כפי שהוגש בערכאה הקודמת. '.repeat(25),
  'ניתוח משפטי',
  'כ"ד.', 'שלושת החוזים הם חוזים בלתי קצובים, ולפיכך נדרשת הודעה מוקדמת זמן סביר מראש.',
  'כ״ה. יש לקבוע מהו זמן סביר להודעה מוקדמת לפי ההשקעה ומכלול נסיבות העניין.',
  'כ"ו. בענייננו נדרשה הודעה מוקדמת נוכח מאפייניה המיוחדים של ההתקשרות.',
  'מ"ג. סוף דבר, אציע לחבריי לדחות את הערעור בשאלת הודעה מוקדמת בנסיבות העניין.',
  "השופטת ד' כהן:", 'אני מסכימה.',
].join('\n');

async function stored(text = body) {
  const store = new EvidenceStore();
  const src = await store.append({ title: "פסק דין", origin: "web", fetch_status: "ok", is_actual_document: true,
    url: "https://example.org/doc", extracted_text: text });
  return { store, source_id: src.source_id, url: src.url };
}

describe("public judgment retrieval", () => {
  it("reads reasons on the first local-corpus fetch, even without find", async () => {
    const store = new EvidenceStore();
    const result = { result_id: "R1", title: "מסמך", snippet: "", origin: "local_corpus",
      candidate_kind: "local_document", local_document_id: "doc-1", local_match_basis: "case_number_exact",
      expected_identity: { docket: "1234/12" } } as SearchResult;
    const db = { from: () => db, select: () => db, eq: () => db,
      maybeSingle: async () => ({ data: { id: "doc-1", title: "מסמך", content: body }, error: null }) };
    const out = await runFetch(store, new Map([["R1", result]]), { result_id: "R1" },
      new AcquisitionLedger(), { admin: db as never });
    expect(out.ok).toBe(true);
    expect(out.exact_source_text?.map(q => q.text).join(" ")).toContain("חוזים בלתי קצובים");
    expect(out.exact_source_text?.[0]).toMatchObject({ role: "reasoning", locator: "פסקה כ״ד (השופט א' לוי)" });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(FETCH_LIMITS.MAX_RESPONSE_CHARS);
  });

  it("finds three distinct later reasons for one repeated term, not the headnote, submission or result", async () => {
    const { store, source_id } = await stored();
    const out = await runFetch(store, new Map(), { source_id, find: [notice, notice] });
    expect(out.new_quote_count).toBe(3);
    const texts = out.exact_source_text!.map(q => q.text);
    expect(texts).toEqual(expect.arrayContaining([
      expect.stringContaining("חוזים בלתי קצובים"), expect.stringContaining("ההשקעה"), expect.stringContaining("מאפייניה"),
    ]));
    for (const q of out.exact_source_text!) {
      expect(q).toMatchObject({ role: "reasoning" });
      expect(store.quote(q.quote_id)?.text).toBe(q.text);
      expect(store.get(source_id)?.extracted_text.includes(q.text)).toBe(true);
      expect(q.text).not.toMatch(/רציו|טענה|אציע/);
    }
    const resumed = EvidenceStore.fromJSON(store.toJSON());
    const again = await runFetch(resumed, new Map(), { source_id, query: notice });
    expect(again.new_quote_count).toBe(0);
    expect(again.no_new_evidence).toBe(true);
  });

  it("binds a Hebrew paragraph request to its judge and returns no quote on miss", async () => {
    const { store, source_id } = await stored(body + '\nדיון והכרעה\nכ״ה. בחנתי את משך ההתקשרות והגעתי למסקנה זהה מטעמים אחרים.');
    const out = await runFetch(store, new Map(), { source_id, locator: "פסקה כ״ה (השופטת ד' כהן)" });
    expect(out.windows).toHaveLength(1);
    expect(out.windows![0]).toContain("מטעמים אחרים");
    const miss = await runFetch(store, new Map(), { source_id, locator: "פסקה ל״ד", query: notice });
    expect(miss.exact_source_text?.length ?? 0).toBe(0);
    expect(miss.no_new_evidence).toBe(true);
  });

  it("does not route judicial paragraph numbers to statute retrieval, even after empty reads", async () => {
    const { store, source_id } = await stored(body + '\nדיון והכרעה\n24. ההכרעה מבוססת על תנאי ההסכם המפורשים שהוצגו לפנינו.');
    const ledger = new AcquisitionLedger();
    for (let i = 0; i < 5; i++) ledger.noteQuoteYield(source_id, 0);
    expect(ledger.spanHuntingExhausted(source_id)).toBe(true);
    const out = await runFetch(store, new Map(), { source_id, locator: "פסקה 24" }, ledger);
    expect(out.section_requested).toBeUndefined();
    expect(out.windows?.[0]).toMatch(/^24\. ההכרעה/);
    expect(out.span_hunting_suppressed).toBeFalsy();
  });

  it("returns the later portion of a long paragraph and keeps the quote bounded", async () => {
    const { store, url } = await stored(body + "\nדיון והכרעה\n7. " + "משפט מקדים. ".repeat(180)
      + "נדרשת בדיקה פרטנית של התלות הכלכלית. " + "משפט משלים. ".repeat(180));
    const out = await runFetch(store, new Map(), { url, query: "התלות הכלכלית" });
    expect(out.windows![0]).toContain("התלות הכלכלית");
    expect(out.windows![0].length).toBeLessThanOrEqual(900);
    expect(out.exact_source_text![0]).toMatchObject({ role: "reasoning", locator: "פסקה 7 (השופטת ד' כהן)" });
  });
});

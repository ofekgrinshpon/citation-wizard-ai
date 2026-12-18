import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCitation, renderAnswer } from "../../supabase/functions/legal-research-v2/drafting/render";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import {
  bibliographicFromSearch, inferSourceKind, mergeBibliographic, parsePdfInfoMetadata, sanitizeBibliographic,
} from "../../supabase/functions/legal-research-v2/shared/bibliographic";
import { judgmentCitationMetadata } from "../../supabase/functions/legal-research-v2/shared/judgmentCitation";
import * as pdf from "../../supabase/functions/legal-research-v2/shared/pdfExtractionBoundary";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";
import type { SearchResult, VerifiedEvidencePack } from "../../supabase/functions/legal-research-v2/types";

// Regression fixture for a reissued PDF with a filename as search title.
// Caption and date shapes mirror the observed document. Prose is synthetic.
const upload = { title: "bashara warwar vitman 4309 06 clean" };
const info = { CreationDate: "D:20261212000000Z", Author: "PDF Creator" };
const fallback = mergeBibliographic(bibliographicFromSearch(upload), parsePdfInfoMetadata(info));
const url = "https://example.org/2026/12/4309-06-clean.pdf";
const header = [
  'בבית המשפט העליון בשבתו כבית משפט לערעורים אזרחיים',
  'ע"א 4309/06', 'ע״א 4480/06', 'בפני:', 'כבוד השופט א׳ לדוגמה',
  'המערערת בע"א 4309/06', 'והמשיבה בע"א 4480/06:', 'בשארה ורור בע"מ',
  'נ ג ד', 'המשיבים בע"א 4309/06', 'והמערערים בע"א 4480/06:',
  '1. גלידת ויטמן (1979) בע"מ', '2. חברה אחרת',
  'ערעור על פסק דינו של בית המשפט המחוזי בת"א 410/96 מיום 4.4.06',
  'תאריך הישיבה: 6.2.08', 'פסק דין',
].join("\n");
const body = header + '\nא. ראו גם ע"א 9876/05. ' + "הדיון עוסק בתנאי הסכם ההפצה ובמועד פקיעתו. ".repeat(8);
const end = 'מ"ג. סוף דבר, הערעור נדחה.\nניתן היום, י"ד בסיון תשס"ח ( 17.6.08 .)\nא׳ לדוגמה 54678313-4309/06\nש ו פ ט\n30';
const text = body + "\n" + end;
const title = 'ע"א 4309/06, ע"א 4480/06 בשארה ורור בע"מ נ\' גלידת ויטמן (1979) בע"מ';
const meta = judgmentCitationMetadata(text, fallback);

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("body-only judgment citation", () => {
  it("replaces the PDF creation year and filename without borrowing the hearing date, lower case or later citation", () => {
    expect(fallback).toMatchObject({ year: "2026", title: upload.title });
    expect(meta).toEqual({
      source_kind: "judgment", title, year: "2008",
      judgment: { court: "בית המשפט העליון", dockets: ['ע"א 4309/06', 'ע"א 4480/06'], decision_date: "17.6.2008" },
      metadata_basis: ["body_text"], field_basis: { title: "body_text", year: "body_text" },
    });
    expect(formatCitation({ display_title: upload.title, url, locator: 'ע״א 4309/06, פסקה מ"ג', bibliographic: meta }))
      .toBe(title + ', פסקה מ"ג (בית המשפט העליון, 17.6.2008)');
  });

  it("keeps the source link, per-claim pinpoint and repeated use", () => {
    const pack: VerifiedEvidencePack = { unsupported_claims: [], claims: [{
      claim_id: "C1", proposition: "טענה", importance: "core", support_status: "supported",
      sources: [{ source_id: "S1", display_title: upload.title, url, verified_span: "הדיון עוסק בתנאי הסכם ההפצה",
        support: "supports", bibliographic: meta }],
    }] };
    const rendered = renderAnswer(["פסקה 1", "פסקה 4"].map(locator => ({
      type: "paragraph", text: "משפט", source_ids: ["S1"], source_locators: { S1: locator },
    })), pack);
    expect(rendered.invariant_errors).toEqual([]);
    expect(rendered.footnotes[0].url).toBe(url);
    expect(rendered.footnotes[0].citation).toContain(title + ", פסקה 1");
    expect(rendered.footnotes[1].citation).toBe("שם, בפס' 4.");
    expect(rendered.footnotes[0].citation).not.toMatch(/2026|clean|https/);
  });

  it.each([
    "", "תאריך הישיבה 17.6.2008", "ניתן היום, 31.2.08", "ניתן היום 12.12.2005",
    "ניתן היום, 1.1.2007\nניתן היום, 1.1.2008", "ניתן היום, 4.4.2099",
    "ניתן היום, 17.6.2008 או 18.6.2008",
    "הצדדים ציטטו החלטה קודמת שניתן היום, 17.6.2008",
  ])("omits a missing, impossible, conflicting or unrelated date: %s", (suffix) => {
    const result = judgmentCitationMetadata(body + "\n" + suffix, fallback);
    expect(result?.title).toBe(title);
    expect(result?.year).toBeUndefined();
    expect(result?.judgment?.decision_date).toBeUndefined();
    expect(formatCitation({ display_title: upload.title, bibliographic: result })).toBe(title + " (בית המשפט העליון)");
  });

  it("respects reversed PDF docket tokens, hyphenated lower-court numbers and a previous-century date", () => {
    const reversed = 'בבית המשפט העליון\n901/94 א"ע\nלפני: כבוד הנשיא\nהמערער: פלוני\nנגד\nהמשיב: אלמוני\nהחלטה\nניתנה היום, 8.9.95';
    expect(judgmentCitationMetadata(reversed)).toMatchObject({ title: 'ע"א 901/94 פלוני נ\' אלמוני', year: "1995" });
    const district = 'בית המשפט המחוזי בתל אביב\nת״א 12345-02-18\nבפני כבוד השופטת\nהתובע: פלוני\nנגד\nהנתבעת: חברה בע״מ\nפסק דין\nניתן היום, 29/2/2020';
    expect(judgmentCitationMetadata(district)).toMatchObject({
      title: 'ת"א 12345-02-18 פלוני נ\' חברה בע״מ', judgment: { decision_date: "29.2.2020" },
    });
    expect(judgmentCitationMetadata(district.replace("29/2/2020", "12/1/2018"))?.year).toBeUndefined();
  });

  it("reads an abbreviated title or a collapsed joint list only in a formal caption", () => {
    const single = "בית המשפט העליון\nבג״ץ 344/12 כהן נ׳ פלוני\nפסק דין\nניתן היום 4.5.2013";
    expect(judgmentCitationMetadata(single)?.title).toBe('בג"ץ 344/12 כהן נ\' פלוני');
    const joint = header.replace('אזרחיים\nע"א 4309/06\nע״א', 'אזרחיים ע"א 4309/06 ע״א');
    expect(judgmentCitationMetadata(joint)?.title).toBe(title);
  });

  it("requires a self-identifying caption and leaves articles and statutes unchanged", () => {
    for (const document of [
      'ע"א 4309/06 פלונית נגד אלמונית\nמאמר על הכרעת בית המשפט העליון',
      'בבית המשפט העליון\nע"א 4309/06\nפסק דין זה עוסק בסוגיה מעניינת',
      'בבית המשפט העליון\nע"א 4309/06\nהמערער טוען כי פסק הדין שגוי לפי הפרסום בעיתון',
      'בבית המשפט העליון\nלפני: כבוד השופט\nפסק דין\nראו גם\nע"א 4309/06',
      'חוק יסוד: השפיטה\nלדיון בתיק ע"א 4309/06 ראו את דברי ההסבר',
    ]) expect(judgmentCitationMetadata(document, fallback)).toBe(fallback);
    expect(inferSourceKind({ title: 'ע״א 123/12 פלוני נ׳ פלונית' })).toBe("judgment");
    expect(inferSourceKind({ title: 'דיון בפסק דין ע"א 123/12' })).toBeUndefined();
    const article = { title: 'עיון בהלכה', year: "2008", authors: ["יוסף לוי"] };
    expect(formatCitation({ display_title: article.title, bibliographic: article })).toContain('יוסף לוי, "עיון בהלכה" (2008)');
    expect(sanitizeBibliographic(fallback, { kind: "judgment" })?.year).toBeUndefined();
    expect(fallback?.field_basis?.year).toBe("pdf_metadata");
  });

  it("suppresses a PDF timestamp when a judicial opinion has no recoverable caption", () => {
    const damaged = "בבית המשפט העליון\nלפני: כבוד השופט\nפסק דין\nהשופט א׳ כהן:\nדיון והכרעה\n" +
      "א. נפתח בתיאור העובדות בקצרה כפי שעולה ממסמכי ההליך.";
    const result = judgmentCitationMetadata(damaged, fallback);
    expect(result?.year).toBeUndefined();
    expect(result?.judgment).toBeUndefined();
    expect(result?.field_basis?.year).toBeUndefined();
  });

  it("avoids inventing litigants when the party block is malformed", () => {
    expect(judgmentCitationMetadata(text.replace('בשארה ורור בע"מ', 'עו"ד מייצג'))?.title)
      .toBe('ע"א 4309/06, ע"א 4480/06');
  });
});

describe("judgment identity across acquisition, cache and continuation", () => {
  it("uses the body title in local corpus results and resumed reads", async () => {
    const result = { result_id: "R1", ...upload, snippet: "", origin: "local_corpus",
      candidate_kind: "local_document", local_document_id: "doc-1", local_match_basis: "case_number_exact",
      expected_identity: { docket: "4309/06" } } as SearchResult;
    const db = { from: () => db, select: () => db, eq: () => db,
      maybeSingle: async () => ({ data: { id: "doc-1", ...upload, content: text }, error: null }) };
    const store = new EvidenceStore();
    const first = await runFetch(store, new Map([["R1", result]]), { result_id: "R1" }, undefined, { admin: db as never });
    expect(first).toMatchObject({ ok: true, title, judgment_identity: { decision_date: "17.6.2008" } });
    const resume = EvidenceStore.fromJSON(store.toJSON());
    const read = await runFetch(resume, new Map(), { source_id: first.source_id, query: "הסכם ההפצה" });
    expect(read).toMatchObject({ title, judgment_identity: { decision_date: "17.6.2008" } });
  });

  it("waits for the signed final page and never presents the upload date as a ruling", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("%PDF-synthetic", { headers: { "Content-Type": "application/pdf" } })));
    const part = (page: number, content: string): Awaited<ReturnType<typeof pdf.extractPdfPagesBounded>> => ({
      text: content, info, total_pages: 30, pages: [{ page, status: "read", start: 0, end: content.length }],
      first_page_extracted: page === 24 ? 1 : 25, latency_ms: 0,
      stopped_reason: page === 24 ? "page_cap_reached" : "document_end",
      last_page_extracted: page, pages_attempted: page, pages_extracted: page, chars_extracted: content.length,
    });
    vi.spyOn(pdf, "extractPdfPagesBounded").mockResolvedValueOnce(part(24, body)).mockResolvedValueOnce(part(30, end));
    const store = new EvidenceStore();
    const result = { result_id: "R1", ...upload, url, snippet: "", origin: "web" } as SearchResult;
    const first = await runFetch(store, new Map([["R1", result]]), { result_id: "R1" });
    expect(first).toMatchObject({ ok: true, title, judgment_identity: { court: "בית המשפט העליון" } });
    expect(first.judgment_identity?.decision_date).toBeUndefined();
    expect(store.get(first.source_id!)?.bibliographic?.year).toBeUndefined();
    expect(judgmentCitationMetadata(text, fallback, { last_page: 24, total_pages: 30 })?.year).toBeUndefined();
    const last = await runFetch(store, new Map(), { source_id: first.source_id, want: "later_pages" });
    expect(last).toMatchObject({ ok: true, pdf_continued: true, judgment_identity: { decision_date: "17.6.2008" } });
    expect(store.get(first.source_id!)?.bibliographic).toEqual(meta);
  });
});

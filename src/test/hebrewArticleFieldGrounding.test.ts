import { describe, expect, it } from "vitest";
import { articleIdentityMatches, collectHebrewArticleEvidence, createHebrewArticleRequest, resolveHebrewArticle } from "../../supabase/functions/_shared/hebrewArticleEvidence";
import { readHebrewArticleRecord } from "../../supabase/functions/_shared/hebrewArticleRecord";

// Synthetic source records, not evidence of current internet availability.
const cases = [
  { inputAuthor: "יורם רבין, יונתן לבני", author: "יורם רבין ויונתן לבני", title: "התסמונת הפוסט-טראומטית כטענת הגנה במשפט הפלילי", journal: "דין ודברים" },
  { inputAuthor: "דניאל פרידמן", author: "דניאל פרידמן", title: "עוד לפרשנות החקיקה הישראלית החדשה", journal: "עיוני משפט" },
  { inputAuthor: "עומר י' פלד ורונן אברהם", author: "עומר י׳ פלד ורונן אברהם", title: "צדק עיוור: על פסיקת פיצויים בתביעות נזקי גוף", journal: "משפטים" },
];
const url = "https://lawjournal.huji.ac.il/article/fixture";
const complete = (raw: string, title: string, snippet: string, proposed: Record<string, unknown> = {}) => {
  const request = createHebrewArticleRequest(raw);
  return resolveHebrewArticle(request, collectHebrewArticleEvidence(request, proposed, [{ url, title, snippet }]));
};

describe("Hebrew article field-level grounding", () => {
  for (const fixture of cases) {
    it.each([true, false])(`binds ${fixture.inputAuthor} with quotes=%s to the source, not a word-count split`, quoted => {
      const raw = `${fixture.inputAuthor} ${quoted ? `"${fixture.title}"` : fixture.title}`;
      const r = complete(raw, fixture.title, `מחבר: ${fixture.author}; כתב עת: ${fixture.journal}`, { author: "מחבר שגוי", articleTitle: "כותרת שגויה", firstPage: "999", year: "2026" });
      expect(r.matched).toBe(true);
      expect(r.fields.author).toBe(quoted ? fixture.inputAuthor : fixture.author);
      expect(r.fields.articleTitle).toBe(fixture.title);
      expect(r.fields.journalName).toBe(fixture.journal);
      expect(r.fields.firstPage).toBeUndefined();
      expect(r.fields.year).toBeUndefined();
      expect(r.request.raw).toBe(raw);
    });
  }
  it("matches separate Highwire author entries against comma-separated input", () => {
    const f = cases[0], req = createHebrewArticleRequest(`${f.inputAuthor} ${f.title}`);
    const html = `<meta name="citation_title" content="${f.title}"><meta name="citation_author" content="יורם רבין"><meta name="citation_author" content="יונתן לבני"><meta name="citation_journal_title" content="דין ודברים">`;
    expect(resolveHebrewArticle(req, readHebrewArticleRecord(req, html, url)).fields.journalName).toBe("דין ודברים");
  });
  it.each(["דוד פרידמן", "משה פרידמן"])("never verifies %s from a judicial initial", author => {
    const f = cases[1], req = createHebrewArticleRequest(`${author} "${f.title}"`);
    const evidence = collectHebrewArticleEvidence(req, {}, [{ url: "https://court.gov.il/fixture", title: "פסק דין", snippet: `וראו ד׳ פרידמן "${f.title}" עיוני משפט ה 463 (1977).` }]);
    expect(resolveHebrewArticle(req, evidence).fields.firstPage).toBeUndefined();
  });
  it("uses a trusted source record's full identity to bind a judicial initial", () => {
    const f = cases[1], req = createHebrewArticleRequest(`${f.author} "${f.title}"`);
    const primary = collectHebrewArticleEvidence(req, {}, [{ url, title: f.title, snippet: `מחבר: ${f.author}; כתב עת: ${f.journal}` }]);
    const secondary = collectHebrewArticleEvidence(req, {}, [{ url: "https://court.gov.il/fixture", title: "פסק דין", snippet: `וראו ד׳ פרידמן "${f.title}" עיוני משפט ה 463 (1977).` }], primary);
    expect(resolveHebrewArticle(req, [...primary, ...secondary]).fields.firstPage).toBe("463");
  });
  it("never promotes a pinpoint or a Hebrew year range", () => {
    const f = cases[1];
    const r = complete(`${f.author} ${f.title}`, f.title, `מחבר: ${f.author}; כתב עת: ${f.journal}; בעמ׳ 468; שנה: תשל״ו–תשל״ז`, { firstPage: "468", year: "1977" });
    expect(r.fields.journalName).toBe(f.journal);
    expect(r.fields.firstPage).toBeUndefined();
    expect(r.fields.year).toBeUndefined();
    expect(r.fields.hebrewYear).toBeUndefined();
  });
  it("keeps 463 as opening page alongside 468 as pinpoint", () => {
    const f = cases[1], req = createHebrewArticleRequest(`${f.author} "${f.title}" עיוני משפט ה 463, בעמ׳ 468 (1977)`);
    expect(req.supplied.firstPage).toBe("463");
    expect(req.pinpoint).toBe("468");
  });
  it("withholds a conflicting field while keeping the journal", () => {
    const f = cases[1], req = createHebrewArticleRequest(`${f.author} ${f.title}`);
    const rows = ["1977", "1978"].map(year => ({ url, title: f.title, snippet: `מחבר: ${f.author}; כתב עת: ${f.journal}; שנה: ${year}` }));
    const r = resolveHebrewArticle(req, collectHebrewArticleEvidence(req, {}, rows));
    expect(r.fields.year).toBeUndefined();
    expect(r.fields.journalName).toBe(f.journal);
    expect(r.conflicts).toContain("year");
  });
  it("rejects a shortened title, a different author, and an untrusted partial snippet", () => {
    const f = cases[2], req = createHebrewArticleRequest(`${f.inputAuthor} "${f.title}"`);
    expect(articleIdentityMatches(req, { author: f.author, articleTitle: "צדק עיוור" })).toBe(false);
    expect(complete(req.raw, f.title, "מחבר: עומר י׳ פלד ואורי כהן; כתב עת: משפטים").matched).toBe(false);
    expect(collectHebrewArticleEvidence(req, {}, [{ url: "https://example.com/fixture", title: f.title, snippet: `מחבר: ${f.author}; כתב עת: משפטים` }])).toEqual([]);
  });
});
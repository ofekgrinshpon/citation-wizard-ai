import { describe, expect, it } from "vitest";
import { createHebrewArticleRequest, resolveHebrewArticle } from "../../supabase/functions/_shared/hebrewArticleEvidence";
import { readHebrewArticleRecord } from "../../supabase/functions/_shared/hebrewArticleRecord";
import { readHebrewArticleFirstPage } from "../../supabase/functions/_shared/hebrewArticlePdf";
import { latinAuthorsMatch } from "../../supabase/functions/_shared/hebrewArticleLatinAuthor";

// Synthetic layouts modelled on common Israeli journal pages, not live captures.
const title = "עוד לפרשנות החקיקה הישראלית החדשה";
const req = (author = "דניאל פרידמן") => createHebrewArticleRequest(`${author} "${title}"`);
const pdf = "https://law.tau.ac.il/article.pdf";
const site = "https://law.tau.ac.il/article/1";

describe("English author names on article records", () => {
  it.each([["מיכאל בירנהק", "Michael Birnhack"], ["יהודה אדר", "Yehuda Adar"], ["יורם רבין, יונתן לבני", "Yoram Rabin and Yonatan Livni"]])("%s matches %s", (h, l) => {
    expect(latinAuthorsMatch(h, l)).toBe(true);
  });
  it.each([["דוד פרידמן", "Daniel Friedmann"], ["מיכאל בירנהק", "M. Birnhack"], ["יורם רבין, יונתן לבני", "Yoram Rabin"]])("%s never matches %s", (h, l) => {
    expect(latinAuthorsMatch(h, l)).toBe(false);
  });
  it("completes from a record whose author is printed in English, keeping the Hebrew name", () => {
    const html = `<meta name="citation_title" content="${title}"><meta name="citation_author" content="Daniel Friedmann"><meta name="citation_journal_title" content="עיוני משפט"><meta name="citation_volume" content="ה"><meta name="citation_firstpage" content="463"><meta name="citation_date" content="1977">`;
    const r = resolveHebrewArticle(req(), readHebrewArticleRecord(req(), html, site));
    expect(r.fields).toMatchObject({ author: "דניאל פרידמן", journalName: "עיוני משפט", volume: "ה", firstPage: "463", year: "1977" });
  });
  it("an English record for Daniel never completes a citation for David", () => {
    const html = `<meta name="citation_title" content="${title}"><meta name="citation_author" content="Daniel Friedmann"><meta name="citation_journal_title" content="עיוני משפט"><meta name="citation_firstpage" content="463"><meta name="citation_date" content="1977">`;
    expect(resolveHebrewArticle(req("דוד פרידמן"), readHebrewArticleRecord(req("דוד פרידמן"), html, site)).fields.firstPage).toBeUndefined();
  });
});

describe("page chrome around a publication table", () => {
  const record = `<h1>${title}</h1><table><tr><th>מחבר</th><td>דניאל פרידמן</td></tr><tr><th>כתב עת</th><td>עיוני משפט</td></tr><tr><th>כרך</th><td>ה</td></tr><tr><th>עמודים</th><td>463–490</td></tr><tr><th>שנה</th><td>1977</td></tr></table>`;
  const chrome = `<dl><dt>תפריט</dt><dd>בית</dd></dl><table><tr><td>צור קשר</td></tr></table>`;
  it("reads the one author-bearing table despite menus and footers", () => {
    expect(resolveHebrewArticle(req(), readHebrewArticleRecord(req(), chrome + record + chrome, site)).fields).toMatchObject({ firstPage: "463", year: "1977" });
  });
  it("still refuses two publication tables", () => {
    const other = record.replace("463–490", "500–520");
    expect(resolveHebrewArticle(req(), readHebrewArticleRecord(req(), record + other, site)).fields.firstPage).toBeUndefined();
  });
});

describe("page-one running header", () => {
  const page = (header: string) => `${header}\n\n${title}\nמאת דניאל פרידמן\nתקציר\nדיון בעמ׳ 489.`;
  it("binds the journal header printed above the title", () => {
    const text = `עיוני משפט ה 463 (1977)\nכתב עת של הפקולטה\nגיליון מיוחד\n${title}\nמאת דניאל פרידמן\nתקציר`;
    expect(resolveHebrewArticle(req(), readHebrewArticleFirstPage(req(), text, pdf)).fields).toMatchObject({ journalName: "עיוני משפט", firstPage: "463", year: "1977" });
  });
  it("never promotes an internal page in the header", () => {
    expect(resolveHebrewArticle(req(), readHebrewArticleFirstPage(req(), page("עיוני משפט ה בעמ׳ 489 (1977)"), pdf)).fields.firstPage).toBeUndefined();
  });
  it("never reads a reference below the abstract", () => {
    const text = `${title}\nמאת דניאל פרידמן\nתקציר\nעיוני משפט ה 463 (1977)`;
    expect(resolveHebrewArticle(req(), readHebrewArticleFirstPage(req(), text, pdf)).fields.firstPage).toBeUndefined();
  });
});

import { unverifiedHebrewArticleSuggestion } from "../../supabase/functions/_shared/hebrewArticleEvidence";
describe("unverified search suggestion", () => {
  const proposal = { author: "דניאל פרידמן", articleTitle: title, journalName: "עיוני משפט", volume: "ה", firstPage: "463", year: 1977 };
  it("never fills the citation itself, only a separate suggestion", () => {
    const r = resolveHebrewArticle(req(), []);
    expect(r.fields.firstPage).toBeUndefined();
    expect(unverifiedHebrewArticleSuggestion(r, proposal)).toContain("463");
  });
  it("gives no suggestion when the proposal names another author", () => {
    expect(unverifiedHebrewArticleSuggestion(resolveHebrewArticle(req("דוד פרידמן"), []), proposal)).toBeUndefined();
  });
  it("gives no suggestion when the citation is already complete", () => {
    const html = `<meta name="citation_title" content="${title}"><meta name="citation_author" content="דניאל פרידמן"><meta name="citation_journal_title" content="עיוני משפט"><meta name="citation_volume" content="ה"><meta name="citation_firstpage" content="463"><meta name="citation_date" content="1977">`;
    expect(unverifiedHebrewArticleSuggestion(resolveHebrewArticle(req(), readHebrewArticleRecord(req(), html, site)), proposal)).toBeUndefined();
  });
});

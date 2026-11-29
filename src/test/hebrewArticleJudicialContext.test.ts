import { describe, expect, it } from "vitest";
import {
  collectHebrewArticleEvidence, createHebrewArticleRequest, resolveHebrewArticle, renderHebrewArticle,
  type ArticleEvidence,
} from "../../supabase/functions/_shared/hebrewArticleEvidence";

const author = "דניאל פרידמן";
const title = "עוד לפרשנות החקיקה הישראלית החדשה";
const citation = `${author}, "${title}"`;
// Minimal regression fixture transcribed from §8 of Aloni v. Arad. The
// preceding decision's pages and the article pinpoint must stay separate.
const aloni = `ראו רע"א 4928/00 עזרא נ' המועצה המקומית תל-מונד, פ"ד מז(5) 94, בע' 101-100; וכן ${citation} עיוני משפט ה (תשל"ו-תשל"ז) 463, בע' 489-488.`;
const sourceUrl = "https://court.gov.il/example";
const direct: ArticleEvidence = {
  fields: { author, articleTitle: title, journalName: "עיוני משפט", volume: "ה", firstPage: "463" },
  quote: "Original publication fixture: opening page 463",
  sourceUrl: "https://law.tau.ac.il/example",
  origin: "direct_record",
};
const run = (snippet: string, raw = `${author} "${title}"`, primary: ArticleEvidence[] = [], heading = "פסק דין", url = sourceUrl) => {
  const input = createHebrewArticleRequest(raw);
  const references = collectHebrewArticleEvidence(input, { year: 1975, firstPage: "618" }, [{ url, title: heading, snippet }], primary);
  return { references, resolution: resolveHebrewArticle(input, [...primary, ...references]) };
};

describe("bounded journal citations in judicial prose", () => {
  it.each([`${author} "${title}"`, `${author} ${title}`])("finds a complete citation after an explicit cue: %s", raw => {
    const { references, resolution } = run(`דיון אחר, עמ' 94. וראו לעניין זה ${citation} עיוני משפט ה 463 (1977). משפט נוסף.`, raw);
    expect(references).toHaveLength(1);
    expect(resolution.fields).toMatchObject({ author, articleTitle: title, firstPage: "463", year: "1977" });
    expect(references[0].quote).not.toContain("94");
  });

  it("recognizes Aloni's exact tuple only with direct corroboration, never converting a volume span into year", () => {
    expect(run(aloni).references).toEqual([]);
    const { references, resolution } = run(aloni, undefined, [direct]);
    expect(references).toHaveLength(1);
    expect(references[0].fields).toEqual(direct.fields);
    expect(resolution.provenance.firstPage?.sources).toEqual([direct.sourceUrl, sourceUrl]);
    expect(renderHebrewArticle(resolution)).toContain("[חסר: שנה]");
    expect(resolution.request.pinpoint).toBe("");
  });

  const abbreviated = `דיון אחר. וראו ד׳ פרידמן, "${title}" עיוני משפט ה 463 (1977).`;
  it.each([author, "דור פרידמן"])("warns when publication fields come from an initial: %s", name => {
    const { resolution } = run(abbreviated, `${name} "${title}"`);
    expect(resolution.fields).toMatchObject({ author: name, firstPage: "463", year: "1977" });
    expect(resolution.provenance.author?.status).toBe("supplied");
    expect(resolution.authorInitialOnly).toBe(true);
    expect(renderHebrewArticle(resolution)).toContain("לא אומת");
  });

  it("warns and withholds the fallback when a direct record names a different author", () => {
    const { resolution } = run(abbreviated, `דור פרידמן "${title}"`, [direct]);
    expect(resolution.fields.firstPage).toBeUndefined();
    expect(resolution.conflicts).toContain("author");
    expect(renderHebrewArticle(resolution)).toContain("סותרים");
  });

  it("can bind a confirmed author the existing way with a matching direct record", () => {
    const { resolution } = run(abbreviated, undefined, [direct]);
    expect(resolution.fields).toMatchObject({ author, year: "1977" });
    expect(resolution.authorInitialOnly).toBeUndefined();
  });

  it("keeps the bounded opening page separate from the pinpoint and does not invent the year", () => {
    const { resolution } = run(aloni.replace(author, "ד׳ פרידמן"));
    expect(resolution.fields).toMatchObject({ firstPage: "463" });
    expect(resolution.fields).not.toHaveProperty("year");
    expect(resolution.fields).not.toHaveProperty("hebrewYear");
    expect(resolution.request.pinpoint).toBe("");
    expect(renderHebrewArticle(resolution)).toContain("[חסר: שנה]");
  });

  it.each([
    [abbreviated, `משה פרידמן "${title}"`, sourceUrl],
    [abbreviated, `${author} "עוד לפרשנות החקיקה"`, sourceUrl],
    [abbreviated, `${author} "${title}"`, "https://example.com/aloni"],
    [abbreviated.replace("463", "בעמ׳ 489–488"), `${author} "${title}"`, sourceUrl],
    [abbreviated.replace("(1977)", ". משפט אחר (1977)"), `${author} "${title}"`, sourceUrl],
  ])("does not relax title, name, host or span checks: %s", (snippet, raw, url) => {
    expect(run(snippet, raw, [], "פסק דין", url).references).toEqual([]);
  });

  it.each([
    aloni.replace("463", "618"),
    `כך נקבע. וראו ${citation} עיוני משפט ה, בע' 489-488 (1977).`,
    `כך נקבע. וראו ${citation} עיוני משפט ה; 463 (1977).`,
    `כך נקבע. וראו ${citation} עיוני משפט ה\n 463 (1977).`,
    `כך נקבע. וראו ${citation} עיוני משפט ה 463. טקסט אחר (1977).`,
    `כך נקבע. וראו רחל פרידמן, "${title}" עיוני משפט ה 463 (1977).`,
    `כך נקבע. ${citation} עיוני משפט ה 463 (1977).`,
    aloni.replace("463, בע'", "463 (1977), בע'"),
  ])("rejects mismatched, unbounded, or ambiguous context: %s", snippet => {
    expect(run(snippet, undefined, [direct]).references).toEqual([]);
  });

  it("won't accept new complete in-sentence coordinates from a site claiming to be a court", () => {
    const snippet = `דיון קודם. וראו לעניין זה ${citation} עיוני משפט ה 618 (1975).`;
    expect(run(snippet, undefined, [], "פסק דין", "https://example.com/aloni").references).toEqual([]);
  });

  it("preserves the existing unquoted identity boundary for a multi-part author's name", () => {
    const name = "עומר י׳ פלד", article = "חישוב הנזק בתנאי אי ודאות";
    const { resolution } = run(`כך נקבע. וראו גם ${name}, "${article}" עיוני משפט לט 147 (2016).`, `${name} ${article}`);
    expect(resolution.fields).toMatchObject({ author: name, articleTitle: article, firstPage: "147" });
  });
});

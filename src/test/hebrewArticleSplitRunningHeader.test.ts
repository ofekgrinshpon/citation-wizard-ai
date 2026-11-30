import { expect, it } from "vitest";
import { createHebrewArticleRequest, resolveHebrewArticle } from "../../supabase/functions/_shared/hebrewArticleEvidence";
import { readHebrewArticleFirstPage } from "../../supabase/functions/_shared/hebrewArticlePdf";

// Bibliographic lines only, in the order emitted by the production extractor
// from the public TAU publisher copy. No article text or network dependency.
const title = "חישוב הנזק בתנאי אי־ודאות – התאמת הנתון הסטטיסטי למטרותיהם של דיני הפיצויים";
const author = "עומר י׳ פלד";
const page = [
  "147", "עיוני משפט לט", "188-147 ,2016", "חישוב הנזק בתנאי אי־ודאות —",
  "התאמת הנתון הסטטיסטי למטרותיהם של דיני", "הפיצויים*", "מאת", "עומר י׳ פלד**", "תקציר",
].join("\n");
const url = "https://law.tau.ac.il/known-journal/example.pdf";
function read(raw: string, text = page) {
  const request = createHebrewArticleRequest(raw);
  return resolveHebrewArticle(request, readHebrewArticleFirstPage(request, text, url));
}
it.each([true, false])("binds the three-line printed header to the correct wrapped title, quoted=%s", quoted => {
  const result = read(quoted ? `${author} "${title}"` : `${author} ${title}`);
  expect(result.fields).toMatchObject({ author, journalName: "עיוני משפט", volume: "לט", firstPage: "147", year: "2016" });
  expect(result.provenance.firstPage?.sources).toEqual([url]);
});
it.each([
  page.replace(/^147\n/, "148\n"),
  page.replace("188-147 ,2016", "בעמ׳ 147 ,2016"),
  page.replace("עיוני משפט לט", "כתב עת לא מוכר לט"),
  page.split("\n").slice(3).join("\n") + "\n147\nעיוני משפט לט\n188-147 ,2016",
])("does not let an unrelated number, unknown journal or body citation supply the opening page", text => {
  expect(read(`${author} "${title}"`, text).fields.firstPage).toBeUndefined();
});
it("does not match another author", () => {
  expect(read(`אדם פלד "${title}"`).fields.firstPage).toBeUndefined();
});

import { describe, expect, it } from "vitest";
import { collectHebrewArticleEvidence, createHebrewArticleRequest, resolveHebrewArticle, volumeKey } from "../../supabase/functions/_shared/hebrewArticleEvidence";

// Synthetic record, not evidence of current internet availability.
const raw = `עמרי ידלין "בזכות הצעת זכויות" משפטים לז 1, 7-8 (2007)`;
const resolve = (volume: string, notebook = "") => {
  const request = createHebrewArticleRequest(raw);
  const snippet = `מחבר: עמרי ידלין; כותרת: בזכות הצעת זכויות; כתב עת: משפטים; כרך: ${volume}${notebook ? `; חוברת: ${notebook}` : ""}; עמוד ראשון: 1; שנה: 2007`;
  return resolveHebrewArticle(request, collectHebrewArticleEvidence(request, {}, [{ url: "https://cris.tau.ac.il/en/publications/fixture", title: "בזכות הצעת זכויות", snippet }]));
};

describe("Hebrew article volume equivalence", () => {
  it("treats לז and 37 as the same volume", () => {
    expect(volumeKey("לז")).toBe(volumeKey("37"));
    expect(volumeKey("ל\"ז")).toBe("37");
    expect(volumeKey("לז")).not.toBe(volumeKey("38"));
  });
  it("does not flag לז against a record saying 37 with an extra issue, and keeps the printed volume", () => {
    const r = resolve("37", "1");
    expect(r.conflicts).not.toContain("volume");
    expect(r.conflicts).not.toContain("notebook");
    expect(r.fields.volume).toBe("לז");
  });
  it("still flags a real volume conflict (לז vs 38)", () => {
    expect(resolve("38").conflicts).toContain("volume");
  });
});

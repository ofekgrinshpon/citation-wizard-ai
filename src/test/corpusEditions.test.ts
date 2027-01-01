import { describe, expect, it } from "vitest";
import { classifyEdition, lawKey, requireDate } from "../../supabase/functions/legal-research-v2/corpus/editions.ts";

const name = "חוק הדוגמה (חלק כללי)";
describe("edition labels never imply a period of legal effect", () => {
  it.each([
    [name, undefined, "unknown"],
    [name + ", התשל״ג–1973", "https://fs.knesset.gov.il/7/law/7_lsr_123.pdf#page=1", "original"],
    [name, "https://fs.knesset.gov.il.example/7/law/7_lsr_123.pdf", "unknown"],
    [name, "https://he.wikisource.org/wiki/example", "consolidated"],
    [name + " [נוסח משולב]", undefined, "consolidated"],
    [name + " (נוסח ליום 31.12.2016)", undefined, "historical"],
    [name + " (נוסח היסטורי)", undefined, "historical"],
    [name + " (תיקון מס׳ 3), התשע״ז-2017", "https://he.wikisource.org/wiki/example", "amendment"],
    ["חוק לתיקון " + name + ", תשע״ז-2017", undefined, "amendment"],
  ])("classifies %s from %s as %s", (title, url, edition) => {
    expect(classifyEdition(title, url)).toMatchObject({ lawKey: name, edition });
  });
  it("retains the subject even when punctuation and year forms differ", () => {
    expect(lawKey("חוק־יסוד: הדוגמה, התשפ״ה–2025")).toBe("חוק-יסוד: הדוגמה");
    expect(lawKey(name)).not.toBe(lawKey("חוק הדוגמה (תרופות)"));
  });
  it("rejects dates that would roll into another month", () => {
    expect(requireDate("2024-02-29")).toBe("2024-02-29");
    for (const d of ["2023-02-29", "2024-13-01", "2022-1-1", "yesterday"]) expect(() => requireDate(d)).toThrow();
  });
});

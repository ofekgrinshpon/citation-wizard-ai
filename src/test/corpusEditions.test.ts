import { describe, expect, it } from "vitest";
import { classifyEdition, lawKey, requireDate, identifyTitle, titleYear } from "../../supabase/functions/legal-research-v2/corpus/editions.ts";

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


describe("act identity from the opening rather than cross references", () => {
  const page = (heading: string, label = name) =>
    'class="mw-parser-output"> הורדה מתוך ויקיטקסט, מאגר הטקסטים החופשי ' +
    label + " מתוך " + heading + " 2000123 ס״ח תשע״ט, 166 . 1. מבוא.";
  it.each(["תשל״ג–1973", "התשל״ג־1973", 'תשל"ג - 1973', "1973", "תשל״ג\u200F–1973"])(
    "resolves a corroborated short title with year %s", suffix => {
      const x = identifyTitle(name, page(name + ", " + suffix));
      expect(x).toMatchObject({year:1973,basis:"heading",warnings:[]});
      expect(lawKey(x.fullTitle)).toBe(lawKey(name));
      expect(titleYear(x.fullTitle)).toBe(1973);
    });
  it("keeps the enactment year separate from an appended version label", () => {
    expect(titleYear(name + ", 1973 (נוסח ליום 30.1.2020)")).toBe(1973);
    expect(titleYear(name + ", 1973 [נוסח משולב]")).toBe(1973);
    expect(titleYear(name + " (נוסח ליום 30.1.2020)")).toBeNull();
  });
  it("keeps conflicting catalogue and body versions out of dated results", () => {
    expect(identifyTitle(name + ", 1973", page(name + ", 1974", name + ", 1973")))
      .toMatchObject({year:null, basis:"conflict", warnings:["title_year_conflict"]});
    expect(identifyTitle(name + ", 1973", name + ", 1973\n1. דבר"))
      .toMatchObject({year:1973,basis:"corroborated"});
  });
  it.each([
    "1. לפי " + name + ", 1983", "דברי הסבר מתוך " + name + ", 1983",
    "תיקון תשע״ט–2019", name + " (תיקון מס׳ 2), התשע״ח-2018",
    "חוק הדוגמה (פרק אחר), 1973", page(name + ", 1973", "חוק מתחרה"),
    name + ", 19731", name + " (נוסח ליום 30.1.2020)", "א".repeat(1400) + name + ", 1973",
  ])("abstains when there is no matching leading title: %.40s", body => {
    expect(identifyTitle(name,body).year).toBeNull();
  });
});

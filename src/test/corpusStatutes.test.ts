import { describe, expect, it } from "vitest";
import { indexProvisions } from "../../supabase/functions/legal-research-v2/corpus/statutes.ts";

function slice(raw: string, section: string, subsection = "") {
  const p = indexProvisions(raw).spans.find(s => s.section === section && s.subsection === subsection);
  return p && raw.slice(p.start, p.end);
}

describe("Hebrew statute indexing with literal UTF-16 ranges", () => {
  it("locates all sixteen targets in four flat synthetic editions, including two different section 14s", () => {
    const examples = [
      { numbers: ["11", "33", "34", "35", "37", "45", "46", "47", "48", "50"],
        text: "חוק א 11. מטרות ההסדר (1) פרט ראשון (2) פרט נוסף. 33. בעלות בדוגמה. 34. תנאי הדוגמה. 35. הזמנה (א) צד אחד. (ב) צד שני. 37. העברה. 45. ייחוס (א) דוגמה. (ב) חריג. 46. זכות (1) פירוט. 47. מעשה. 48. מחדל. 50. הגבלה [תיקון: תשע״ט] (א) כלל. (א1) חריג (1) אחד (2) שני. (ב) מקרה נוסף." },
      { numbers: ["7", "25ח", "25יד", "25טו"],
        text: "חוק ב 7. דירה [תיקון: תשע״ז] דין הפגם לדוגמה. 25ח. תיקון הליקוי (א) (1) כלל ראשון. (2) כלל אחר. (ב) על אף סעיף קטן (א) יקבעו הוראות. 25יד. התניה (1) בסעיף 25ח(א)(1) בלבד. 25טו. חריגים (א) דוגמה." },
      { numbers: ["14"], text: "חוק ג 14. כוונה (א) עניין אחד. (ב) לעניין סעיף קטן (א) יחול הסדר. (ג) סייג. (ד) כדי להבהיר." },
      { numbers: ["14"], text: "חוק ד 14. תשלומים [תיקון: תשע״ז־2] התנאי המיוחד לעניין זה." },
    ];
    for (const { text, numbers } of examples) {
      const { spans, warnings } = indexProvisions(text);
      expect(warnings).toEqual([]);
      expect(spans.filter(s => !s.subsection).map(s => s.section)).toEqual(numbers);
      expect(new Set(spans.map(s => [s.section, s.subsection].join(":"))).size).toBe(spans.length);
      for (const span of spans) {
        expect(span.end).toBeGreaterThan(span.start);
        expect(span.end).toBeLessThanOrEqual(text.length);
        const key = span.subsection.split("/").pop();
        expect(text.slice(span.start, span.end).startsWith(key ? "(" + key + ")" : span.section + ".")).toBe(true);
      }
    }
    expect(slice(examples[0].text, "50", "א1")).toBe("(א1) חריג (1) אחד (2) שני.");
    expect(slice(examples[0].text, "50", "א1/2")).toBe("(2) שני.");
    expect(slice(examples[1].text, "25ח", "א/2")).toBe("(2) כלל אחר.");
    expect(slice(examples[1].text, "25ח", "ב")).toContain("סעיף קטן (א)");
    expect(slice(examples[2].text, "14", "ב")).toBe("(ב) לעניין סעיף קטן (א) יחול הסדר.");
    expect(slice(examples[3].text, "14", "ב")).toBeUndefined();
  });

  it("preserves source text through directional controls, astral characters, CRLF and NBSP", () => {
    const first = "14. כותרת\r\n(א) 🟢\u00a0דוגמה.\r\n(ב) הוראה נוספת.";
    const raw = "📙 כותרת\r\n\u200f" + first + "\r\n15. תיקון.";
    expect(slice(raw, "14")).toBe(first);
    expect(slice(raw, "14", "א")).toBe("(א) 🟢\u00a0דוגמה.");
    expect(slice(raw, "14", "ב")).toBe("(ב) הוראה נוספת.");
    expect(slice(raw, "15")).toBe("15. תיקון.");
  });

  it("handles numbered lines, article suffixes and nested Hebrew points after a numeric item", () => {
    const raw = "חוק לדוגמה\n19א1. אופן הביצוע (1) לפי הנדרש – (א) דבר אחד (ב) דבר שני (2) חלופה.\n20 (א) דוגמה.\n(ב) תוספת.";
    expect(slice(raw, "19א1", "1/ב")).toBe("(ב) דבר שני");
    expect(slice(raw, "20", "א")).toBe("(א) דוגמה.");
  });

  it("excludes references, ranges, dates, decimals and markers following an amendment instruction", () => {
    const raw = "ביום 12.7.2021. הסכום 20.50 ש״ח. לפי סעיף 14. ההפניה היא לסעיף 7. " +
      "1. תיקון סעיף 13. בסעיף 13 יבוא: 18. הוראה (א) לדוגמה בלבד. 2. תחילה לפי סעיף 25יד. במועד שייקבע.";
    expect(indexProvisions(raw).spans.map(s => s.section)).toEqual(["1", "2"]);
    expect(indexProvisions(raw).warnings).toContain("embedded_amendment");
    expect(indexProvisions("לפי סעיף 14(ב), סעיפים 25יד–25טו, סעיף 14. לא חל.").spans).toEqual([]);
  });

  it("keeps a semicolon list inside its provision", () => {
    const raw = "4. יש להמציא את כל אלה: 1. מסמך; 2. אישור; 3. חותמת. 5. תחילה מיידית.";
    expect(indexProvisions(raw).spans.map(s => s.section)).toEqual(["4", "5"]);
    expect(slice(raw, "4")).toContain("3. חותמת.");
    expect(indexProvisions("5. כל אלה: 1. דוגמה. 2. דוגמה. 6. סוף.").spans.map(s => s.section)).toEqual(["5", "6"]);
  });

  it("separates prefixed headings and adjacent sub-markers without absorbing citations or quantities", () => {
    const raw = "סעיף 11. תחולה (א)(1) נוסח אחד. (2) נוסח שני. (ב) בתוך שלושה (3) ימים.\nסעיף 12. דוגמה לפי סעיפים 1, 4, 8. תחולה לסעיף-קטן (א) בלבד.";
    expect(slice(raw, "11", "א/1")).toBe("(1) נוסח אחד.");
    expect(slice(raw, "11", "ב")).toBe("(ב) בתוך שלושה (3) ימים.");
    expect(indexProvisions(raw).spans.map(s => s.section + s.subsection)).toEqual(["11", "11א", "11א/1", "11א/2", "11ב", "12"]);
  });

  it("ignores table of contents and stops before an appendix or wiki footer", () => {
    const raw = "תוכן העניינים 1. מטרה 2. תחילה פרק א 1. המטרה המפורטת. 2. תחילה מיידית. תוספת ראשונה (סעיף 1) 1. מסמך.";
    expect(slice(raw, "1")).toBe("1. המטרה המפורטת.");
    expect(slice(raw, "2")).toBe("2. תחילה מיידית.");
    expect(indexProvisions("תוכן עניינים 1. מטרות 2. תחילה").spans).toEqual([]);
    expect(slice("1. חומר מלא. אזהרה : המידע בוויקיטקסט 2. הערה", "1")).toBe("1. חומר מלא.");
  });

  it("never picks a winner for repeated sections or descendants of duplicated markers", () => {
    const raw = "1. כותרת. 2. שורה. 2. שורה אחרת. 3. פירוט (א) לעניין זה (1) תנאי. (א) נתון אחר. (ב) זמין.";
    const { spans, warnings } = indexProvisions(raw);
    expect(warnings).toEqual(["duplicate_section", "duplicate_subsection"]);
    expect(spans.map(s => s.section + s.subsection)).toEqual(["1", "3", "3ב"]);
    expect(slice(raw, "1")).toBe("1. כותרת.");
  });

  it("does not create markers for an empty body or unnumbered commentary", () => {
    for (const raw of ["", " ", "הערה לגבי סעיף 14(א) בחוק.", "החוק פורסם ביום 12.4.2017."]) {
      expect(indexProvisions(raw).spans).toEqual([]);
    }
  });

  it("bounds candidate growth and handles long lines without recursive scans", () => {
    expect(indexProvisions("1. " + "דוגמה ".repeat(90_000) + "2. סוף.").spans).toHaveLength(2);
    expect(indexProvisions("1. כותרת. ".repeat(10_001))).toEqual({ spans: [], warnings: ["too_many_sections", "no_sections"] });
    expect(indexProvisions("1. כותרת " + "(א) נתון. ".repeat(2_001)).warnings).toContain("too_many_subsections");
  });
});

import { describe, expect, it } from "vitest";
import { indexProvisions } from "../../supabase/functions/legal-research-v2/corpus/statutes.ts";

// Synthetic flat, bidirectional and multiline examples only.
function passages(raw: string, section: string) {
  const { spans } = indexProvisions(raw);
  const selected = spans.filter(p => p.section === section);
  const map = new Map(selected.map(p => [p.subsection, raw.slice(p.start, p.end)]));
  expect(map.size).toBe(selected.length);
  for (const p of selected) {
    expect(p.subsection.split("/").length).toBeLessThanOrEqual(2);
    if (!p.subsection) continue;
    const parent = p.subsection.includes("/") ? p.subsection.split("/")[0] : "";
    expect(map.get(parent)).toContain(map.get(p.subsection));
  }
  return map;
}

describe("literal provision boundaries in imported statutes", () => {
  it.each(["”מונח“", "“מונח”", "«מונח»", "״מונח״"])("preserves a typographic definition %s", quoted => {
    const def = "(ד) " + quoted + " פירושו דוגמה.";
    const text = "📘 14. הוראות (ג) דוגמה קודמת.\u00a0\u200f" + def + " 15. סיום.";
    const p = passages(text, "14");
    expect(p.get("ג")).toBe("(ג) דוגמה קודמת.");
    expect(p.get("ד")).toBe(def);
    expect(passages("1. " + quoted + " הוא שם.", "1").get("")).toBe("1. " + quoted + " הוא שם.");
  });

  it("keeps a third level inside the child and identifies the genuine following parent", () => {
    const list = "(1) רשימה: (א) אדום; (ב) כתום; (ג) צהוב; (ד) ירוק; (ה) כחול;";
    const outer = "(א) הוראות " + list + " (2) מקרה שני; (3) מקרה שלישי.";
    const second = "(ב) חלופה נפרדת.";
    const raw = "8טו. דוגמה " + outer + " " + second + " (ג) נוסח נוסף. פרק ב׳: פעולות 9. כלל.";
    const p = passages(raw, "8טו");
    expect([...p.keys()]).toEqual(["", "א", "א/1", "א/2", "א/3", "ב", "ג"]);
    expect(p.get("א")).toBe(outer);
    expect(p.get("א/1")).toBe(list);
    expect(p.get("ב")).toBe(second);
    expect(p.get("ג")).toBe("(ג) נוסח נוסף.");
    expect(p.get("")).toBe(raw.slice(0, raw.indexOf(" פרק")));
  });

  it("also recognizes a numeric sublist inside a Hebrew point", () => {
    const raw = "10. דוגמה (1)(א) האפשרויות – (1) אחד; (2) שני; (ב) חלופה. (2) מסקנה.";
    const p = passages(raw, "10");
    expect(p.get("1/א")).toBe("(א) האפשרויות – (1) אחד; (2) שני;");
    expect(p.get("2")).toBe("(2) מסקנה.");
  });

  it.each([
    "(א) אחד; (ב) שני.",
    "(א) אחד; (ג) שלישי; (2) המשך.",
    "(א) אחד; (ב) שני; (4) קפיצה.",
  ])("withholds uncertain nested paths but keeps the full section for review", ending => {
    const section = "8. פירוט (א)(1) אלה: " + ending;
    const raw = section + " 9. הוראה (א) תקינה.";
    expect(indexProvisions(raw).warnings).toContain("ambiguous_nested_list");
    expect([...passages(raw, "8")]).toEqual([["", section]]);
    expect(passages(raw, "9").get("א")).toBe("(א) תקינה.");
  });

  it.each(["פרק י״ב: הוצאות", "חלק ג: עניינים", "סימן ו׳: שמירה"])("ends a passage before %s", heading => {
    const provision = "7. מונח (א) עיון לפי פרק ג׳ לחוק.";
    const raw = provision + " " + heading + " 8. המשך.";
    const p = passages(raw, "7");
    expect(p.get("")).toBe(provision);
    expect(p.get("א")).toBe("(א) עיון לפי פרק ג׳ לחוק.");
    expect(passages(raw, "8").get("")).toBe("8. המשך.");
  });

  it("recognizes a separate heading line without terminal punctuation", () => {
    const raw = "5. הוראות\r\n(ב) פסקה\r\nפרק ב׳: חריגים\r\n6. תחילה.";
    expect(passages(raw, "5").get("ב")).toBe("(ב) פסקה");
  });

  it("does not confuse gazette pages or alternative cross-references with sections", () => {
    const raw = "ס״ח התשע״ט, 34ב , 85 . תוכן עניינים פרק א׳: הוראות " +
      "1. עניין כאמור בסעיפים 9 או 11א . (ב) המשך. 11א. מטרה.";
    expect(indexProvisions(raw).spans.map(p => p.section)).toEqual(["1", "1", "11א"]);
    expect(passages(raw, "1").get("ב")).toBe("(ב) המשך.");
    expect(passages(raw, "11א").get("")).toBe("11א. מטרה.");
  });

  it.each(["[תיקון: תשפ״א] תוספת ראשונה (סעיף 3) 1. נספח.", "נתקבל בכנסת ביום י׳ בשבט.", "התקבל בכנסת ביום אחר."])(
    "does not absorb a marked schedule or vote footer", suffix => {
      const raw = "3. הוראה (א) דוגמה. " + suffix;
      const p = passages(raw, "3");
      expect(p.get("א")).toBe("(א) דוגמה.");
      expect(indexProvisions(raw).spans.every(v => v.section === "3")).toBe(true);
    },
  );
});

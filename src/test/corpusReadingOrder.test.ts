import { describe, expect, it } from "vitest";
import { readingOrder } from "../../supabase/functions/legal-research-v2/corpus/readingOrder.ts";

describe("derived Hebrew PDF reading order", () => {
  it.each([
    ["אזרחיים לערעורים משפט כבית בשבתו העליון המשפט בבית",
      "בבית המשפט העליון בשבתו כבית משפט לערעורים אזרחיים"],
    ["לעבודה האזורי הדין בית", "בית הדין האזורי לעבודה"],
    ["של דינו לפסק 173-172 בפסקאות כאמור הערעור את לקבל אחד-פה הוחלט",
      "הוחלט פה-אחד לקבל את הערעור כאמור בפסקאות 173-172 לפסק דינו של"],
    ["עבירות משלוש המערער את לזכות יש", "יש לזכות את המערער משלוש עבירות"],
    [".הבקשה את לדחות מקום אין", "אין מקום לדחות את הבקשה."],
    ["הבקשה את לדחות מקום אין.", "אין מקום לדחות את הבקשה."],
    ["  .הבקשה  את לדחות יש  ", "  יש לדחות את  הבקשה.  "],
    [".(12.11.2022) ,היום ניתן", "ניתן היום, (12.11.2022)."],
  ])("reorders strongly supported physical lines only, %s", (raw, view) => {
    const x = readingOrder(raw);
    expect(x.status).toBe("reordered");
    expect(x.text).toBe(view);
    expect(x.changes).toEqual([{ start: 0, end: raw.length }]);
    expect(x.warnings).toContain("reordered_for_discovery_only");
    expect(readingOrder(x.text).text).toBe(x.text);
  });

  it("keeps raw line boundaries, offsets and LTR islands with non-BMP characters", () => {
    const start = "📄 בית המשפט המחוזי\r\n";
    const raw = "ABC Corp v. DEF Ltd. 12/345 45.6% $1,200 08-03-2001 הערעור את לקבל יש";
    const end = "\f\nע״א 982/99\nנגד\r\nהוחלט פה-אחד לדחות את הבקשה";
    const input = start + raw + end;
    const out = readingOrder(input);
    expect(out.changes).toEqual([{ start: start.length, end: start.length + raw.length }]);
    expect(out.text).toBe(start + "יש לקבל את הערעור ABC Corp v. DEF Ltd. 12/345 45.6% $1,200 08-03-2001" + end);
    expect(input.slice(out.changes[0].start, out.changes[0].end)).toBe(raw);
    expect(out.text.length).toBe(input.length);
  });

  it.each([
    "", "12345-06-19 01/01/2023", "Long v. Short, 123 U.S. 450, 1999",
    "בית המשפט העליון בשבתו כבית משפט לערעורים פליליים",
    "בפני כבוד השופטת פלונית", "ע״א 123/99", "הוחלט ברוב דעות לקבל את הערעור.",
    "ניתן היום, 15.7.2007", "הסכם שכירות למגורים", "נשמע את טענות הצדדים ביום הקבוע.",
    "הוחלט פה-אחד לדחות את הבקשה", "תיק 53/22 – עליון", "אין לקבל את הערעור",
  ])("does not change already readable material, %s", raw => {
    expect(readingOrder(raw)).toEqual({ status: "unchanged", text: raw, changes: [], warnings: [] });
  });

  it.each([
    "היום ניתן", "המשפט בבית", "היום ניתן לבחון את המצב",
    "העליון המשפט בבית (הערה נלווית)", "המשפט בבית מסמך המשפט בבית",
    "העליון המשפט בבית וגם בית הדין האזורי לעבודה", "ןוילעה טפשמה תיבב",
    "העליון המשפט בבית\t123", "העליון המשפט בבית\u202e", "העליון המשפט בבית".repeat(80) + " ".repeat(300),
  ])("abstains on weak, conflicting, mirrored or unbounded lines, %s", raw => {
    expect(readingOrder(raw)).toMatchObject({ status: "review", text: raw, changes: [] });
  });

  it("does not propagate reversed direction into adjacent prose", () => {
    const mixed = "המחוזי המשפט בבית\nהסכם ההלוואה נחתם ביום שישי.\nהיום ניתן\nהערעור את לדחות יש";
    const out = readingOrder(mixed);
    expect(out.text).toBe("בבית המשפט המחוזי\nהסכם ההלוואה נחתם ביום שישי.\nהיום ניתן\nיש לדחות את הערעור");
    expect(out.changes).toHaveLength(2);
    expect(out.warnings).toContain("ambiguous_reading_order");
  });
});

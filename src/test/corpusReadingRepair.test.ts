import { describe, expect, it } from "vitest";
import { readingOrder } from "../../supabase/functions/legal-research-v2/corpus/readingOrder.ts";

const anchor = "הבקשה את לדחות יש";
const next = "המשיבה תשיב :משמע .שולמו שכבר הכספים";
const fixed = "הכספים שכבר שולמו. משמע: תשיב המשיבה";

describe("Hebrew PDF judgment discovery view", () => {
  it("corroborates a marked run only from an independently supported neighbor", () => {
    expect(readingOrder(next)).toMatchObject({ status: "review", text: next });
    const prefix = "📃\r\n";
    const raw = prefix + anchor + "\r\n" + next + "\n" + next;
    const result = readingOrder(raw);
    const start = prefix.length + anchor.length + 2;
    expect(result.text).toBe(prefix + "יש לדחות את הבקשה\r\n" + fixed + "\n" + next);
    expect(result.changes).toEqual([
      { start: prefix.length, end: start - 2 },
      { start, end: start + next.length },
    ]);
    expect(result.warnings).toContain("ambiguous_reading_order");
    expect(result.warnings).toContain("reordered_for_discovery_only");
    expect(readingOrder(result.text).text).toBe(result.text);
  });

  it("also recognizes an independent anchor following a visual run", () => {
    expect(readingOrder(next + "\u2028" + anchor).text).toBe(fixed + "\u2028יש לדחות את הבקשה");
  });

  it.each(["\n\n", "\r\n \r\n", "\f", "\u2029"])("stops at a boundary %j", separator => {
    expect(readingOrder(anchor + separator + next).text).toBe("יש לדחות את הבקשה" + separator + next);
  });

  it.each([
    "המשפט בבית הספר עורר עניין",
    "הסכום ,שנקבע לפיצוי שולם",
    "היום ניתן ,למשל ,לבחון",
    "בית המשפט המחוזי ,הודיע :היום",
    "הערעור את לדחות יש\tהערה",
    "הערעור את לדחות יש | סעיף נוסף",
    "הערעור את לדחות יש (בעניין אחר)",
    "הערעור את לדחות יש \u2067",
    "הערעור את לדחות יש ובית המשפט ציין",
    "הסכום :התשלום ,הוסכם XYZ",
    "המשפט בבית המשפט בבית",
  ])("does not impose surrounding direction on mixed or weak evidence %s", line => {
    const result = readingOrder([anchor, line, anchor].join("\n"));
    expect(result.text.split("\n")[1]).toBe(line);
    expect(result.changes).toHaveLength(2);
  });

  it.each([
    ["הנאשם את לזכות יש , כנה על ההחלטה את ולהותיר",
      "יש לזכות את הנאשם , ולהותיר את ההחלטה על כנה"],
    ["אין לקבל את הבקשה ; הערעור את לדחות יש",
      "אין לקבל את הבקשה ; יש לדחות את הערעור"],
    ["השבה על להורות יש .", "יש להורות על השבה ."],
    ["הצדדים טענות את לשמוע לנכון מצאנו.19", "19.מצאנו לנכון לשמוע את טענות הצדדים"],
    ["32 .העתירה את לדחות יש", "32 .יש לדחות את העתירה"],
    [".0.25 של בשיעור התביעה את לקבל יש", "יש לקבל את התביעה בשיעור של 0.25."],
    ["1.25 של בשיעור התביעה את לקבל יש", "יש לקבל את התביעה בשיעור של 1.25"],
    ["דין בעורך להיוועץ זכותה בדבר", "בדבר זכותה להיוועץ בעורך דין"],
    ["הוגן פלילי להליך בזכות מהותית פגיעה", "פגיעה מהותית בזכות להליך פלילי הוגן"],
    ["התורם האשם בעניין דעות ברוב נקבע", "נקבע ברוב דעות בעניין האשם התורם"],
  ])("keeps clauses, paragraph labels and numbers in their own positions for %s", (input, expected) => {
    const result = readingOrder(input);
    expect(result.text).toBe(expected);
    expect(result.text.length).toBe(input.length);
    expect([...result.text].sort()).toEqual([...input].sort());
    expect(result.changes).toEqual([{ start: 0, end: input.length }]);
    expect(readingOrder(result.text).text).toBe(result.text);
  });
});

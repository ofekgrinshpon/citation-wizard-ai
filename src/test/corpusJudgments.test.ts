import { describe, expect, it } from "vitest";
import { docketKey, judgmentFacts, proceedingKey } from "../../supabase/functions/legal-research-v2/corpus/judgments.ts";

describe("judgment discovery keys", () => {
  it.each([
    ['ע"פ 5121/98', "5121/98", "עפ"],
    ['ע״פ 05121-98', "5121/98", "עפ"],
    ['ע”פ 5121־1998', "5121/98", "עפ"],
    ['עא 2274 / 21', "2274/21", "עא"],
    ["CA 2274–21", "2274/21", "עא"],
    ["\u200fבג״ץ 55/03", "55/03", "בגץ"],
    ['ת״א (שלום חיפה) 122/9/2021', "122-09-21", "תא"],
    ['סע"ש 4000-01-24', "4000-01-24", "סעש"],
    ["000123 – 03 – 20", "123-03-20", ""],
    ["5121-98", "5121/98", ""],
  ])("recognizes %s", (key, number, prefix) => {
    expect(docketKey(key)).toBe(number);
    expect(proceedingKey(key)).toBe(prefix);
  });

  it("retains proceeding identity and does not collapse different filing months", () => {
    expect(proceedingKey("רע״א")).toBe("רעא");
    expect(proceedingKey('ע"פ')).not.toBe(proceedingKey('ע"א'));
    expect(docketKey("123-02-23")).not.toBe(docketKey("123-03-23"));
    expect(docketKey("123-02-23")).not.toBe(docketKey("123/02"));
  });

  it.each(["", "0/21", "1234567/20", "בדיוני 123/21", "4-3", "12/222", "44-00-23",
    "22-13-20", "23-2-199", "4-01-24-7", "12/2001/04", "12.1.2021", "13/22x",
    "12/02-22", "ע״פ 5121/98 ו-400/23", "להשוואה ע״פ 5121/98", "עמ׳ 13-21", "112/22.1",
  ])("does not allow a token fragment or an unrelated reference in %s", key => {
    expect(docketKey(key)).toBeNull();
  });
});

describe("derived judgment metadata", () => {
  it("recovers a missing field from the typed caption of a long, rearranged judgment", () => {
    const input = Object.freeze({
      title: 'ע"פ 5121-98 - פלוני נ׳ המדינה',
      case_number: null,
      content: 'ע" פ5121/98 פלוני\n' + "טקסט לבדיקת העמוד האחרון\n".repeat(10_000) +
        'היום ניתן ,ו \'התשס באייר" ו)4.5.2006 .(\n',
    });
    expect(judgmentFacts(input)).toEqual({
      dockets: [{ number: "5121/98", proceeding: "עפ" }], decisionDate: "2006-05-04", warnings: [],
    });
  });

  it("distinguishes an appealed decision from the signed appellate date in PDF order", () => {
    const input = Object.freeze({
      title: 'ע"א 2274/21 צד א נ׳ צד ב פסק דין (18.02.2021)',
      case_number: 'ע"א 2274/21', decision_date: "18.02.2021",
      content: 'אזרחיים לערעורים משפט כבית בשבתו העליון המשפט בבית\n2274/21 א"ע\nשופט כבוד\n' +
        'ערעור על ת"א 10000-02-19 מיום 18.2.2021\n.(1.1.2023) ג"התשפ בטבת \'ח ,היום ניתן\n67',
    });
    expect(judgmentFacts(input)).toEqual({
      dockets: [{ number: "2274/21", proceeding: "עא" }],
      decisionDate: "2023-01-01", warnings: ["decision_date_conflict"],
    });
    expect(input.decision_date).toBe("18.02.2021");
  });

  it("can get a unique case from the first typed header with no candidates in metadata", () => {
    const result = judgmentFacts({ title: "הכרעה",
      content: 'בבית המשפט העליון\nרע״א 1432/21\nלפני\nע"א 450/15\nניתן היום, י״ג באדר התשפ״ד (22.3.2024).\n' });
    expect(result).toEqual({
      dockets: [{ number: "1432/21", proceeding: "רעא" }], decisionDate: "2024-03-22", warnings: [],
    });
  });

  it("does not infer a judgment date from metadata or unrelated body dates", () => {
    const result = judgmentFacts({ title: "פסק דין (22.4.2020)", case_number: "122/19", decision_date: "2020-04-22",
      content: "הכרעה\nראו ע״א 744/10\nהדיון התקיים 2.3.2020\nפסק הדין ניתן ביום 2.3.2020 בבית המשפט המחוזי." });
    expect(result.dockets).toEqual([{ number: "122/19", proceeding: "" }]);
    expect(result.decisionDate).toBeNull();
    expect(result.warnings).toContain("docket_from_metadata_only");
    expect(result.warnings).toContain("missing_decision_date");
  });

  it("does not borrow a cited case from the discussion", () => {
    const result = judgmentFacts({ title: "פסק דין בהמשך לדיון בע״א 567/10",
      content: "דיון והכרעה\nע״א 567/10 הוא פסק דין העוסק בשאלה דומה." });
    expect(result.dockets).toHaveLength(0);
    expect(result.warnings).toContain("missing_docket");
  });

  it.each([
    { title: 'ע"א 456/21', content: 'ע"פ 456/21' },
    { title: 'ע"א 456/21', content: 'ע"א 456/20' },
    { title: 'ע"א 456/21', content: 'ע"א 456/21', case_number: "123/21" },
    { title: 'ע"א 456/21, ע"א 457/21', content: "" },
    { title: 'ע"א 456/21, 457/21', content: "" },
    { title: "", content: 'ע"א 456/21\nע"א 457/21\nלפני' },
  ])("quarantines distinct caption claims", row => {
    expect(judgmentFacts(row).dockets).toHaveLength(0);
    expect(judgmentFacts(row).warnings).toContain("ambiguous_docket");
  });

  it.each([
    ["ניתן היום, 29.2.2023", "invalid_decision_date"],
    ["ניתן היום, 30.13.2023", "invalid_decision_date"],
    ["ניתן היום, 31.12.2099", "invalid_decision_date"],
    ["ניתן היום, 1.1.2020", "date_before_filing"],
    ["ניתן היום, 1.1.2022", "date_before_filing"],
    ["ניתן היום, 1.1.2024\nניתן היום, 1.2.2024", "ambiguous_decision_date"],
    ["ניתן היום, 1.1.2024, להגשה עד 1.2.2024", "ambiguous_decision_date"],
    ["ניתן היום, הדיון נקבע לתאריך 2.3.2024", "invalid_decision_date"],
    ["ניתן היום, ללא תאריך", "invalid_decision_date"],
    ["ניתן היום, 1.1.2024\n" + "טקסט נוסף\n".repeat(300), "missing_decision_date"],
  ])("requires one valid signed date, with reason %s", (line, warning) => {
    const result = judgmentFacts({ title: 'ת"א 1234-04-22', content: line });
    expect(result.decisionDate).toBeNull();
    expect(result.warnings).toContain(warning);
  });
});

import { describe, expect, it } from "vitest";
import {
  QUICK_MAX_LENGTH, QUICK_MAX_PARTS, classifyQuickPart, isEuRegulation, isQuickReview, quickCutPoints, quickPartsAtOffsets,
  splitQuickInput, validateQuickParts, type QuickPart,
} from "../../supabase/functions/_shared/quickSplit";

const law = "חוק־יסוד: כבוד האדם וחירותו";
const penal = "חוק העונשין";
const court = 'ע"א 6821/93 בנק המזרחי נ׳ מגדל';
const eu = "Regulation (EU) 2016/679";
const ibid = "שם בס' 5 (1).";
const book = "Author: Jane Doe; Book: Synthetic Collection; Year: 2020";
const chapter = "Author: Jane Doe; Chapter: Quiet Rules; Collection: Synthetic Collection; First page: 12; Year: 2020";
const parallel = "Donoghue v Stevenson [1932] UKHL 100; [1932] AC 562 (HL)";
const wrapped = "ע״א 512/22\nפלוני נגד אלמוני\nפסק דין";
const source = (text: string): QuickPart => ({ text, kind: "source" });

// Recreate the observed shape, including a damaged parenthesis left by copy/paste.
const paste = `דו"ח ועדה, לעיל ה"ש 19; ס' 6 (א) לחוק השב"כ, לעיל ה"ש 21.
  עניין בן לוי, לעיל ה"ש 9; עניין המועצה, לעיל ה"ש 11.
  פלונית, לעיל ה"ש 13.
  ${eu} of the European Parliament and of the Council on the protection of natural persons with regard to the processing of personal data and on the free movement of such data (General Data Protection), 2016 O.J. (L 119) 1, art 6(1) (d)-(e) (להלן .(GDPR
  ${ibid}`;

describe("quick citation segmentation before classification", () => {
  it.each([
    law, court, "2016/679", "Jane Doe, The GDPR Revisited, 99 L. Rev. 12 (2024)",
    "Jane Doe\nA title in two parts\nVolume 14, Number 1, 2022",
    'אפרת כהן "על חירות ועל שוויון"\nמשפטים לה 1 (2005)',
    "shington Law Review\nVolume 79\nNumber 1 Symposium: Technology, Values, and\nthe Justice System\n2-1-2004\nPrivacy as Contextual Integrity\nHelen Nissenbaum",
    'אפרת כהן "כותרת; חוק העונשין" משפטים א (1990)',
    "יוסף כהן ״המשפט; על אחריות״ (1997)",
    "Jane Doe, “Law; a title”, 45 Law Review 2 (1964)",
    "O'Neil, 'Two; statutes' (2010)",
    'אפרת כהן ״על בג״ץ; חוק העונשין״ (2024)',
    "חוק העונשין (תיקון מס׳ 1 [סעיף 2; חוק הגנת הפרטיות]; התשפ״ד)",
    "א' כהן, ״שם; לעיל ה״ש 3״, משפטים (1999)",
    "חוק העונשין\nהתשל״ז–1977",
    "חוק העונשין\nס״ח 1981",
    "ע״א 123/99\nפלוני נ׳ אלמוני",
    wrapped, book, chapter, parallel,
    "Author: Jane Doe; Book: Synthetic Collection",
    "Title: Catch 22; Editor: Jane Doe; Year: 2021; Pinpoint: 15",
    "Author: Jane Doe; Chapter: Hidden Costs, Courts and Memory; Collection: Synthetic Collection 2020; First page: 12; Pinpoint: 15; Editor: Jane Doe; Year: 2020",
    "Author: Jane Doe; Article: Quiet Rules; Journal: Notes; Volume: 6; Year: 2020",
    "Maple v. Cedar, 2020 SCC 12; [2020] 2 S.C.R. 100 (Can.).",
    "Wattle v Harbour [2020] FCA 123; (2020) 270 FCR 10",
    "Brown v. Board of Education, 347 U.S. 483; 74 S. Ct. 686; 98 L. Ed. 873 (1954)",
    "א׳ כהן ׳חוק; חוק ב׳, משפטים (2000)",
    "שם המחבר: אפרת כהן\nשם הספר: המדריך",
    "GDPR: A Legal Analysis (2023)",
    "https://example.org/a;b?x=1&amp;y=2",
    "חוק החוזים\n(חלק כללי), התשל״ג-1973",
    "ע״א 6821/93, רע״א 1908/94 א נ׳ ב",
  ])("retains the existing single source path: %s", (raw) => {
    const parts = splitQuickInput(raw);
    expect(parts).toEqual([source(raw)]);
    expect(validateQuickParts(raw, parts)).toBe(true);
    expect(isQuickReview(raw, parts)).toBe(false);
  });

  it.each([
    ["ס׳ 6 לחוק העונשין", "; ", "ס׳ 5 לחוק הגנת הפרטיות"],
    [law, "; ", penal], [law, "\r\n  ", court], [penal, "؛", court],
    [book, "; ", law], [penal, "; ", chapter], [parallel, "; ", law],
    [wrapped, "\n", penal], [wrapped, "\n", court],
    [book, "; ", "Author: Lee Roe; Book: Another Collection; Year: 2022"],
    [chapter, "\n", "Author: Lee Roe; Book: Another Collection; Year: 2022"],
    [parallel, "; ", "Smith v Jones [2003] UKHL 12"],
    [book, "; ", "Jane Roe, A Book (2000)"],
    [penal, "\n", "משה לוי מבוא למשפט (2021)"],
    [law, ";\n", "Brown v. Board, 347 U.S. 483 (1954)"],
    ["Jane Doe, “Law; a title”, 45 L. Rev. 2 (1964)", "; ", "Jane Roe, A Book (2000)"],
    ['אפרת כהן "על חירות" משפטים (1999)', "; ", "משה לוי מבוא למשפט (2021)"],
    ["חוק לדוגמה (קבוצה [א; ב]; תיקון)", ";", eu],
    ['דו״ח, לעיל ה״ש 1', "; ", 'עניין כהן, לעיל ה"ש 2'],
  ])("proposes two independent items: %s and %s%s", (a, divider, b) => {
    const raw = "  " + a + divider + b + "  ";
    const parts = splitQuickInput(raw);
    expect(parts.map((p) => p.text)).toEqual([a, b]);
    expect(parts.map((p) => p.kind)).toEqual([classifyQuickPart(a), classifyQuickPart(b)]);
    expect(isQuickReview(raw, parts)).toBe(true);
    expect(validateQuickParts(raw, parts)).toBe(true);
  });

  it.each([eu, "GDPR", "Commission Implementing Regulation (EU) 2021/123", "תקנה (EU) 2016/679"])(
    "prevents EU input being routed as a docket: %s", (text) => {
      expect(isEuRegulation(text)).toBe(true);
      expect(isQuickReview(text, splitQuickInput(text))).toBe(true);
      expect(splitQuickInput(text)).toEqual([source(text)]);
    },
  );

  it.each(["שם", "שם.", "שם, בעמ׳ 13", ibid, "שם בס’ 5(1).", "שם בסע׳ 5(1).", "שם בסע’ 5(1).", "שם בפס‘ 4", "Ibid. at 23", "Id. at 2"])(
    "keeps a standalone ibid unpaid: %s", (text) => {
      expect(splitQuickInput(text)).toEqual([{ text, kind: "ibid" }]);
      expect(isQuickReview(text, splitQuickInput(text))).toBe(true);
      expect(validateQuickParts(text, [source(text)])).toBe(false);
    },
  );

  it.each(['לעיל ה"ש 3', 'כהן, לעיל ה״ש 2, בעמ׳ 5', "לעיל ה”ש 3", "Author, supra note 3", "לעיל הערה 5"])(
    "keeps detached references unpaid: %s", (text) => {
      expect(splitQuickInput(text)).toEqual([{ text, kind: "supra" }]);
      expect(validateQuickParts(text, [source(text)])).toBe(false);
    },
  );

  it("retains reference order before and after an EU source", () => {
    expect(splitQuickInput(`${eu}\n${ibid}`)).toEqual([source(eu), { text: ibid, kind: "ibid" }]);
    expect(splitQuickInput(`${ibid}; ${eu}`)).toEqual([{ text: ibid, kind: "ibid" }, source(eu)]);
  });

  it("rejects accidental AI or manual cuts inside a labelled work or parallel report", () => {
    for (const item of [book, chapter, parallel]) {
      const raw = item + "; שם בסע׳ 5(1).";
      const parts = [source(item), { text: "שם בסע׳ 5(1).", kind: "ibid" as const }];
      expect(splitQuickInput(raw)).toEqual(parts);
      const start = raw.indexOf("; ") + 2;
      expect(quickCutPoints(raw).some(point => point.end === start)).toBe(false);
      expect(quickPartsAtOffsets(raw, [start, item.length + 2])).toBeNull();
      expect(quickPartsAtOffsets(raw, [item.length + 2])).toEqual(parts);
    }
  });

  it("recognizes sentence-adjacent references without splitting abbreviations", () => {
    expect(splitQuickInput("GDPR. לעיל ה״ש 3")).toEqual([source("GDPR."), { text: "לעיל ה״ש 3", kind: "supra" }]);
    expect(splitQuickInput("GDPR. שם בס’ 5(1).")).toEqual([source("GDPR."), { text: "שם בס’ 5(1).", kind: "ibid" }]);
    expect(splitQuickInput("GDPR. supra note 3")).toEqual([source("GDPR."), { text: "supra note 3", kind: "supra" }]);
    expect(splitQuickInput("GDPR. שם בס׳ 5.")).toEqual([source("GDPR."), { text: "שם בס׳ 5.", kind: "ibid" }]);
    expect(splitQuickInput(ibid + " GDPR")).toEqual([{ text: ibid, kind: "ibid" }, source("GDPR")]);
    expect(splitQuickInput("שם. GDPR")).toEqual([{ text: "שם.", kind: "ibid" }, source("GDPR")]);
    expect(splitQuickInput("M. Cohen, Art. Title, 7 L. Rev. 9 (1999)")).toHaveLength(1);
  });

  it("keeps later laws after recovering a new reference across a damaged delimiter", () => {
    expect(splitQuickInput("GDPR (broken\nשם.\nחוק העונשין").map((p) => p.kind)).toEqual(["source", "ibid", "source"]);
  });

  it("retains the full damaged paste, with exactly one potentially billable source", () => {
    expect(paste).toHaveLength(424);
    const parts = splitQuickInput(paste);
    expect(parts.map((p) => p.kind)).toEqual(["supra", "supra", "supra", "supra", "supra", "source", "ibid"]);
    expect(isEuRegulation(parts[5].text)).toBe(true);
    expect(parts[6].text).toBe(ibid);
    expect(validateQuickParts(paste, parts)).toBe(true);
  });

  it.each(["חוק א (תיקון; חוק ב", 'מאמר "כותרת; חוק ב', "כותרת חופשית; חלק שני"])(
    "asks about uncertain text but does not blindly split: %s", (raw) => {
      const parts = splitQuickInput(raw);
      expect(parts).toEqual([{ kind: "unknown", text: raw }]);
      expect(isQuickReview(raw, parts)).toBe(true);
      expect(validateQuickParts(raw, parts)).toBe(true);
    },
  );

  it("retains unmatched text, and accepts manual splits and joins without rewriting it", () => {
    const raw = "מקטע לא ברור; חוק העונשין";
    const parts = splitQuickInput(raw);
    expect(parts).toEqual([{ kind: "unknown", text: "מקטע לא ברור" }, source(penal)]);
    expect(validateQuickParts(raw, parts)).toBe(true);
    expect(validateQuickParts(raw, [source(raw)])).toBe(true);
    expect(validateQuickParts(raw, [source("מקטע לא ברור"), source(penal)])).toBe(true);
    expect(validateQuickParts(raw, [source("מקטע לא ברור חוק העונשין")])).toBe(false);
  });
});

describe("ordered server-side coverage and proposal checks", () => {
  const raw = law + "; " + penal;
  it("rejects loss, insertion, substitution, kind forgery, duplication and reordering", () => {
    for (const parts of [
      [], [source(law)], [source(penal)], [source(penal), source(law)],
      [source(law), source(law), source(penal)], [source("חוק"), source(penal)],
      [source(law), source(penal + ".")], [{ text: law, kind: "ibid" as const }, source(penal)],
      [source(law), source(""), source(penal)],
    ]) expect(validateQuickParts(raw, parts)).toBe(false);
    expect(validateQuickParts("", [])).toBe(false);
  });

  it("rejects an over-limit paste or group without truncating the preview", () => {
    const large = "ח".repeat(QUICK_MAX_LENGTH + 1);
    expect(validateQuickParts(large, [source(large)])).toBe(false);
    const many = Array(QUICK_MAX_PARTS + 1).fill(penal).join("; ");
    const parts = splitQuickInput(many);
    expect(parts).toHaveLength(QUICK_MAX_PARTS + 1);
    expect(validateQuickParts(many, parts)).toBe(false);
  });

  it("rejects splitting a short ref or forcing it into a paid source", () => {
    const mixed = raw + "; " + ibid;
    expect(validateQuickParts(mixed, [source(raw), { text: ibid, kind: "ibid" }])).toBe(true);
    expect(validateQuickParts(mixed, [source(mixed)])).toBe(false);
    expect(validateQuickParts(mixed, [source(raw), source(ibid)])).toBe(false);
    expect(validateQuickParts(ibid, [{ text: "שם", kind: "ibid" }, source(ibid.slice(3))])).toBe(false);
  });

  it("only offers manual cuts outside a protected title, pinpoint and reference", () => {
    const input = 'חוק א (תיקון; חוק ב); שם בס׳ 5(1)';
    expect(quickCutPoints(input).map(({ end }) => input.slice(end))).toEqual([
      'א (תיקון; חוק ב); שם בס׳ 5(1)', '(תיקון; חוק ב); שם בס׳ 5(1)', 'שם בס׳ 5(1)',
    ]);
    expect(quickCutPoints(ibid)).toEqual([]);
  });

  it("accepts only ordered raw UTF-16 starts after unprotected separators", () => {
    const mixed = "  חוק 🏛️ (כותרת; חוק ב); " + penal + "\n" + ibid;
    const p = mixed.indexOf(penal);
    const r = mixed.indexOf(ibid);
    expect(quickPartsAtOffsets(mixed, [p, r])).toEqual(splitQuickInput(mixed));
    for (const cuts of [[p, p, r], [r, p], [p + 1, r], [p, r - 1], [p], [0], [mixed.indexOf("חוק ב"), r], [NaN]]) {
      expect(quickPartsAtOffsets(mixed, cuts)).toBeNull();
    }
  });
});

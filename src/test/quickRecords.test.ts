import { describe, expect, it } from "vitest";
import { euCitation, quickRecord } from "../../supabase/functions/citation-chat/quickRecords";
import { splitQuickInput } from "../../supabase/functions/_shared/quickSplit";

const regulation = "Regulation (EU) 2016/679";
const oj = "2016 O.J. (L 119) 1";
const title = "on the protection of natural persons with regard to the processing of personal data and on the free movement of such data";
const full = `${regulation} of the European Parliament and of the Council of 27 April 2016 ${title}, and repealing Directive 95/46/EC (General Data Protection Regulation)`;
const canonical = `${regulation}, ${oj}.`;

describe("quick EU citation from the pinned instrument", () => {
  it.each(["GDPR", regulation, "General Data Protection Regulation", full, canonical, `${full}, ${oj}.`])(
    "binds only an exact reference: %s", (raw) => {
      expect(quickRecord(raw)).toBe(canonical);
    },
  );

  it.each([
    [`${regulation} (GDPR)`, `${regulation}, ${oj} (GDPR).`],
    ["General Data Protection Regulation (GDPR), art. 5(1)", `${regulation}, art. 5(1), ${oj} (GDPR).`],
    [`${regulation} (להלן GDPR)`, `${regulation}, ${oj} (להלן: GDPR).`],
    ["GDPR, art 1", `${regulation}, art. 1, ${oj}.`],
    ["GDPR, Article 99", `${regulation}, art. 99, ${oj}.`],
    ["GDPR ס׳ 5 (1)", `${regulation}, art. 5(1), ${oj}.`],
    ["GDPR ס’ 5(1)", `${regulation}, art. 5(1), ${oj}.`],
    [`${regulation}, ${oj}, art 6(1) (d)-(e)`, `${regulation}, art. 6(1)(d)–(e), ${oj}.`],
    [`${regulation}, art. 5(1)–(2), ${oj}`, `${regulation}, art. 5(1)–(2), ${oj}.`],
  ])("keeps aliases and valid supplied pinpoints: %s", (raw, expected) => {
    expect(euCitation(raw)).toBe(expected);
    expect(euCitation(expected)).toBe(expected);
  });

  it("formats the damaged RTL paste without swallowing the following ibid", () => {
    const raw = `${regulation} of the European Parliament and of the Council ${title} (General Data Protection), ${oj}, art 6(1) (d)-(e) (להלן .(GDPR\n  שם בס' 5 (1).`;
    const parts = splitQuickInput(raw);
    expect(parts.map((part) => part.kind)).toEqual(["source", "ibid"]);
    expect(quickRecord(parts[0].text)).toBe(`${regulation}, art. 6(1)(d)–(e), ${oj} (להלן: GDPR).`);
    expect(quickRecord(parts[1].text)).toBeNull();
    expect(quickRecord(raw)).toBeNull();
  });

  it.each([
    "2016/679", "Regulation (EU) 2016/680", "Regulation (EU) 2016/6791", "Regulation (EC) 2016/679",
    "Regulation (EU) 2016/679 (Other)", "GDPR and another law", "GDPR (להלן: משהו)",
    "GDPR, 2015 O.J. (L 119) 1", "GDPR, 2016 O.J. (L 119) 12", "GDPR, 2016 O.J. (L 118) 1",
    "GDPR, 2016 O.J. (C 119) 1", `${regulation}, ${oj}, ${oj}`, "GDPR; חוק העונשין",
    full.replace("2016/679", "2016/678"), full.replace("27 April", "26 April"),
    "GDPR art. 100", "GDPR art. 0", "GDPR art. 05", "GDPR art. 5(0)", "GDPR art. 5(3)–(2)",
    "GDPR art. 6(1)(d)–(d)", "GDPR art. 6(1)(e)–(d)", "GDPR art. 6(1)(e)–(2)",
    "GDPR art. 6(1)–(d)", "GDPR art. 6(1)(zzz)", "GDPR art. 6(1)(d", "GDPR art. 5 6",
  ])("does not borrow or rewrite a conflicting or unsupported locator: %s", (raw) => {
    expect(quickRecord(raw)).toBeNull();
  });
});

describe("quick Israeli citations use the existing engine and the matched publication", () => {
  it.each([
    "חוק־יסוד: כבוד האדם וחירותו", "חוק יסוד כבוד האדם וחירותו", "חוק-יסוד:כבוד האדם וחירותו.",
  ])("identifies the exact basic law across equivalent hyphens: %s", (raw) => {
    expect(quickRecord(raw)).toBe('חוק-יסוד: כבוד האדם וחירותו, ס"ח 150.');
  });

  it.each(["חוק העונשין", "חוק העונשין, התשל״ז-1977"])("binds the penal law: %s", (raw) => {
    expect(quickRecord(raw)).toBe('חוק העונשין, התשל"ז–1977, ס"ח 226.');
  });

  it.each([
    "חוק העונשין, 1978", "חוק העונשין, התשל״ח-1977", "חוק העונשין, ס״ח 111",
    "חוק העונשין (תיקון 5)", "חוק יסוד כבוד האדם וחירותו, ס״ח 151",
    "חוק־יסוד: הכנסת", "הצעת חוק העונשין", "חוק העונשין; חוק אחר", "שם.",
  ])("does not supply an unrelated publication: %s", (raw) => {
    expect(quickRecord(raw)).toBeNull();
  });
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { lookupOfficialIsraeliLaw } from "../../supabase/functions/_shared/israeliLaw/officialLookup";
import { resolveIsraeliPrimaryLaw } from "../../supabase/functions/_shared/israeliLaw/resolver";
const raw = 'חוק העונשין, התשל״ז-1977, פרסום מקורי';
const title = 'חוק העונשין, התשל"ז-1977';
const baseRows: Record<string, unknown[]> = {
  KNS_Bill: [{ BillID: 11, StatusID: 118, Name: 'חוק העונשין (תיקון מס\' 90), התשס"ו-2006', PageNumber: 230 }],
  KNS_IsraelLawName: [{ Name: title, LawID: 2002251, IsraelLawID: 2000479, LawTypeID: 6002 }],
  KNS_IsraelLaw: [{ Name: title, IsraelLawID: 2000479, LawValidityDesc: "תקף" }],
  KNS_Law: [{ LawID: 2002251, TypeID: 6002, SubTypeID: 6041, Name: title, PublicationDate: "1977-08-04T00:00:00",
    PublicationSeriesDesc: "ספר החוקים", MagazineNumber: "864", PageNumber: "226" }],
  KNS_DocumentLaw: [{ LawID: 2002251, GroupTypeDesc: "חוק - פרסום ברשומות", FilePath: "https://fs.knesset.gov.il//9/law/9_lsr_311018.PDF" }],
};
const get = (overrides: Record<string, unknown> = {}) => (async (v: URL | string | Request, init?: RequestInit) => {
  const u = new URL(String(v)); const name = u.pathname.split("/").pop()!;
  expect(u.hostname).toBe("knesset.gov.il"); expect(init?.redirect).toBe("error");
  if (!(name in baseRows)) throw new Error(name);
  return Response.json(overrides[name] ?? { value: baseRows[name] });
}) as typeof fetch;
const target = resolveIsraeliPrimaryLaw(raw)!.lookupTarget!;
describe("official Israeli law runtime discovery", () => {
  it("completes an unseeded statute through its exact compiled-law relation", async () => {
    const got = await lookupOfficialIsraeliLaw(target, get());
    expect(resolveIsraeliPrimaryLaw(raw, got)).toMatchObject({
      publicationVerified: true, publication: { issue: 864, firstPage: 226, catalogUrl: expect.stringContaining("KNS_Law(2002251)") },
    });
  });
  it("keeps a current section citation short without losing the pinpoint", async () => {
    const local = resolveIsraeliPrimaryLaw("סעיף 301ג לחוק העונשין")!;
    const got = await lookupOfficialIsraeliLaw(local.lookupTarget!, get());
    const final = resolveIsraeliPrimaryLaw("סעיף 301ג לחוק העונשין", got)!;
    expect(final).toMatchObject({ pinpoint: "301ג", publicationVerified: false, status: "valid" });
    expect(final.citation).not.toContain("226");
  });
  it("does not verify a later section against the 1977 opening-page record", async () => {
    const query = "סעיף 301ג לחוק העונשין 1977 פרסום מקורי";
    const local = resolveIsraeliPrimaryLaw(query)!;
    const result = resolveIsraeliPrimaryLaw(query, await lookupOfficialIsraeliLaw(local.lookupTarget!, get()))!;
    expect(result).toMatchObject({status:"warning",publicationVerified:true,pinpoint:"301ג",publication:{issue:864,firstPage:226}});
    expect(result.citation).toBe(query);
    expect(result.reply).toContain("לא אומת שהסעיף מופיע בנוסח הפרסום הזה");
  });
  it("does not reinterpret a government bill as enacted law", () => {
    expect(resolveIsraeliPrimaryLaw("הצעת חוק העונשין (תיקון מס׳ 124) 2015")).toBeNull();
  });
  it("rejects another law's document and a same-page bill", async () => {
    const wrong = { ...baseRows.KNS_DocumentLaw[0] as Record<string, unknown>, LawID: 40 };
    expect(await lookupOfficialIsraeliLaw(target, get({ KNS_DocumentLaw: { value: [wrong] } }))).toEqual([]);
    expect(await lookupOfficialIsraeliLaw(target, get({ KNS_DocumentLaw: { value: [{ ...wrong, LawID: 2002251, GroupTypeDesc: "הצעת חוק לקריאה הראשונה" }] } }))).toEqual([]);
  });
  it("does not infer uniqueness from an incomplete response", async () => {
    expect(await lookupOfficialIsraeliLaw(target, get({ KNS_Bill: { value: [], "odata.nextLink": "more" } }))).toEqual([]);
  });
  it("does not search user URLs, supplied pages, or unknown input syntax", () => {
    for (const s of ["חוק העונשין https://example.com", 'חוק העונשין, ס"ח 12', "חוק העונשין (תיקון לא ידוע)"]) {
      expect(resolveIsraeliPrimaryLaw(s)?.lookupTarget).toBeUndefined();
    }
  });
});

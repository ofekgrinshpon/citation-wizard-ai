// @vitest-environment node
import { describe, expect, it } from "vitest";
import { relatedPublications, verifyPublication, readPublicationPages } from "../../supabase/functions/legal-research-v2/corpus/publications.ts";

const lease = "חוק השכירות והשאילה";
describe("published page references never certify an edition", () => {
  it("distinguishes transition text from the principal law", () => {
    const docs = relatedPublications(lease + ", תשל״א–1971");
    expect(docs.map(d=>d.form)).toEqual(["original","amendment"]);
    expect(docs[0].locators).not.toContain("16");
    expect(docs[1].locators).toContain("16(ב)");
    expect(docs[1].locators).toContain("embedded:25ח");
    expect(docs[1].locators).not.toContain("25ח");
    expect(docs.every(d=>d.discovery_only && d.coverage==="unreviewed")).toBe(true);
    const single=relatedPublications(lease+" (תיקון), התשע״ז–2017");
    expect(single).toEqual([docs[1]]);
    single[0].locators.push("unknown");
    expect(relatedPublications(lease)[1].locators).not.toContain("unknown");
  });
  it.each([lease+" (תיקון מס׳ 2)", lease+" (תיקון), 1996", lease+", 2018",
      "חוק השכירות", "חוק פיצויי פיטורים, 1999","חוק פיצויי פיטורים (תיקון)"])(
    "does not turn another law or amendment into a match for %s", title=>{
      expect(relatedPublications(title)).toEqual([]);
    });
  it("links the general approval separately", () => {
    const related = relatedPublications("חוק פיצויי פיטורים");
    expect(related).toHaveLength(1);
    expect(related[0].form).toBe("approval");
    expect(relatedPublications(related[0].title)).toEqual(related);
    expect(related[0].locators).toContain("2(א)");
  });
  it("withholds changed, empty, mislabeled and unknown material",async()=>{
    const deny = async () => { throw Error("Must not parse unrecognized bytes"); };
    const fake = new TextEncoder().encode("%PDF-1.7\nsome other revision");
    for(const id of ["7_lsr_209679","20_lsr_389390","labor-general-approval","unknown"]) {
      expect(await readPublicationPages(id,fake,["7"],deny)).toBeNull();
      expect(await verifyPublication(id,fake)).toBeNull();
      expect(await verifyPublication(id,new Uint8Array())).toBeNull();
    }
  });
});

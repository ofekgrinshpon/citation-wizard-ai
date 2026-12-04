import { describe, expect, it } from "vitest";
import { foreignFreeformSourceType } from "@/lib/citationPlanner";
import { isJournalCoverBylineStub } from "@/lib/citationUtils";
import { preparePastedCitation } from "@/lib/pastedCitationAdapter";
import { parseForeignJournalCover } from "../../supabase/functions/_shared/foreignArticle";
import { buildPastedCitation } from "../../supabase/functions/_shared/pastedCitation";
import { validateCitationInput } from "@/lib/citationInputValidation";

const cover = "shington Law Review\nVolume 79\nNumber 1 Symposium: Technology, Values, and\nthe Justice System\n2-1-2004\nPrivacy as Contextual Integrity\nHelen Nissenbaum";

describe("copied journal article cover", () => {
  it("routes to article lookup without trusting the clipped journal or making up a page", () => {
    expect(validateCitationInput(cover).valid).toBe(true);
    expect(foreignFreeformSourceType(cover)).toBe("foreign_journal_article");
    expect(preparePastedCitation(cover).local).toBeNull();
    expect(buildPastedCitation(cover)).toMatchObject({ sourceKind: "journal_article", route: "existing", candidates: { docket: [] } });
    expect(parseForeignJournalCover(cover)).toEqual({
      authors: "Helen Nissenbaum", articleTitle: "Privacy as Contextual Integrity", volume: "79", year: "2004",
    });
  });
  it("only identifies the cover byline as a stub, not complete or unrelated citations", () => {
    expect(isJournalCoverBylineStub(cover, "Helen Nissenbaum")).toBe(true);
    expect(isJournalCoverBylineStub(cover, "Helen Nissenbaum, Privacy as Contextual Integrity, 79 Wash. L. Rev. 119 (2004).")).toBe(false);
    expect(isJournalCoverBylineStub("An unrelated case", "Helen Nissenbaum")).toBe(false);
  });
  it.each(["12345-06-24", "12345-6-2024", "ע״א 6821/93", "[2019] UKSC 41"])("preserves real case recognition for %s", (input) => {
    expect(parseForeignJournalCover(input)).toBeNull();
    expect(buildPastedCitation(input).sourceKind).toBe("case");
  });
  it("does not silently override an explicit case choice", () => {
    expect(buildPastedCitation(cover, { jurisdiction: "UNKNOWN", sourceType: "foreign_case_other", foreign: true }).route).toBe("preserve");
  });
  it("does not infer an article from an ambiguous or invalid header", () => {
    expect(parseForeignJournalCover(cover.replace("2-1-2004", "74-1-2004"))).toBeNull();
    expect(parseForeignJournalCover(cover.replace("\nVolume 79", ""))).toBeNull();
  });
});

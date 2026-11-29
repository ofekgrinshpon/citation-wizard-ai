import { describe, expect, it, vi } from "vitest";
import { CITATION_EXAMPLES } from "@/data/citationExamples";
import { normalizeAbbreviations } from "@/data/abbreviations";
import { validateCitationInput } from "@/lib/citationInputValidation";
import { planCitationEvidence, planLocalCitation, CHAT_HOST } from "@/lib/citationPlanner";
import { findVerifiedSourceMatch } from "@/lib/verifiedSources";
import { citationTextOnly } from "@/lib/citationSegments";

const db = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: (table: string) => {
    expect(table).toBe("verified_sources");
    return { select: () => ({ eq: (field: string, value: string) => {
      expect([field, value]).toEqual(["verification_status", "verified"]);
      return { or: () => ({ limit: db.limit }) };
    } }) };
  } },
}));

describe("quick-citation examples", () => {
  it.each(CITATION_EXAMPLES)("$label passes the same preflight as a typed prompt", ({input}) => {
    expect(validateCitationInput(input).valid).toBe(true);
  });

  it.each([
    ['ע"א 4628/93', "caselaw", 'ע"א 4628/93 מדינת ישראל נ׳ אפרופים שיכון ויזום (1991) בע״מ, פ״ד מט(2) 265 (1995).'],
    ['ע"א 2781/93', "caselaw", 'ע"א 2781/93 דעקה נ׳ בית החולים כרמל חיפה, פ״ד נג(4) 526 (1999).'],
    ["חוק העונשין", "legislation_primary", "חוק העונשין, התשל״ז–1977, ס״ח 226."],
    ["חוזה עבודה וזכויות במשפט העבודה", "literature", "יצחק לובוצקי חוזה עבודה וזכויות במשפט העבודה (מהדורה חמישית מורחבת 2021)."],
  ])("selects the exact verified-catalogue record for %s", async (input, source_type, full_citation) => {
    expect(CITATION_EXAMPLES.some(example => example.input === input)).toBe(true);
    db.limit.mockResolvedValue({ data: [
      { source_name: input + " אזכור משני", full_citation },
      { source_name: input, source_type, full_citation },
    ], error: null });
    const normalized = normalizeAbbreviations(input);
    expect(normalized).toBe(input);
    expect(await findVerifiedSourceMatch(normalized)).toMatchObject({ source_name: normalized, full_citation, source_type });
  });

  it.each([
    ["42 U.S.C. § 1983", "42 U.S.C. § 1983 (2018)."],
    ["The Path of the Law", "Oliver Wendell Holmes, Jr., The Path of the Law, 10 Harv. L. Rev. 457 (1897)."],
  ])("formats %s locally without missing fields or warnings", (label, expected) => {
    const { input } = CITATION_EXAMPLES.find(example => example.label === label)!;
    const evidence = planCitationEvidence(input, null);
    const plan = planLocalCitation({ evidence, input, sourceType: evidence.pasted.detection?.sourceType ?? null, isPinpoint: false, manual: false }, CHAT_HOST);
    if (!("resolution" in plan)) throw Error("Expected a local formatter");
    expect(plan.resolution.status).toBe("valid");
    expect(citationTextOnly(plan.resolution.citation)).toBe(expected);
  });
});

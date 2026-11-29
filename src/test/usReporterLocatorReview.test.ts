import { describe, expect, it, vi } from "vitest";
import { validateCitationInput } from "@/lib/citationInputValidation";
import { planCitationEvidence, planLocalCitation, planTypedRequest, resolveCitationResponse, WORD_HOST } from "@/lib/citationPlanner";
import { citationTextOnly } from "@/lib/citationSegments";
import { suppliedLookupFieldsMatch } from "../../supabase/functions/_shared/pastedCitation";
import { runForeignLookup, type ForeignLookupInput } from "../../supabase/functions/citation-chat/foreignLookup";
const raw = "347 U.S. 483";
const hit = { title: "Brown v. Board of Education | 347 U.S. 483 (1954) | Justia U.S. Supreme Court Center", url: "https://supreme.justia.com/cases/federal/us/347/483/" };
const loc = { title: "U.S. Reports: Brown v. Board of Education, 347 U.S. 483 (1954).  | Library of Congress", url: "https://www.loc.gov/item/usrep347483/" };
function planFor(input = raw) {
  const evidence = planCitationEvidence(input, null);
  const p = { evidence, sourceType: "foreign_case_us" as const, input, isPinpoint: false, manual: false };
  const local = planLocalCitation(p, WORD_HOST);
  expect(local.origin).toBeNull();
  return planTypedRequest({ ...p, statutePrep: "statutePrep" in local ? local.statutePrep : null, canonicalRaw: input }, WORD_HOST);
}
async function lookup(items: unknown[], input = raw) {
  const plan = planFor(input);
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ results: items }))) as unknown as typeof fetch;
  const response = await runForeignLookup(plan.foreignLookup as unknown as ForeignLookupInput, { fetchImpl, apiKey: "offline-only" });
  return { response, result: resolveCitationResponse(plan, { foreignLookup: response }, WORD_HOST) };
}
describe("bare U.S. Reports locator in Word review", () => {
  it("admits real coordinates and rejects a made-up short reporter", () => {
    expect(validateCitationInput(raw)).toEqual({ valid: true });
    expect(validateCitationInput("10 XYZ 42").valid).toBe(false);
    expect(planFor().foreignLookup).toMatchObject({ kind: "case", jurisdiction: "US", rawInput: raw, parsedFields: { volume: "347", reporter: "U.S.", firstPage: "483" } });
    for (const normalized of [raw, "347  U.S.  483"]) {
      const req = planFor(normalized).caseRequest!;
      expect(suppliedLookupFieldsMatch(normalized, "case", req.parsedFields)).toBe(true);
    }
  });
  it.each([hit, loc])("renders a matching record with no guessed fields: $url", async record => {
    const {response, result} = await lookup([record]);
    expect(response.identity.matched).toBe(true);
    expect(result.kind).toBe("terminal");
    if (result.kind === "terminal") expect(citationTextOnly(result.resolution.citation)).toBe("Brown v. Board of Education, 347 U.S. 483 (1954).");
  });
  it("keeps the official record intact when a repository prints a longer caption", async () => {
    const {response} = await lookup([{...hit, title: hit.title.replace("Education |", "Education of Topeka |")}, loc]);
    expect(response.fields.caseName).toBe("Brown v. Board of Education");
    expect(response.provenance.caseName.sourceUrl).toBe(loc.url);
  });
  it("does not accept an altered caption despite a valid URL and response anchor", async () => {
    const plan = planFor();
    const {response} = await lookup([loc]);
    response.fields.caseName = "Other v. Decision";
    response.provenance.caseName.value = "Other v. Decision";
    const result = resolveCitationResponse(plan, { foreignLookup: response }, WORD_HOST);
    expect(result.kind === "terminal" && citationTextOnly(result.resolution.citation)).not.toContain("Other v. Decision");
  });
  it.each([
    [{...hit, url: hit.url.replace("483/", "484/")}],
    [{...hit, title: hit.title.replace("483", "484")}],
    [{...hit, title: "An unrelated judgment", snippet: hit.title}],
    [hit, {...loc, title: loc.title.replace("1954", "1955")}],
  ])("rejects a mismatched heading, passing citation, or conflicting record", async (...args) => {
    // Vitest spreads each row; a conflict row contains two source objects.
    const {response} = await lookup(args);
    expect(response.identity.matched).toBe(false);
    expect(response.fields.caseName).toBeUndefined();
  });
});

describe("bounded official fallback for U.S. Reports", () => {
  const official = "https://www.govinfo.gov/app/details/USREPORTS-347/USREPORTS-347-483";
  const title = "Brown v. Board of Education, 347 U.S. 483 (1954)";
  const heading = (value: string) => '<h2 class="article-title">' + value + '</h2>';
  async function fallback(html: string, status = 200, input = raw, recordUrl = official) {
    const plan = planFor(input);
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(url));
      if (String(url) === recordUrl) {
        expect(init?.redirect).toBe("manual");
        return new Response(html, { status, headers: { "Content-Type": "text/html" } });
      }
      return new Response(JSON.stringify({ results: [{ ...hit, title: "Brown v. Board of Education" }] }));
    }) as unknown as typeof fetch;
    const response = await runForeignLookup(plan.foreignLookup as unknown as ForeignLookupInput, { fetchImpl, apiKey: "offline-only" });
    return { response, result: resolveCitationResponse(plan, { foreignLookup: response }, WORD_HOST), seen };
  }
  it("recovers from a shortened search title with just one exact official page", async () => {
    const { response, result, seen } = await fallback(heading(title));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(official);
    expect(response.provenance.caseName).toMatchObject({ sourceUrl: official, basis: "document_inspection" });
    expect(result.kind === "terminal" && citationTextOnly(result.resolution.citation)).toBe(title + ".");
  });
  it("derives a different case URL rather than hardcoding Brown", async () => {
    const other = "https://www.govinfo.gov/app/details/USREPORTS-384/USREPORTS-384-436";
    const label = "Miranda v. Arizona, 384 U.S. 436 (1966)";
    const { result, seen } = await fallback(heading(label), 200, "384 U.S. 436", other);
    expect(seen[1]).toBe(other);
    expect(result.kind === "terminal" && citationTextOnly(result.resolution.citation)).toBe(label + ".");
  });
  it.each([
    ["wrong page", heading(title.replace("483", "484")), 200],
    ["citation in the body only", "<p>" + title + "</p>", 200],
    ["multiple record headings", heading(title) + heading(title), 200],
    ["redirect", heading(title), 302],
    ["not found", heading(title), 404],
  ])("refuses an unverified record: %s", async (_name, html, status) => {
    const { response, seen } = await fallback(html, status);
    expect(seen).toHaveLength(2);
    expect(response.fields.caseName).toBeUndefined();
  });
});

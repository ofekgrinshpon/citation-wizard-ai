// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { CHAT_HOST, RUNNER_HOST, WORD_HOST, planCitationEvidence, planLocalCitation, planTypedRequest, resolveCitationResponse } from "@/lib/citationPlanner";
import { validateCitationInput } from "@/lib/citationInputValidation";
import { runForeignLookup } from "../../supabase/functions/citation-chat/foreignLookup";
import { parseUkSupremeLocator, ukSupremeRecordUrl } from "../../supabase/functions/_shared/citationPure/ukSupremeLocator";

const pages = Object.fromEntries(["2019", "2026"].map(year => [year, readFileSync(new URL(`./fixtures/uk-supreme/${year}-41.html`, import.meta.url), "utf8")]));
const input = (rawInput: string) => ({ kind: "case" as const, jurisdiction: "UK" as const, rawInput });
const raw = "[2019] UKSC 41";
const url = ukSupremeRecordUrl(raw);
describe("exact bare UK Supreme Court lookup", () => {
  it.each([["2019", "Miller"], ["2026", "Field"]])("resolves %s independently on all host planners", async (year, expected) => {
    const key = `[${year}] UKSC 41`;
    const fetchImpl = vi.fn(async () => new Response(pages[year]));
    expect(validateCitationInput(key).valid).toBe(true);
    const response = await runForeignLookup(input(key), { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(ukSupremeRecordUrl(key), expect.objectContaining({ redirect: "manual" }));
    expect(response.fields.caseName).toContain(expected);
    for (const host of [CHAT_HOST, RUNNER_HOST, WORD_HOST]) {
      const evidence = planCitationEvidence(key, null);
      const p = { input: key, canonicalRaw: key, isPinpoint: false, manual: false, sourceType: "foreign_case_other" as const, evidence };
      const local = planLocalCitation(p, host);
      expect(local.origin).toBeNull();
      if (!("statutePrep" in local) || local.origin !== null) throw Error("Unexpected local result");
      const plan = planTypedRequest({ ...p, statutePrep: local.statutePrep }, host);
      expect(plan.foreignLookup).toMatchObject(input(key));
      const result = resolveCitationResponse(plan, { foreignLookup: response }, host);
      expect(result.kind).toBe("terminal");
      if (result.kind !== "terminal") throw Error("Expected terminal result");
      expect(result.resolution.citation).toContain(expected);
      expect(result.resolution.citation).toContain(key);
      expect(result.resolution.completion?.identityConfirmed).toBe(true);
    }
  });
  // Public headings from Find Case Law: /uksc/2026/16 and /uksc/2025/47.
  // The latter adds "(Appellant)" in the judgment body, not its public heading.
  const nonVersus = [
    ["[2026] UKSC 16", "A Reference by the Attorney General for Northern Ireland of a devolution issue under paragraph 34 of Schedule 10 to the Northern Ireland Act 1998"],
    ["[2025] UKSC 47", "In the matter of an application by the Secretary of State for Northern Ireland for Judicial Review"],
  ];
  function officialPage(key: string, heading: string, headerKey = key) {
    return `<link rel="canonical" href="${ukSupremeRecordUrl(key)}" />
      <h1 id="judgment-toolbar-title">${heading}</h1>
      <div class="judgment-header__neutral-citation"><span class="ncn-nowrap"><b>${headerKey}</b></span></div>
      <main><p>${heading} (Appellant)</p></main>`;
  }
  it.each(nonVersus)("uses the official non-versus heading for %s on all host planners", async (key, heading) => {
    const fetchImpl = vi.fn(async () => new Response(officialPage(key, heading)));
    expect(validateCitationInput(key).valid).toBe(true);
    const response = await runForeignLookup(input(key), { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(ukSupremeRecordUrl(key), expect.objectContaining({ redirect: "manual" }));
    expect(response.fields.caseName).toBe(heading);
    expect(response.identity.matched).toBe(true);
    for (const host of [CHAT_HOST, RUNNER_HOST, WORD_HOST]) {
      const evidence = planCitationEvidence(key, null);
      const p = { input: key, canonicalRaw: key, isPinpoint: false, manual: false, sourceType: "foreign_case_other" as const, evidence };
      const local = planLocalCitation(p, host);
      expect(local.origin).toBeNull();
      if (!("statutePrep" in local) || local.origin !== null) throw Error("Unexpected local result");
      const plan = planTypedRequest({ ...p, statutePrep: local.statutePrep }, host);
      expect(plan.foreignLookup).toMatchObject(input(key));
      const result = resolveCitationResponse(plan, { foreignLookup: response }, host);
      if (result.kind !== "terminal") throw Error("Expected terminal result");
      expect(result.resolution.citation).toContain(key);
      expect(result.resolution.citation).not.toContain("(Appellant)");
      expect(result.resolution.completion?.identityConfirmed).toBe(true);
    }
  });

  it("rejects a non-versus heading when the official header belongs to another case", async () => {
    const [key, heading] = nonVersus[0];
    const fetchImpl = vi.fn(async () => new Response(officialPage(key, heading, "[2026] UKSC 41")));
    const response = await runForeignLookup(input(key), { fetchImpl });
    expect(response.identity.matched).toBe(false);
    expect(response.fields).toEqual({});
  });

  it.each(["", "123", "<u>Unrecognized markup</u>"])("rejects an unusable official caption %j", async heading => {
    const [key] = nonVersus[0];
    const fetchImpl = vi.fn(async () => new Response(officialPage(key, heading)));
    const response = await runForeignLookup(input(key), { fetchImpl });
    expect(response.fields).toEqual({});
  });

  it.each([
    [pages["2026"], 200], [pages["2019"].replace("[2019] UKSC 41", "[2026] UKSC 41"), 200],
    [pages["2019"].replace("judgment-toolbar-title", "other-title"), 200], ["", 404], ["", 302],
  ])("fails closed on mismatch, missing record or redirect", async (body, status) => {
    const fetchImpl = vi.fn(async () => new Response(body, { status }));
    const r = await runForeignLookup(input(raw), { apiKey: "unused", fetchImpl });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(url, expect.anything());
    expect(r.identity.matched).toBe(false);
    expect(r.fields).toEqual({});
  });
  it("does not make an exact record key from a mixed input", () => {
    expect(parseUkSupremeLocator("Article mentioning [2019] UKSC 41")).toBeNull();
    expect(parseUkSupremeLocator("[2019] EWCA 41")).toBeNull();
    expect(parseUkSupremeLocator("[2008] UKSC 41")).toBeNull();
  });
});

/** Exercise the actual typed publication gate and its final response guard.
 * Provider payloads are synthetic. No network, copied business logic or billable calls. */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import * as padi from "../../supabase/functions/_shared/padiPublicationEvidence";

const original = { caseType: 'ע"א', caseNumber: "158/77", filingYear: 1977, party1: "רבינאי", party2: 'חברת מן שקד בע"מ (בפירוק)' };
const other = { ...original, party2: 'מן השקד בע"מ (בפירוק)' };
const cite = (t: padi.TypedPadiTarget, pub: string) =>
  `${t.caseType} ${t.caseNumber} ${t.party1} נ' ${t.party2}, פ"ד ${pub}.`;
const first = cite(original, "לג(2) 281 (1979)");
const second = cite(other, "לג(2) 283 (1979)");
const focus = cite(original, "לג(2) 281, 283 (1979)");
const payload = (...snippets: string[]) => ({ search_results: snippets.map((snippet, i) =>
  ({ snippet, url: `https://www.gov.il/fixture/${i}` })) });

const source = readFileSync("supabase/functions/citation-chat/index.ts", "utf8");
function span(begin: string, end: string) {
  const start = source.indexOf(begin), finish = source.indexOf(end, start + 1);
  if (start < 0 || finish < start) throw Error("Review stage 1 test boundary: " + begin);
  return source.slice(start, finish);
}
const program = ts.transpileModule(`
  ${span("const PADI_VOLUME_YEAR_RANGES:", "// ── Focused decision-date verification")}
  (async () => {
    let partyMismatch = false;
    ${span("const typedTarget = (): TypedPadiTarget", "// Reconcile decision date/year")}
    const typedPadiOutput = { target: typedTarget(), evidence: typedEvidence };
    async function finish(content) {
      ${span("if (typedPadiOutput && !typedPadiDraftMatches", "if (isUnstructuredCitationRefusal(content)) {")}
      return content;
    }
    return { evidence: typedEvidence, parsed, finish };
  })()
`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

interface Options {
  target?: padi.TypedPadiTarget;
  follow?: string[];
  secondary?: string[];
  disabled?: boolean;
  claimed?: boolean;
}
async function gate(snippets: string[], options: Options = {}) {
  const { target: t = original, follow = [], secondary = [], disabled, claimed } = options;
  const trackedFetch = vi.fn(async () => ({ ok: true, json: async () => payload(...secondary) }));
  const result: { evidence: padi.TypedPadiEvidence; parsed: Record<string, unknown>; finish: (text: string) => Promise<string> } =
    await runInNewContext(program, {
      ...padi, Deno: { env: { get: (name: string) => name === "CITATION_PADI_PAGE_CONFLICT" && disabled ? "off" : undefined } },
      parsed: { found: true, party1: t.party1, party2: t.party2, isPublished: !!claimed,
        ...(claimed ? { padi_volume: "לג", padi_part: "2", padi_page: "283", year: "1979", date: "1.1.1979" } : {}) },
      typedPadi: true, typedFiling: t.filingYear, caseType: t.caseType, caseNum: t.caseNumber,
      fullCaseRef: t.caseType + " " + t.caseNumber, docketAnchor: { year: t.caseNumber.split("/")[1] },
      proposedTypedParties: null, docketCourt: "supreme", isLowerCourt: () => false,
      pData: payload(...snippets), groundedFollowupEvidence: payload(...follow), trackedFetch, PERPLEXITY_API_KEY: "offline",
      pastedContract: { rawInput: 'ע"א 158/77 רבינאי' }, isUnstructuredCitationRefusal: () => false,
      Response, corsHeaders: {}, completeResponse: async (r: Response) => (await r.json()).content,
    }, { timeout: 2000, contextCodeGeneration: { strings: false, wasm: false } });
  return { ...result, searches: trackedFetch.mock.calls.length };
}

describe("Opening page conflict before caption narrowing", () => {
  for (const target of [original, other]) {
    for (const [a, b] of [[first, second], [second, first]]) {
      for (const source of ["one snippet", "one response", "followup"]) {
        it(`${source}, ${target.party2}, first result ${a === first ? 281 : 283}`, async () => {
          const initial = source === "one snippet" ? [a + "; " + b] : source === "one response" ? [a, b] : [a];
          const r = await gate(initial, { target, follow: source === "followup" ? [b] : [], claimed: true });
          expect(r.evidence.kind).toBe("conflict");
          expect(r.parsed).toMatchObject({ isPublished: false, padi_volume: "", padi_part: "", padi_page: "", year: "", date: "", confidence: "low" });
          expect(r.searches).toBe(0);
          for (const draft of [first, second, 'ע"א 158/77 רבינאי (נבו 1.1.1979).']) {
            const reply = await r.finish(draft);
            expect(reply).toMatch(/^ע"א 158\/77 רבינאי\n⚠️ .*סותרים/);
            expect(reply).not.toMatch(/281|283|פ"ד/);
          }
        });
      }
    }
  }
  it("catches conflict first seen on the existing publication retry", async () => {
    const r = await gate([], { secondary: [first, second], target: other });
    expect(r.evidence.kind).toBe("conflict");
    expect(r.searches).toBe(1);
  });
  it("same decision date in different date styles is still a collision", async () => {
    const r = await gate([first.replace("(1979)", "(1.1.1979)"), second.replace("(1979)", "(1979), ניתן ביום 01.01.1979")]);
    expect(r.evidence.kind).toBe("conflict");
  });
  it("a year alone cannot rule out the conflicting decision", async () => {
    const r = await gate([first.replace("(1979)", "(1.1.1979)"), second]);
    expect(r.evidence.kind).toBe("conflict");
  });
  it("two different explicit decision dates are not a spelling-only page conflict", async () => {
    const r = await gate([first.replace("(1979)", "(1.1.1979)"), second.replace("(1979)", "(1979), ניתן ביום 2.1.1979")]);
    expect(r.evidence).toMatchObject({ kind: "verified", publication: { padi_page: "281" }, date: "1.1.1979" });
  });
  it("different spellings citing the same page and a separate pinpoint are preserved", async () => {
    const r = await gate([focus, second.replace("283", "281")]);
    expect(r.evidence).toMatchObject({ kind: "verified", publication: { padi_page: "281" } });
    expect(await r.finish(focus)).toBe(focus);
  });
  it.each([["type", second.replace('ע"א', 'רע"א')], ["docket", second.replace("158/77", "159/77")],
    ["filing", second.replace("158/77", "158/78")], ["different volume", second.replace("לג", "לד")],
    ["different issue", second.replace("(2)", "(3)")], ["different decision year", second.replace("1979", "1980")],
    ["malformed", second.replace("(1979)", "")]])("ignores a distinct or incomplete unit: %s", async (_, different) => {
      const r = await gate([first, different]);
      expect(r.evidence).toMatchObject({ kind: "verified", publication: { padi_page: "281" } });
      expect(await r.finish(first)).toBe(first);
    });
  it("Knesset and government proof count together, untrusted data and model output do not", () => {
    const otherSource = (url: string) => ({ search_results: [{ url, snippet: second }], content: second });
    const result = (url: string) => padi.findTypedPadiCitation(original, [payload(first), otherSource(url)], () => true);
    expect(result("https://www.knesset.gov.il/example")).toMatchObject({ kind: "conflict", competingPages: true });
    expect(result("https://example.org/other")).toMatchObject({ kind: "verified", publication: { padi_page: "281" } });
  });
  it("a four-digit docket year and a duplicate citation cannot hide a different page", async () => {
    expect((await gate([first, first, second.replace("158/77", "158/1977")])).evidence.kind).toBe("conflict");
  });
  it("respects the existing publication gate before comparing opening pages", () => {
    const rejected = padi.findTypedPadiCitation(original, [payload(first, second)], () => false);
    expect(rejected).toEqual({ kind: "conflict" });
  });
  it("historical issue without part or openings vs pinpoints", async () => {
    const r = await gate([first.replace("(2)", ""), second.replace("(2)", "")]);
    expect(r.evidence.kind).toBe("conflict");
    expect((await gate([focus.replace("(2)", "")])).parsed.padi_page).toBe("281");
  });
  it("a unique trusted reference still supersedes a weaker proposed party spelling", async () => {
    const r = await gate([first], { target: other });
    expect(r.parsed).toMatchObject({ party2: original.party2, padi_page: "281", confidence: "high" });
  });
  it("the explicit server opt-out replays the former caption-dependent outcome", async () => {
    const r = await gate([first, second], { target: other, disabled: true });
    expect(r.parsed.padi_page).toBe("283");
    expect(await r.finish(second)).toBe(second);
  });
});

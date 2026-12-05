import * as lawLookup from "../../supabase/functions/_shared/israeliLaw/officialLookup";
import * as lawResolver from "../../supabase/functions/_shared/israeliLaw/resolver";
import * as adarBenchmark from "../../supabase/functions/_shared/adarArticleBenchmark";
import * as ukSupreme from "../../supabase/functions/_shared/citationPure/ukSupremeLocator";
import * as usReporter from "../../supabase/functions/_shared/citationPure/usReporterLocator";
import * as continentalEvidence from "../../supabase/functions/_shared/citationPure/continentalEvidence";
import * as referralQualificationModule from "../../supabase/functions/citation-chat/referralQualification";
import * as citationRenderModule from "../../supabase/functions/_shared/citationPure/render";
import * as countryLookupModule from "../../supabase/functions/_shared/citationPure/countryLookup";
import * as citationCompletionModule from "../../supabase/functions/_shared/citationPure/completion";
import * as neutralDocket from "../../supabase/functions/citation-chat/neutralDocket";
import * as padiPublicationEvidence from "../../supabase/functions/_shared/padiPublicationEvidence";
import * as articleValidation from "../../supabase/functions/_shared/hebrewArticleValidation";
import * as hebrewBookChoice from "../../supabase/functions/_shared/citationPure/hebrewBookChoice";
import * as bookEvidenceRoute from "../../supabase/functions/citation-chat/bookEvidenceRoute";
import * as bookCrossrefTarget from "../../supabase/functions/citation-chat/bookCrossrefTarget";
import * as bookCrossrefRoute from "../../supabase/functions/citation-chat/bookCrossrefRoute";
/**
 * The compiled citation-chat handler and the real runForeignLookup.
 * Network, auth, database and environment are fixtures. The handler,
 * bindFreeformLookup and the lookup are not stubbed.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TextEncoder } from "node:util";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as articles from "../../supabase/functions/_shared/hebrewArticleEvidence";
import * as articleRecords from "../../supabase/functions/_shared/hebrewArticleRecord";
import * as partyRoleWords from "../../supabase/functions/_shared/partyRoleWords";
import * as dockets from "../../supabase/functions/_shared/caseTypePrefixes";
import * as pastedCitation from "../../supabase/functions/_shared/pastedCitation";
import * as hosts from "../../supabase/functions/_shared/trustedHosts";
import * as caseLawQuery from "../../supabase/functions/_shared/caseLawQuery";
import * as ranges from "../../supabase/functions/_shared/hebrewNumberRange";
import * as editors from "../../supabase/functions/_shared/articleCitationValidator";
import * as knesset from "../../supabase/functions/_shared/knessetTerms";
import * as diagnostic from "../../supabase/functions/_shared/citationDiagnostic";
import * as recovery from "../../supabase/functions/_shared/citationRecovery";
import * as diagnosticGate from "../../supabase/functions/_shared/citationDiagnosticGate";
import * as bookFinal from "../../supabase/functions/_shared/citationPure/bookFinal";
import * as freeformInterpret from "../../supabase/functions/_shared/citationPure/freeformInterpret";
import * as statuteRoute from "../../supabase/functions/citation-chat/statuteRoute";
import * as countryRoute from "../../supabase/functions/citation-chat/countryRoute";
import { articleLookupFallback, runForeignLookup } from "../../supabase/functions/citation-chat/foreignLookup";
import { installFreeformParserTransportForTests } from "../../supabase/functions/_shared/citationPure/freeformInterpret";

const source = readFileSync(resolve(__dirname, "../../supabase/functions/citation-chat/index.ts"), "utf8");
const compile = (input: string) => ts.transpileModule(input, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const guardContext = createContext({ exports: {}, crypto: webcrypto, TextEncoder, Uint8Array,
  require: (name: string) => { if (name === "node:async_hooks") return { AsyncLocalStorage }; if (name === "./citationRecovery.ts") return recovery; throw new Error(name); },
});
runInContext(compile(readFileSync(resolve(__dirname, "../../supabase/functions/_shared/citationUsageGuard.ts"), "utf8")), guardContext);

type Hit = { title: string; url: string; snippet: string };
type Handler = (req: Request) => Promise<Response>;

let handler: Handler;
const contracts = 'חוק החוזים (חלק כללי), התשל"ג-1973';
const officialCalls: string[] = [];
const contractOfficial: Record<string, unknown[]> = {
  KNS_Bill: [{ BillID:147391, Name:contracts, StatusID:118, PublicationSeriesDesc:"ספר החוקים", MagazineNumber:694, PageNumber:118, PublicationDate:"1973-04-19T00:00:00" }],
  KNS_IsraelLawName: [{ Name:contracts, LawID:147391, LawTypeID:2, IsraelLawID:2000292 }],
  KNS_IsraelLaw: [{ Name:contracts, IsraelLawID:2000292, LawValidityDesc:"תקף" }],
  KNS_DocumentBill: [{ BillID:147391, GroupTypeDesc:"חוק - פרסום ברשומות", FilePath:"https://fs.knesset.gov.il/7/law/7_lsr_208381.PDF" }],
};
const calls: Array<{ url: string; body: string }> = [];
const finishes: Record<string, unknown>[] = [];
let script: { hits: Hit[]; secondHits?: Hit[]; page: string | null; throwOnSearch: number | null; searches: number; interruptBody: boolean; continental?: Record<string,{body:string|Uint8Array<ArrayBuffer>;mime:string;status?:number}>; irish?: { search: string; record: string } };

function installHandler() {
  const modules: Record<string, unknown> = {
    "../_shared/israeliLaw/resolver.ts": lawResolver,
    "../_shared/israeliLaw/officialLookup.ts": lawLookup,
    "../_shared/adarArticleBenchmark.ts": adarBenchmark,
    "../_shared/citationPure/ukSupremeLocator.ts": ukSupreme,
    "../_shared/citationPure/usReporterLocator.ts": usReporter,
    "./referralQualification.ts": referralQualificationModule,
    "../_shared/citationPure/render.ts": citationRenderModule,
    "../_shared/citationPure/countryLookup.ts": countryLookupModule,
    "../_shared/citationPure/completion.ts": citationCompletionModule,
    "./neutralDocket.ts": neutralDocket,
    "../_shared/padiPublicationEvidence.ts": padiPublicationEvidence,
    "../_shared/hebrewArticleValidation.ts": articleValidation,
    "../_shared/citationPure/hebrewBookChoice.ts": hebrewBookChoice,
    "https://deno.land/std@0.168.0/http/server.ts": { serve: (fn: Handler) => { handler = fn; } },
    "npm:@supabase/supabase-js@2.117.2": { createClient: () => ({
      auth: { getClaims: async () => ({ data: { claims: { sub: "test-user" } }, error: null }) },
      rpc: async (name: string, args: Record<string, unknown>) => { if (name === "finish_citation_request") finishes.push(args); return ({ data: name === "begin_citation_request"
        ? { ok: true, execute: true, status: "in_progress", request_id: args._request_id, retry_of_request_id: args._retry_of_request_id ?? null, attempt_token: "fixture-attempt-token" }
        : name === "finish_citation_request" ? { ok: true, status: args._outcome, result_stored: true, refunded: false, refund_receipt: { status: "not_applicable", refunded: false, units_refunded: 0, request_id: args._request_id } }
        : { ok: true }, error: null }); },
      from: () => { const chain = { select: () => chain, eq: () => chain, or: () => chain, abortSignal: () => chain, limit: async () => ({ data: [] }), maybeSingle: async () => ({ data: null, error: null }) }; return chain; },
    }) },
    "../_shared/costTelemetry.ts": { trackedFetch: async (target: string | URL, init?: RequestInit) => {
      const url = String(target);
      calls.push({ url, body: String(init?.body ?? "") });
      if (script.continental?.[url]) {
        const fixture=script.continental[url];
        return new Response(fixture.body,{status:fixture.status,headers:{"content-type":fixture.mime}});
      }
      if (script.irish && url.startsWith("https://judgments.courts.ie/judgments")) {
        const data = new URL(url).pathname === "/judgments" ? script.irish.search : script.irish.record;
        return new Response(data, { headers: {"content-type":"text/html; charset=utf-8"} });
      }
      if (url.includes("ai.gateway.lovable.dev")) return new Response(JSON.stringify({ choices: [{ message: { content: "formatter-fixture" } }] }), { status: 200 });
      if (url.includes("api.perplexity.ai/search")) {
        script.searches += 1;
        if (script.throwOnSearch === script.searches) throw new Error("socket hang up");
        if (script.interruptBody) return { ok: true, status: 200, text: async () => { throw new Error("body interrupted"); }, json: async () => { throw new Error("body interrupted"); } } as unknown as Response;
        const hits = script.searches === 2 ? script.secondHits ?? script.hits : script.hits;
        return new Response(JSON.stringify({ results: hits }), { status: 200 });
      }
      if (url === "https://www.courtsofnz.govt.nz/assets/cases/2024/2024-NZSC-5.pdf") {
        return new Response("%PDF-1.7 transport fixture", { headers: { "content-type": "application/pdf" } });
      }
      if (script.page === null) throw new Error("page fetch was not part of this fixture");
      return new Response(script.page, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }, withCostTelemetry: (_name: string, fn: () => unknown) => fn(), setTelemetryFromBody: () => {}, recordZeroWork: () => {} },
    "../_shared/hebrewArticleEvidence.ts": articles,
    "../_shared/hebrewArticleRecord.ts": articleRecords,
    "../_shared/partyRoleWords.ts": partyRoleWords,
    "../_shared/caseTypePrefixes.ts": dockets,
    "../_shared/pastedCitation.ts": pastedCitation,
    "../_shared/trustedHosts.ts": hosts,
    "../_shared/caseLawQuery.ts": caseLawQuery,
    "../_shared/hebrewNumberRange.ts": ranges,
    "../_shared/articleCitationValidator.ts": editors,
    "../_shared/knessetTerms.ts": knesset,
    "../_shared/citationUsageGuard.ts": guardContext.exports,
    "../_shared/citationRecovery.ts": recovery,
    "../_shared/citationDiagnostic.ts": diagnostic,
    "../_shared/citationDiagnosticGate.ts": diagnosticGate,
    "./foreignLookup.ts": { runForeignLookup, articleLookupFallback },
    "./statuteRoute.ts": statuteRoute,
    "./bookEvidenceRoute.ts": bookEvidenceRoute,
    "./bookCrossrefTarget.ts": bookCrossrefTarget,
    "./bookCrossrefRoute.ts": bookCrossrefRoute,
    "./countryRoute.ts": countryRoute,
    "../_shared/citationPure/continentalEvidence.ts": continentalEvidence,
    "../_shared/citationPure/bookFinal.ts": bookFinal,
    "../_shared/citationPure/freeformInterpret.ts": freeformInterpret,
  };
  runInContext(compile(source), createContext({ exports: {}, require: (name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected real module boundary: ${name}`);
    return modules[name];
  }, console: { log: () => {}, error: () => {}, warn: () => {} }, URL, Request, Response, Headers, crypto: webcrypto, TextEncoder,
  Deno: { env: { get: (name: string) => name === "CITATION_CHAT_OPENWEB_FALLBACK" ? "off" : "mock-only" } },
  fetch: async (target: URL) => {
    if (target.origin !== "https://knesset.gov.il") throw new Error("Unmocked network is prohibited");
    const entity = target.pathname.split("/").at(-1)!;
    const filter = target.searchParams.get("$filter") ?? "";
    officialCalls.push(entity);
    const matching = filter.includes("חוק החוזים (חלק כללי)") || filter.includes("147391") || filter.includes("2000292");
    return Response.json({ value: matching ? contractOfficial[entity] ?? [] : [] });
  },
  }));
}

function reset(next: Partial<typeof script> = {}) {
  calls.length = 0; finishes.length = 0; officialCalls.length = 0;
  script = { hits: [], page: null, throwOnSearch: null, searches: 0, interruptBody: false, ...next };
}

async function post(raw: string, foreignLookup: unknown, requestId = "handler-fixture-0001", classification = "") {
  const response = await handler(new Request("https://local.test/citation-chat", {
    method: "POST",
    headers: { Authorization: "Bearer mock-token", "Content-Type": "application/json" },
    body: JSON.stringify({
      citationRequestVersion: 3, requestId, messages: [{ role: "user", content: classification + raw }], rawInput: raw,
      ...(foreignLookup ? { foreignLookup } : {}),
    }),
  }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

afterAll(() => installFreeformParserTransportForTests(null));

beforeAll(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Live network forbidden"); }));
  installHandler();
});


describe("Israeli primary laws through actual citation-chat with all external IO mocked", () => {
  it.each([
    ["חוק החוזים האחידים 1982 פרסום מקורי", 1068, 8],
    ["חוק החוזים האחידים 1964 פרסום מקורי", 418, 58],
    ["חוק החוזים האחידים (תיקון מס' 5) 2014", 2484, 109],
    ["חוק השליחות 1965 פרסום מקורי", 462, 220],
    ["חוק המתנה 1968 פרסום מקורי", 529, 102],
    ["חוק השומרים 1967 פרסום מקורי", 496, 52],
    ["חוק הירושה 1965 פרסום מקורי", 446, 63],
  ])("%s binds issue %s and page %s, without any provider", async (raw, issue, page) => {
    reset(); const r = await post(String(raw), null);
    expect(r.status).toBe(200); expect(r.body.publicationVerified).toBe(true);
    expect(r.body.israeliLawPublication).toMatchObject({ issue, firstPage: page });
    expect(r.body.content).toContain(`ס"ח ${page}`); expect(calls).toHaveLength(0);
    expect(finishes).toHaveLength(1); expect(r.body.recoveryAvailability).toBe("available");
  });
  it("unparseable primary-law classification cannot reach generic cache or providers", async () => {
    reset(); const r = await post("נא לאזכר את החוק המקורי שלא זוהה", null, "law-bad-syntax", "[סיווג אוטומטי: חקיקה ראשית]\n");
    expect(r.status).toBe(200); expect(r.body.publicationVerified).toBe(false);
    expect(r.body.content).toContain("⚠️"); expect(calls).toHaveLength(0);
  });
  it("supplied page stays unchanged and is never independently verified", async () => {
    reset(); const raw = 'חוק השומרים, התשכ"ז-1967, ס"ח 63.'; const r = await post(raw, null);
    expect(r.body.content).toContain(raw); expect(r.body.publicationVerified).toBe(false); expect(calls).toHaveLength(0);
  });
  it("resolves an unseeded law through the claimed production handler and only official transport", async () => {
    reset(); const r = await post("חוק החוזים (חלק כללי) 1973 פרסום מקורי", null);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({publicationVerified:true, israeliLawPublication:{issue:694,firstPage:118}});
    expect(officialCalls).toContain("KNS_DocumentBill");
    expect(calls).toHaveLength(0);
    expect(finishes).toHaveLength(1);
  });
  it("unknown original terminates incomplete, without Sonar or generic formatter", async () => {
    reset(); const r = await post("חוק אחר 1965 פרסום מקורי", null);
    expect(r.status).toBe(200); expect(r.body.content).toContain("[חסר: פרסום רשמי מאומת]");
    expect(r.body.publicationVerified).toBe(false); expect(calls).toHaveLength(0);
  });
  it("section 2 current-law short cite stays separate from publication", async () => {
    reset(); const r = await post("סעיף 2 לחוק החוזים האחידים", null);
    expect(r.status).toBe(200); expect(r.body.content).toBe('ס\' 2 לחוק החוזים האחידים, התשמ"ג–1982.');
    expect(r.body.content).not.toContain('ס"ח'); expect(calls).toHaveLength(0);
  });
});

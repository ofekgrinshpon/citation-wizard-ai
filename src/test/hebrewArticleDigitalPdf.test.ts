// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
// Use the installed real text parser, not the normal Deno-import test stub.
vi.mock("npm:unpdf@0.12.1", async () => vi.importActual("unpdf"));
import { extractPdfPagesBounded as parsePdf } from "../../supabase/functions/_shared/largePdfChunkedExtract";
import { extractPdfPagesBounded as isolatedExtract } from "../../supabase/functions/_shared/pdfExtractionBoundary";
import { createPdfHandler } from "../../supabase/functions/research-pdf-extract/handler";
import { fetchHebrewArticleRecords } from "../../supabase/functions/_shared/hebrewArticleRecord";
import { createHebrewArticleRequest, resolveHebrewArticle } from "../../supabase/functions/_shared/hebrewArticleEvidence";

describe("digital Hebrew PDF through the binary worker contract (offline)", () => {
  it("reads only page one, handles extracted RTL brackets and ignores the other page's 489/2026", async () => {
    // Generated test document, NOT Friedmann's article or proof of internet
    // availability. Page 1 carries 463/1977; page 2 carries 489/2026.
    const bytes = new Uint8Array(readFileSync(new URL("./fixtures/hebrew-article-synthetic-two-pages.pdf", import.meta.url)));
    const worker = createPdfHandler(parsePdf, "fixture-service");
    const workerCalls: Request[] = [];
    const workerFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      workerCalls.push(req);
      return worker(req);
    };
    const extractor: Parameters<typeof fetchHebrewArticleRecords>[4] = (input, options) => isolatedExtract(input, options, {
      fetch: workerFetch,
      env: name => name === "SUPABASE_URL" ? "https://worker.test" : name === "SUPABASE_SERVICE_ROLE_KEY" ? "fixture-service" : undefined,
    });
    const url = "https://law.tau.ac.il/fixture.pdf";
    const request = createHebrewArticleRequest("דניאל פרידמן עוד לפרשנות החקיקה הישראלית החדשה");
    const records = await fetchHebrewArticleRecords(request, [{ url }], async () => new Response(bytes, { headers: { "Content-Type": "application/pdf" } }), undefined, extractor);
    expect(workerCalls).toHaveLength(1);
    expect(JSON.parse(new URL(workerCalls[0].url).searchParams.get("bounds") || "null")).toMatchObject({ maxPages: 1, startPage: 1 });
    const result = resolveHebrewArticle(request, records);
    expect(result.fields).toMatchObject({ author: "דניאל פרידמן", articleTitle: "עוד לפרשנות החקיקה הישראלית החדשה", journalName: "עיוני משפט", volume: "ה", firstPage: "463", year: "1977" });
    expect(result.provenance.firstPage?.sources).toEqual([url]);
    expect(records.some(record => record.quote.includes("2026"))).toBe(false);
  });
});
import { describe, expect, it } from "vitest";
import { articleRecordFromHtml, articleRecordFromPage, parseForeignArticleInput } from "../../supabase/functions/_shared/foreignArticle.ts";
import { runForeignLookup, type ForeignLookupInput } from "../../supabase/functions/citation-chat/foreignLookup.ts";
import { buildForeignArticleRequest, renderForeignArticleLookup } from "@/lib/foreignArticleAdapter";
import uw from "./fixtures/digitalCommons/uw.html?raw";
import horwitz from "./fixtures/digitalCommons/horwitz.html?raw";
import chicago from "./fixtures/digitalCommons/chicago.html?raw";
import duke from "./fixtures/digitalCommons/duke.html?raw";

const title = "Privacy as Contextual Integrity";
const author = "Helen Nissenbaum";
const url = "https://digitalcommons.law.uw.edu/wlr/vol79/iss1/10/";
const wrongUrl = "https://digitalcommons.law.uw.edu/wlr/vol79/iss1/9/";
const cover = ["shington Law Review", "Volume 79", "Number 1 Symposium: Technology, Values, and", "the Justice System", "2-1-2004", title, author].join("\n");

function replay(rawInput: string, source: { url: string; title: string }, html: string) {
  const calls: string[] = [];
  const fetchImpl = (async (input) => {
    const address = String(input);
    calls.push(address);
    if (address === "https://api.perplexity.ai/search") {
      return Response.json({ results: [source] });
    }
    if (address === source.url) return new Response(html, { headers: { "content-type": "text/html" } });
    throw new Error(`Unexpected offline request: ${address}`);
  }) as typeof fetch;
  const plan = buildForeignArticleRequest(rawInput) as ForeignLookupInput;
  return { calls, plan, result: runForeignLookup(plan, { fetchImpl, apiKey: "offline-only" }) };
}

describe("Digital Commons article metadata", () => {
  it("reads the actual UW layout through lookup and renderer after discovery, preserving publication year", async () => {
    const test = replay(cover, { url, title }, uw);
    const result = await test.result;
    expect(test.calls).toContain(url);
    expect(result).toMatchObject({
      articleResolution: "resolved",
      identity: { matched: true, conflicts: [] },
      fields: { journal: "Washington Law Review", firstPage: "119" },
      provenance: { firstPage: { sourceUrl: url, basis: "structured_metadata" } },
    });
    if (!test.plan.parsedFields) throw new Error("Expected parsed article fields in the offline request");
    expect(renderForeignArticleLookup({ parsedFields: test.plan.parsedFields }, result)).toMatchObject({
      citation: "Helen Nissenbaum, ##Privacy as Contextual Integrity##, 79 ^^Wash. L. Rev.^^ 119 (2004).",
      status: "valid",
    });
  });

  it("checks a correctly supplied link already present in discovery results", async () => {
    const test = replay(`${author}, ${title} ${url}`, { url, title }, uw);
    expect(await test.result).toMatchObject({ articleResolution: "resolved", fields: { firstPage: "119" } });
  });

  it("never borrows page 105 from an explicitly supplied neighboring article in the same issue", async () => {
    const test = replay(`${author}, ${title} ${wrongUrl}`, { url: wrongUrl, title: "Conceptualizing the Right to Access to Technology" }, horwitz);
    const result = await test.result;
    expect(test.calls).toContain(wrongUrl);
    expect(result.identity.matched).toBe(false);
    expect(result.fields).toEqual({});
  });

  it("does not accept a different first name with the same surname", async () => {
    const test = replay(`Hannah Nissenbaum, ${title} ${url}`, { url, title }, uw);
    const result = await test.result;
    expect(result.identity.matched).toBe(false);
    expect(result.fields).toEqual({});
  });

  it("reads title, actual opening page and three authors from the Chicago repository", () => {
    expect(articleRecordFromPage(chicago, { articleTitle: "Against General Law Constitutionalism" })?.fields).toMatchObject({
      authors: "Joshua Macey & Ketan Ramakrishnan & Brian Richardson", volume: "93", firstPage: "621", year: "2026",
    });
  });

  it("does not treat a contradictory opening page as an article number without an explicit citation label", () => {
    const unknownConflict = chicago.replace("3, Article 2.", "3, Article 3.");
    expect(articleRecordFromPage(unknownConflict, { articleTitle: "Against General Law Constitutionalism" })).toBeNull();
  });

  it("reads Duke metadata without discarding authors or using the end of the range", () => {
    expect(articleRecordFromHtml(duke, { articleTitle: "Getting to Home: Understanding the Collateral Consequences of Negative Records in the Rental Housing Market" })?.fields).toMatchObject({
      authors: "Sara Sternberg Greene & Barbara Kiviat & Hesu Yoon", volume: "74", firstPage: "269", year: "2024",
    });
  });

  it("reconciles the two schemas when the same identity and publication fields agree", () => {
    const mixed = uw.replace("</head>", '<meta name="citation_title" content="Privacy as Contextual Integrity"><meta name="citation_author" content="Helen Nissenbaum"><meta name="citation_firstpage" content="119"><meta name="citation_date" content="2004/02/01"></head>');
    expect(articleRecordFromHtml(mixed, parseForeignArticleInput(cover))?.fields).toMatchObject({ authors: author, firstPage: "119", year: "2004" });
  });
  it.each([["firstpage", "120"], ["date", "2019"], ["author", "Hannah Nissenbaum"], ["title", "Some other article"]])("rejects conflicting Highwire and bepress %s", (field, content) => {
    const mixed = uw.replace("</head>", `<meta name="citation_${field}" content="${content}"></head>`);
    expect(articleRecordFromHtml(mixed, parseForeignArticleInput(cover))).toBeNull();
  });
});

import { describe, expect, it, vi } from "vitest";
import { createHebrewArticleDiagnostic } from "../../supabase/functions/_shared/hebrewArticleDiagnostic";
import { createHebrewArticleRequest, resolveHebrewArticle } from "../../supabase/functions/_shared/hebrewArticleEvidence";
import { fetchHebrewArticleRecords } from "../../supabase/functions/_shared/hebrewArticleRecord";

const userId = "00000000-0000-0000-0000-000000000001";
const now = Date.parse("2026-11-29T13:00:00Z");
const setting = userId + "|2026-11-29T13:15:00Z";
const input = 'עומר י׳ פלד ורונן אברהם "צדק עיוור"';
const target = "https://sites.biu.ac.il/en/omer-pelled/research-outputs";
const other = "https://law.tau.ac.il/article/canary-private?email=hidden";
const request = createHebrewArticleRequest(input);
const trace = () => createHebrewArticleDiagnostic({ userId, request, setting, now })!;

describe("bounded Hebrew article diagnostics", () => {
  it("is disabled without matching authenticated account, fixture, and short time window", () => {
    const base = { userId, request, setting, now };
    expect(trace()).not.toBeNull();
    for (const override of [
      { setting: undefined }, { userId: "other" }, { now: now + 900000 },
      { setting: userId + "|2026-11-29T13:30:01Z" }, { setting: setting + "|extra" },
      { request: createHebrewArticleRequest("private draft") }, { request: { ...request, kind: "article_in_book" as const } },
    ]) expect(createHebrewArticleDiagnostic({ ...base, ...override })).toBeNull();
  });

  it("distinguishes cited-only from ranked and eligible without emitting any raw data", async () => {
    const d = trace();
    const results = [{url:other,snippet:"private snippet"}, {url:other.replace("canary-private","other")}, {url:target}];
    const cris = "https://cris.biu.ac.il/en/publications/" + encodeURIComponent("צדק-עיוור-מתי-על-בתי-המשפט-להתעלם-ממה-שרואות-עיניהם-בחישוב-הפיצוי-2") + "/";
    d.observeSearch("initial", results.slice(0,2), [other,cris]);
    d.observeSearch("fallback",results,[target]);
    const fetch = vi.fn(async () => new Response("invalid", {headers:{"content-type":"text/html"}}));
    const evidence = await fetchHebrewArticleRecords(request, results, fetch, (u,o) => d.observeRead("fallback",u,o));
    expect(evidence).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const resolved = resolveHebrewArticle(request, evidence);
    const got = d.snapshot(resolved, now)!;
    expect(got.search.initial).toMatchObject({knownResultRank:0,knownCitationRank:2,knownEligible:false});
    expect(got.search.fallback).toMatchObject({knownResultRank:3,knownCitationRank:1,knownEligible:true});
    expect(got.reads).toEqual(Array(2).fill({phase:"fallback",knownSource:false,outcome:"no_record"}));
    expect(got.fields).toMatchObject({journalName:"missing", firstPage:"missing"});
    expect(JSON.stringify(got)).not.toMatch(/https|private|snippet|hidden|פלד|000000000001/);
    expect(d.snapshot(resolved, now + 900000)).toBeNull();
  });

  it("labels HTTP and non-HTML rejections without changing fetched evidence", async () => {
    const d = trace();
    const mock = () => vi.fn().mockResolvedValueOnce(new Response(null,{status:403}))
                              .mockResolvedValueOnce(new Response("pdf",{headers:{"content-type":"application/pdf"}}));
    const rows = [{url:target},{url:other}];
    const baseline = await fetchHebrewArticleRecords(request, rows, mock());
    const observed = await fetchHebrewArticleRecords(request, rows, mock(), (u,o) => d.observeRead("initial",u,o));
    expect(observed).toEqual(baseline);
    expect(d.snapshot(resolveHebrewArticle(request, observed), now)?.reads).toEqual([
      {phase:"initial",knownSource:true,outcome:"http_error"},{phase:"initial",knownSource:false,outcome:"non_html"},
    ]);
  });
});

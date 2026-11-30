import { describe, expect, it, vi } from "vitest";
import { createHebrewArticleRequest, newHebrewArticleTelemetry, resolveHebrewArticle } from "../../supabase/functions/_shared/hebrewArticleEvidence";
import { fetchHebrewArticleRecords } from "../../supabase/functions/_shared/hebrewArticleRecord";
import { readHebrewArticleFirstPage } from "../../supabase/functions/_shared/hebrewArticlePdf";
import type { ChunkedPdfResult } from "../../supabase/functions/_shared/largePdfChunkedExtract";

// Synthetic source text, not live article files or evidence of web coverage.
const articles = [
  { author: "יורם רבין ויונתן לבני", inputAuthor: "יורם רבין, יונתן לבני", title: "התסמונת הפוסט-טראומטית כטענת הגנה במשפט פלילי", publication: "דין ודברים ה 205 (2010)", journalName: "דין ודברים", firstPage: "205", year: "2010" },
  { author: "דניאל פרידמן", inputAuthor: "דניאל פרידמן", title: "עוד לפרשנות החקיקה הישראלית החדשה", publication: "עיוני משפט ה 463 (1977)", journalName: "עיוני משפט", firstPage: "463", year: "1977" },
  { author: "עומר פלד ורונן אברהם", inputAuthor: "עומר פלד, רונן אברהם", title: "צדק עיוור: עיון מחודש", publication: "משפטים נג 781 (2025)", journalName: "משפטים", firstPage: "781", year: "2025" },
];
const f = articles[1];
const url = "https://law.tau.ac.il/article/example";
const pdfUrl = url + ".pdf";
const raw = (a = f, quoted = true) => `${a.inputAuthor} ${quoted ? `"${a.title}"` : a.title}`;
const page = (a = f) => `${a.title}\nמאת ${a.author}\n${a.publication}\nתקציר\nדיון בעמ׳ 489 מתוך מאמר אחר.`;
const pdfBytes = new TextEncoder().encode("%PDF-1.7\nsynthetic fixture");
const parsed = (text = page()): ChunkedPdfResult => ({ text, pages: [{ page: 1, status: text ? "read" : "empty", start: 0, end: text.length }], total_pages: 20, pages_attempted: 1, pages_extracted: text ? 1 : 0, first_page_extracted: text ? 1 : null, last_page_extracted: text ? 1 : null, chars_extracted: text.length, stopped_reason: "page_cap_reached", latency_ms: 1 });
const response = () => new Response(pdfBytes, { headers: { "content-type": "application/pdf" } });
const html = () => `<meta name="citation_title" content="${f.title}"><meta name="citation_author" content="${f.author}"><meta name="citation_journal_title" content="עיוני משפט"><meta name="citation_firstpage" content="463"><meta name="citation_date" content="1977">`;

describe("Hebrew article PDF page-one evidence", () => {
  for (const a of articles) {
    it.each([true, false])(`${a.author}: exact quoted/unquoted source binding (%s)`, quoted => {
      const req = createHebrewArticleRequest(raw(a, quoted));
      const result = resolveHebrewArticle(req, readHebrewArticleFirstPage(req, page(a), pdfUrl));
      expect(result.fields).toMatchObject({ author: quoted ? a.inputAuthor : a.author, articleTitle: a.title, journalName: a.journalName, firstPage: a.firstPage, year: a.year });
      expect(result.provenance.firstPage?.sources).toEqual([pdfUrl]);
    });
  }
  it("completes only the journal when the source has only the journal", () => {
    const req = createHebrewArticleRequest(raw());
    const result = resolveHebrewArticle(req, readHebrewArticleFirstPage(req, page().replace(f.publication, "עיוני משפט"), pdfUrl));
    expect(result.fields.journalName).toBe("עיוני משפט");
    expect(result.fields.firstPage).toBeUndefined();
    expect(result.fields.year).toBeUndefined();
  });
  it.each(["עיוני משפט ה בעמ׳ 489 (1977)", "עיוני משפט ה\n489", "489"])('does not promote an internal page: %s', publication => {
    const req = createHebrewArticleRequest(raw());
    const result = resolveHebrewArticle(req, readHebrewArticleFirstPage(req, page().replace(f.publication, publication), pdfUrl));
    expect(result.fields.firstPage).toBeUndefined();
  });
  it("never uses a reference after the abstract to fill publication fields", () => {
    const req = createHebrewArticleRequest(raw());
    const text = `${f.title}\nמאת ${f.author}\nתקציר\n${f.publication}`;
    expect(resolveHebrewArticle(req, readHebrewArticleFirstPage(req, text, pdfUrl)).fields.firstPage).toBeUndefined();
  });
  it.each(["ד׳ פרידמן", "דוד פרידמן"])("never verifies Daniel from %s", author => {
    const req = createHebrewArticleRequest(raw());
    expect(readHebrewArticleFirstPage(req, page().replace(f.author, author), pdfUrl)).toEqual([]);
  });
  it("never swaps an unquoted author and title based on adjacency", () => {
    const req = createHebrewArticleRequest(raw(f, false));
    expect(readHebrewArticleFirstPage(req, page().replace("מאת ", ""), pdfUrl)).toEqual([]);
  });
  it("does not complete 1977 from a Hebrew year range", () => {
    const req = createHebrewArticleRequest(raw());
    const result = resolveHebrewArticle(req, readHebrewArticleFirstPage(req, page().replace("1977", "תשל״ו–תשל״ז"), pdfUrl));
    expect(result.fields.year).toBeUndefined();
  });
  it("withholds conflicting opening pages from separate source publication lines", () => {
    const req = createHebrewArticleRequest(raw());
    const first = readHebrewArticleFirstPage(req, page(), pdfUrl);
    const second = readHebrewArticleFirstPage(req, page().replace("463", "489"), pdfUrl + "?other=1");
    const result = resolveHebrewArticle(req, [...first, ...second]);
    expect(result.conflicts).toContain("firstPage");
    expect(result.fields.firstPage).toBeUndefined();
  });
  it("does not relax a shortened title", () => {
    const req = createHebrewArticleRequest('עומר פלד, רונן אברהם "צדק עיוור"');
    expect(readHebrewArticleFirstPage(req, page(articles[2]), pdfUrl)).toEqual([]);
  });
  it("reads mirrored RTL year brackets without changing the year", () => {
    const req = createHebrewArticleRequest(raw());
    expect(resolveHebrewArticle(req, readHebrewArticleFirstPage(req, page().replace("(1977)", ")1977("), pdfUrl)).fields).toMatchObject({ firstPage: "463", year: "1977" });
  });
  it("does not use a remote body reference when there is no abstract marker", () => {
    const req = createHebrewArticleRequest(raw());
    const text = `${f.title}\nמאת ${f.author}\nדיון משפטי\nנושא אחר\n${f.publication}`;
    expect(resolveHebrewArticle(req, readHebrewArticleFirstPage(req, text, pdfUrl)).fields.firstPage).toBeUndefined();
  });
});

describe("bounded academic redirects and isolated PDF acquisition", () => {
  it("follows a relative same-host landing redirect and retains final provenance", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/article/final" } })).mockResolvedValueOnce(new Response(html(), { headers: { "content-type": "text/html" } }));
    const records = await fetchHebrewArticleRecords(createHebrewArticleRequest(raw()), [{ url }], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toBe("https://law.tau.ac.il/article/final");
    expect(records[0]?.sourceUrl).toBe("https://law.tau.ac.il/article/final");
    expect(records[0]?.fields.firstPage).toBe("463");
  });
  it.each(["https://127.0.0.1/x", "http://law.tau.ac.il/x", "https://law.huji.ac.il/x", "https://evil.test/x", "https://user:password@law.tau.ac.il/x", url])("blocks redirect before fetching %s", location => {
    return (async () => {
      const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
      expect(await fetchHebrewArticleRecords(createHebrewArticleRequest(raw()), [{ url }], fetcher)).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(1);
    })();
  });
  it("stops after three validated hops", async () => {
    let hop = 0;
    const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: `/article/hop${++hop}` } }));
    await fetchHebrewArticleRecords(createHebrewArticleRequest(raw()), [{ url }], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it("reads a PDF after a safe redirect, passing only page 1 to the isolated extractor", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/article/file.pdf" } })).mockResolvedValueOnce(response());
    const extract = vi.fn(async () => parsed());
    const req = createHebrewArticleRequest(raw(f, false));
    const records = await fetchHebrewArticleRecords(req, [{ url }], fetcher, undefined, extract);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0]).toEqual([pdfBytes, expect.objectContaining({ startPage: 1, maxPages: 1, maxChars: 12000, deadlineMs: expect.any(Number) })]);
    expect(resolveHebrewArticle(req, records).fields.firstPage).toBe("463");
    expect(records[0]?.sourceUrl).toBe("https://law.tau.ac.il/article/file.pdf");
  });
  it("rejects a PDF over 512KB without extraction", async () => {
    const extract = vi.fn(async () => parsed());
    const fetcher = vi.fn(async () => new Response(new Uint8Array(512 * 1024 + 1), { headers: { "content-type": "application/pdf" } }));
    expect(await fetchHebrewArticleRecords(createHebrewArticleRequest(raw()), [{ url: pdfUrl }], fetcher, undefined, extract)).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
  });
  it("does not extract invalid PDF headers", async () => {
    const extract = vi.fn(async () => parsed());
    const fetcher = vi.fn(async () => new Response("not PDF", { headers: { "content-type": "application/pdf" } }));
    expect(await fetchHebrewArticleRecords(createHebrewArticleRequest(raw()), [{ url: pdfUrl }], fetcher, undefined, extract)).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
  });
  it.each(["empty", "failure", "truncated"])("fails closed for %s extraction without a retry", async outcome => {
    const fetcher = vi.fn(async () => response());
    const extract = vi.fn(async () => {
      if (outcome === "failure") throw new Error("fixture failure");
      const result = parsed(outcome === "empty" ? "" : page());
      if (outcome === "truncated") result.pages[0].truncated = true;
      return result;
    });
    const telemetry = newHebrewArticleTelemetry();
    const req = createHebrewArticleRequest(raw());
    const evidence = await fetchHebrewArticleRecords(req, [{ url: pdfUrl }], fetcher, telemetry.note, extract);
    expect(evidence).toEqual([]);
    expect(extract).toHaveBeenCalledTimes(1);
    const logs: string[] = [];
    telemetry.emitIfIncomplete(resolveHebrewArticle(req, evidence), line => logs.push(line));
    expect(logs[0]).toContain(outcome === "empty" ? '"direct_pdf_no_text":1' : '"direct_pdf_failed":1');
    expect(logs[0]).not.toContain(f.title);
    expect(logs[0]).not.toContain(pdfUrl);
  });
});
describe("bounded direct-record cascade", () => {
  const nli = "https://www.nli.org.il/he/articles/RAMBI990001234560205171/NLI";
  const third = "https://cris.haifa.ac.il/en/publications/contract-law-trends-and-shifts-in-2010/";
  const req = createHebrewArticleRequest('יהודה אדר "מגמות ותנודות בדין החוזים הכללי – ישראל 2010"');
  // Structured facts from the real catalog record; transport is mocked.
  const adar = (opening = "41", includeYear = true) => Object.entries({
    title: "מגמות ותנודות בדין החוזים הכללי - ישראל 2010", author: "יהודה אדר",
    journal_title: "דין ודברים: כתב-עת משפטי בין-תחומי", volume: "6", firstpage: opening,
    ...(includeYear ? { publication_date: "2011" } : {}),
  }).map(([k, v]) => `<meta name="citation_${k}" content="${v}">`).join("");
  const record = (content = adar()) => new Response(content, { headers: { "content-type": "text/html" } });

  it("reads a third candidate after a blocked source and an unreadable catalog, then stops", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(record("<h1>not an article record</h1>"))
      .mockResolvedValueOnce(record());
    const evidence = await fetchHebrewArticleRecords(req, [{ url: nli }, { url }, { url: third }, { url: pdfUrl }], fetcher);
    expect(fetcher.mock.calls.map(([candidate]) => candidate)).toEqual([nli, url, third]);
    expect(resolveHebrewArticle(req, evidence).fields).toMatchObject({ volume: "6", firstPage: "41", year: "2011" });
    expect(evidence[0]?.sourceUrl).toBe(third);
  });

  it("keeps search order and short-circuits on a complete first record", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(record());
    await fetchHebrewArticleRecords(req, [{ url: third }, { url: nli }], fetcher);
    expect(fetcher.mock.calls.map(([candidate]) => candidate)).toEqual([third]);
  });

  it("does not stop on partial evidence or suppress an encountered conflict", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(record(adar("42", false))).mockResolvedValueOnce(record())
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const evidence = await fetchHebrewArticleRecords(req, [{ url }, { url: third }, { url: nli }], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(resolveHebrewArticle(req, evidence).conflicts).toContain("firstPage");
  });

  it("does not treat a complete record for a different author as success", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(record(adar().replace("יהודה אדר", "יהודה בר")))
      .mockResolvedValueOnce(record());
    const evidence = await fetchHebrewArticleRecords(req, [{ url }, { url: third }], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(resolveHebrewArticle(req, evidence).fields.firstPage).toBe("41");
  });

  it("does not stop on a complete title-only match if another article can share its title", async () => {
    const titleOnly = createHebrewArticleRequest('"מגמות ותנודות בדין החוזים הכללי – ישראל 2010"');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(record())
      .mockResolvedValueOnce(record(adar().replace("יהודה אדר", "יהודה בר")));
    const evidence = await fetchHebrewArticleRecords(titleOnly, [{ url }, { url: third }], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(resolveHebrewArticle(titleOnly, evidence).fields.firstPage).toBeUndefined();
  });

  it("caps the number of unique allowed candidates", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 403 }));
    await fetchHebrewArticleRecords(req, ["https://example.org/a", url, url, third, nli, pdfUrl, url + "5"].map(url => ({ url })), fetcher);
    expect(fetcher.mock.calls.map(([candidate]) => candidate)).toEqual([url, third, nli, pdfUrl]);
  });

  it("aborts a stalled attempt without spending the entire shared budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })).mockResolvedValueOnce(record());
      const pending = fetchHebrewArticleRecords(req, [{ url }, { url: third }], fetcher);
      await vi.advanceTimersByTimeAsync(2999);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(resolveHebrewArticle(req, await pending).fields.firstPage).toBe("41");
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("does not start another candidate after the shared deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }));
      const candidates = [url, third, nli, pdfUrl].map(url => ({ url }));
      const pending = fetchHebrewArticleRecords(req, candidates, fetcher);
      await vi.advanceTimersByTimeAsync(8000);
      expect(await pending).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
});

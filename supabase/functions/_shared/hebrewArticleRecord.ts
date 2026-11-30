import type { AdarReadObserver } from "./adarArticleBenchmark.ts";
import { articleDirectRecordCandidate, articleIdentityMatches, isCompleteHebrewArticle, resolveHebrewArticle, type ArticleRequest, type ArticleEvidence, type ArticleFields, type ArticleTrace } from "./hebrewArticleEvidence.ts";
import { extractPdfPagesBounded, type IsolatedPdfOptions } from "./pdfExtractionBoundary.ts";
import { hasPdfHeader, readBoundedBody } from "./pdfExtractionProtocol.ts";
import type { ChunkedPdfResult } from "./largePdfChunkedExtract.ts";
import { readHebrewArticleFirstPage } from "./hebrewArticlePdf.ts";
import { bindLatinAuthor } from "./hebrewArticleLatinAuthor.ts";

const decode = (text: string) => text.replace(/&(?:amp|quot|apos|lt|gt|nbsp);|&#(?:x[\da-f]+|\d+);/gi, value => {
  const named: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };
  if (named[value.toLowerCase()]) return named[value.toLowerCase()];
  const n = value.startsWith("&#x") ? parseInt(value.slice(3), 16) : parseInt(value.slice(2), 10);
  return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : value;
});
const textOnly = (text: string) => decode(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** One article's Highwire metadata or labelled table. No model fields, page
 * timestamps, navigation, other articles' references or cross-page joining. */
export function readHebrewArticleRecord(request: ArticleRequest, html: string, sourceUrl: string): ArticleEvidence[] {
  if (request.kind !== "journal") return [];
  // NLI is admitted only through its dedicated article URLs, never search,
  // authority, book or collection pages. Only explicit article metadata binds.
  if (isNliArticleRecordUrl(sourceUrl)) {
    const linked = readNliArticleMetadata(request, html, sourceUrl);
    if (linked.length) return linked;
  }
  const values = new Map<string, string[]>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const attrs: Record<string, string> = {};
    for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? "").trim();
    const key = (attrs.name || attrs.property || "").toLowerCase();
    if (!key.startsWith("citation_") || !attrs.content) continue;
    values.set(key, [...(values.get(key) || []), attrs.content]);
  }
  const one = (key: string) => {
    const entries = [...new Set(values.get(key) || [])];
    return entries.length === 1 ? entries[0] : undefined;
  };
  const latinAuthors = values.get("citation_author") || [];
  const metaAuthor = latinAuthors.some(a => /[א-ת]/.test(a)) ? latinAuthors.join(" ו") : latinAuthors.join(" and ");
  const fields: ArticleFields = { articleTitle: one("citation_title"), author: metaAuthor || undefined,
    journalName: one("citation_journal_title"), volume: one("citation_volume"), notebook: one("citation_issue"), firstPage: one("citation_firstpage") };
  const date = one("citation_publication_date") || one("citation_date");
  if (date && /^(?:19|20)\d{2}(?:$|[-/])/.test(date)) fields.year = date.slice(0, 4);
  if (fields.firstPage && !/^\d{1,5}$/.test(fields.firstPage)) delete fields.firstPage;
  Object.assign(fields, bindLatinAuthor(request.supplied.author, fields));
  const metaMatches = articleDirectRecordCandidate(request, fields);
  const metaEvidence: ArticleEvidence[] = metaMatches ? [{ fields, sourceUrl, quote: JSON.stringify(Object.fromEntries(values)), origin: "direct_record" }] : [];
  if (metaMatches && fields.journalName && fields.volume && fields.firstPage && fields.year) return metaEvidence;

  // Structured publication tables are read only when the page heading and an
  // explicit author row bind them to this article. A second table is ambiguous.
  // Page chrome (menus, footers) may hold other tables/lists; only blocks with
  // an explicit author row are publication records, and exactly one may exist.
  const authorRow = /<t[dh]\b[^>]*>\s*(?:מחבר|מחברים|מאת|authors?)\s*:?\s*<\/t[dh]>|<dt\b[^>]*>\s*(?:מחבר|מחברים|מאת|authors?)\s*:?\s*<\/dt>/i;
  const tables = (html.match(/<table\b[^>]*>[\s\S]*?<\/table>/gi) || []).filter(t => authorRow.test(t));
  const lists = (html.match(/<dl\b[^>]*>[\s\S]*?<\/dl>/gi) || []).filter(l => authorRow.test(l));
  if (tables.length + lists.length !== 1) return metaEvidence;
  const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const tableFields: ArticleFields = { ...(metaMatches ? fields : {}), articleTitle: heading ? textOnly(heading) : fields.articleTitle };
  const names: Record<string, keyof ArticleFields> = { "מחבר": "author", "מחברים": "author", "מאת": "author", "כתב עת": "journalName", "שם כתב העת": "journalName", "כרך": "volume", "חוברת": "notebook", "עמודים": "firstPage", "עמוד ראשון": "firstPage", "שנת פרסום": "year", "שנה": "year", "author": "author", "authors": "author", "journal": "journalName", "volume": "volume", "issue number": "notebook", "pages (from-to)": "firstPage", "publication status": "year" };
  const source = tables[0] || lists[0];
  const rows = tables[0] ? (source.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || []).map(row =>
    [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m => textOnly(m[1]))) :
    [...source.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)].map(m => [textOnly(m[1]), textOnly(m[2])]);
  for (const cells of rows) {
    const key = names[cells[0]?.replace(/:$/, "").toLowerCase()];
    if (!key || cells.length !== 2) continue;
    const value = key === "firstPage" ? cells[1].match(/^(\d{1,5})(?:\s*[–—-]\s*\d{1,5})?$/)?.[1] :
      key === "year" ? cells[1].match(/^(?:Published\s*[-–]\s*)?(\d{4})$/i)?.[1] : cells[1];
    if (!value || (key === "year" && !/^\d{4}$/.test(value))) continue;
    if (tableFields[key] && tableFields[key] !== value) return [];
    tableFields[key] = value;
  }
  if (tableFields.author) tableFields.author = bindLatinAuthor(request.supplied.author, { author: tableFields.author }).author;
  return articleDirectRecordCandidate(request, tableFields) ? [{ fields: tableFields, sourceUrl, quote: textOnly(source), origin: "direct_record" }] : metaEvidence;
}

export function isNliArticleRecordUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && !u.search &&
      ["nli.org.il", "www.nli.org.il"].includes(u.hostname) &&
      /^\/(?:he|en|ar)\/articles\/(?:NNL_ALEPH|RAMBI)\d+\/NLI\/?$/i.test(u.pathname);
  } catch { return false; }
}

/** Schema.org article objects are independent records. No joining with book,
 * navigation or other article objects; no publication dates from page chrome. */
function readNliArticleMetadata(request: ArticleRequest, html: string, sourceUrl: string): ArticleEvidence[] {
  const object = (v: unknown): Record<string, unknown> | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  const scalar = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
  const hasType = (o: Record<string, unknown>, type: string) => [o["@type"]].flat().includes(type);
  const records: ArticleEvidence[] = [];
  for (const script of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed: unknown;
    try { parsed = JSON.parse(script[1]); } catch { continue; }
    const root = object(parsed);
    const nodes = Array.isArray(parsed) ? parsed : Array.isArray(root?.["@graph"]) ? root["@graph"] : [parsed];
    for (const node of nodes) {
      const article = object(node);
      if (!article || !hasType(article, "ScholarlyArticle")) continue;
      const authors = [article.author].flat().map(a => {
        const person = object(a);
        return person && hasType(person, "Person") ? scalar(person.name) : scalar(a);
      });
      if (!authors.length || authors.some(a => !a)) continue;
      let part = object(article.isPartOf);
      const joined = authors.some(a => /[א-ת]/.test(a!)) ? authors.join(" ו") : authors.join(" and ");
      const fields: ArticleFields = bindLatinAuthor(request.supplied.author, { articleTitle: scalar(article.headline) || scalar(article.name), author: joined });
      if (part && hasType(part, "PublicationIssue")) {
        fields.notebook = scalar(part.issueNumber);
        part = object(part.isPartOf);
      }
      if (part && hasType(part, "PublicationVolume")) {
        fields.volume = scalar(part.volumeNumber);
        part = object(part.isPartOf);
      }
      if (part && hasType(part, "Periodical")) fields.journalName = scalar(part.name);
      const first = scalar(article.pageStart);
      if (first && /^\d{1,5}$/.test(first)) fields.firstPage = first;
      const date = scalar(article.datePublished);
      if (date && /^(?:19|20)\d{2}(?:$|[-/])/.test(date)) fields.year = date.slice(0, 4);
      if (articleDirectRecordCandidate(request, fields)) records.push({ fields, sourceUrl, quote: JSON.stringify(article), origin: "direct_record" });
    }
  }
  return records;
}

/** Fixed public academic origins, no credentials/ports/IPs or
 * crawling. Only URLs returned by the existing discovery request are read. */
export function isHebrewArticleRecordUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      (isNliArticleRecordUrl(value) || ["tau.ac.il", "huji.ac.il", "biu.ac.il", "haifa.ac.il"].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`)));
  } catch { return false; }
}

const DIRECT_RECORD_MAX_CANDIDATES = 4;
const DIRECT_RECORD_BUDGET_MS = 8000;
const DIRECT_RECORD_ATTEMPT_MS_WITH_FALLBACK = 3000;

function hasCompleteDirectRecord(request: ArticleRequest, evidence: ArticleEvidence[], records: ArticleEvidence[]): boolean {
  // A title-only match can be ambiguous. A partial record or user-supplied
  // field must not cause early exit, and any observed conflict stays visible.
  if (!request.supplied.author || !records.some(({ fields }) =>
    articleIdentityMatches(request, fields) && fields.journalName && fields.volume &&
    fields.firstPage && (fields.year || fields.hebrewYear)
  )) return false;
  const resolved = resolveHebrewArticle(request, evidence);
  return resolved.conflicts.length === 0 && isCompleteHebrewArticle(resolved) && !!resolved.fields.volume;
}

type PdfExtractor = (bytes: Uint8Array, options: IsolatedPdfOptions) => Promise<ChunkedPdfResult>;

export async function fetchHebrewArticleRecords(request: ArticleRequest, results: unknown, fetchImpl: typeof fetch, trace?: ArticleTrace, extractPdf: PdfExtractor = extractPdfPagesBounded, observer?: AdarReadObserver): Promise<ArticleEvidence[]> {
  if (request.kind !== "journal" || !Array.isArray(results)) return [];
  const urls = [...new Set(results.flatMap(r => r && typeof r === "object" && typeof r.url === "string" && isHebrewArticleRecordUrl(r.url) ? [r.url] : []))]
    .slice(0, DIRECT_RECORD_MAX_CANDIDATES);
  observer?.queue(urls);
  const evidence: ArticleEvidence[] = [];
  const deadline = performance.now() + DIRECT_RECORD_BUDGET_MS;
  for (const [index, url] of urls.entries()) {
    const now = performance.now();
    const remaining = deadline - now;
    if (remaining <= 0) break;
    const attemptMs = index + 1 < urls.length ? Math.min(DIRECT_RECORD_ATTEMPT_MS_WITH_FALLBACK, remaining) : remaining;
    const attemptDeadline = now + attemptMs;
    const observed = observer?.reading(url);
    trace?.("direct_attempts");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.ceil(attemptMs));
    let response: Response | undefined;
    try {
      let current = url;
      const visited = new Set([current]);
      // Keep manual redirects: validate every hop BEFORE sending a request.
      // No cross-host redirects, including other allowlisted universities.
      for (let hop = 0; hop <= 3; hop++) {
        if (controller.signal.aborted || performance.now() >= attemptDeadline) {
          if (observed) observed.fetchFailure = "timeout";
          trace?.("direct_unreadable"); response = undefined; break;
        }
        response = await fetchImpl(current, { redirect: "manual", signal: controller.signal, headers: { Accept: "text/html, application/pdf" } });
        if (observed) observed.status = response.status;
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get("location");
        let next: string | undefined;
        try { next = location ? new URL(location, current).href : undefined; } catch { /* blocked */ }
        try { void response.body?.cancel().catch(() => {}); } catch { /* best effort */ }
        if (!next || hop === 3 || visited.has(next) || !isHebrewArticleRecordUrl(next) || new URL(next).hostname !== new URL(url).hostname) {
          trace?.("direct_redirect_blocked"); response = undefined; break;
        }
        trace?.("direct_redirect_followed"); visited.add(next); current = next;
      }
      if (!response) continue;
      // Auto-following test/adaptor implementations must not bypass the gate.
      if (response.url && response.url !== current) { trace?.("direct_redirect_blocked"); continue; }
      if (!response.ok) { trace?.("direct_http_error"); continue; }
      const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const pdf = mime === "application/pdf";
      if (observed) observed.contentType = pdf ? "pdf" : mime === "text/html" ? "html" : "other";
      if (!pdf && mime !== "text/html") { trace?.("direct_mime_unsupported"); trace?.("direct_unreadable"); continue; }
      const limit = pdf ? 512 * 1024 : 1024 * 1024;
      if (Number(response.headers.get("content-length")) > limit) { trace?.("direct_body_too_large"); trace?.("direct_unreadable"); continue; }
      const bytes = await readBoundedBody(response.body, limit, controller.signal);
      let records: ArticleEvidence[];
      if (pdf) {
        trace?.("direct_pdf_attempts");
        if (!hasPdfHeader(bytes)) { trace?.("direct_pdf_failed"); trace?.("direct_unreadable"); continue; }
        try {
          const pdfBudget = Math.floor(Math.min(deadline, attemptDeadline) - performance.now());
          if (pdfBudget <= 0 || controller.signal.aborted) { trace?.("direct_unreadable"); continue; }
          const parsed = await extractPdf(bytes, { startPage: 1, maxPages: 1, maxChars: 12000, deadlineMs: pdfBudget, signal: controller.signal });
          const page = parsed.pages[0];
          if (page?.page !== 1 || page.status === "error" || page.truncated || parsed.pages.length !== 1) { trace?.("direct_pdf_failed"); continue; }
          if (page.status === "empty" || !parsed.text.trim()) { trace?.("direct_pdf_no_text"); continue; }
          records = readHebrewArticleFirstPage(request, parsed.text.slice(page.start, page.end), current);
        } catch { trace?.("direct_pdf_failed"); trace?.("direct_unreadable"); continue; }
      } else {
        records = readHebrewArticleRecord(request, new TextDecoder().decode(bytes), current);
      }
      if (controller.signal.aborted || performance.now() >= Math.min(deadline, attemptDeadline)) { if (observed) observed.fetchFailure = "timeout"; trace?.("direct_unreadable"); continue; }
      if (observed) observed.accepted = records.length > 0;
      trace?.(records.length ? "direct_accepted" : "direct_no_match");
      evidence.push(...records);
      if (hasCompleteDirectRecord(request, evidence, records)) break;
    } catch (error) {
      if (observed) observed.fetchFailure = controller.signal.aborted || performance.now() >= attemptDeadline ? "timeout" : "read_error";
      trace?.(error instanceof Error && error.message === "pdf_boundary_body_too_large" ? "direct_body_too_large" : "direct_stream_error");
      trace?.("direct_unreadable"); /* No guessed replacement or retry. */
    } finally {
      try { void response?.body?.cancel().catch(() => {}); } catch { /* best effort */ }
      clearTimeout(timer);
    }
  }
  return evidence;
}
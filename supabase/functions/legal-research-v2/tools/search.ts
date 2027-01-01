/** Discovery only. Only a verified read of a document can furnish evidence. */
import type { IndexHints } from "./designBCorpus.ts";
import { discoveryTarget, type LocalCheck, localVersion, probeLocalDiscovery } from "./designBSearch.ts";
import { isCorpusId, publicCandidateUrl } from "./corpusHandle.ts";
import type { SearchResult, SearchScope } from "../types.ts";
import { isSafeFetchUrl } from "../shared/urlSafety.ts";
import { localSearchQueries } from "./localSearchQuery.ts";
import { detectDockets, type SupabaseClient } from "../shared/primitives.ts";
import { nextResultId, resetResultIds } from "./resultIds.ts";

import { rawQueryKey, runRawWebSearch, type RawWebSearchInput } from "./rawWebSearch.ts";

export function resetSearchResultIds(): void {
  resetResultIds();
}

// Use provider-returned URLs throughout. Scope hints never turn a snippet
// into authority. Do not infer jurisdiction from the alphabet of the query.
export function directSearchInput(query: string, scope: Exclude<SearchScope, "corpus">, limit: number, israeliCaseDiscovery = false): RawWebSearchInput {
  if (scope === "academic") return { query: query + " " + (/[א-ת]/u.test(query) ? "מאמר כתב עת" : "journal article"), limit };
  if (scope === "official") {
    const il = /ישראל|כנסת|בג["״]?ץ|חוק החוזים|חוק יסוד|\bIsrael(?:i)?\b/iu.test(query);
    const eu = /האיחוד האירופי|\b(?:EU|GDPR|CJEU|EUR-Lex)\b/iu.test(query);
    const foreign = /ארצות הברית|בריטניה|קנדה|אוסטרליה|\b(?:UK|US|USA|Canada|Australia)\b/iu.test(query);
    if (il && !eu && !foreign) return { query, limit, domain_filter: ["gov.il", "knesset.gov.il", "court.gov.il"] };
    if (eu && !il && !foreign) return { query, limit, domain_filter: ["europa.eu"] };
    return { query: query + " " + (/[א-ת]/u.test(query) ? "אתר רשמי" : "official"), limit };
  }
  const input: RawWebSearchInput = { query, limit };
  // Limit only a first, expressly Israeli case search. Later searches
  // remain broad. Domains are fixed server-side, never taken from a file.
  if (israeliCaseDiscovery && scope === "web") {
    input.domain_filter = ["court.gov.il", "psakdin.co.il", "he.afiklaw.com", "nevo.co.il", "judgments.org.il"];
    if (!/פסק[י]?[-־ ]דין|פס["״]ד|\d+\/\d+/u.test(input.query)) input.query += " פסק דין";
  }
  return input;
}

async function directSearch(query: string, scope: Exclude<SearchScope, "corpus">, limit: number,
  known?: ReadonlyMap<string, SearchResult>, israeliCaseDiscovery = false, deferResultIds = false): Promise<{ results: SearchResult[]; error?: string; reused?: boolean }> {
  const input = directSearchInput(query, scope, limit, israeliCaseDiscovery);
  const key = rawQueryKey(input);
  const prior = known && [...known.values()].filter(r => r.query_key === key && r.url);
  const out = prior?.length ? { results: prior, reused: true, error: undefined }
    : deferResultIds ? await runRawWebSearch(input, { deferResultIds: true })
    : await runRawWebSearch(input);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const item of out.results) {
    if (!item.url || !isSafeFetchUrl(item.url)) continue;
    const url = new URL(item.url);
    url.hash = "";
    if (seen.has(url.href) || url.username || url.password) continue;
    if (input.domain_filter && !input.domain_filter.some(d => url.hostname === d || url.hostname.endsWith("." + d))) continue;
    seen.add(url.href);
    results.push({ ...item, origin: "perplexity:" + scope });
    if (results.length >= limit) break;
  }
  return { results, error: out.error, ...(prior?.length ? { reused: true } : {}) };
}

function toResult(input: Omit<SearchResult, "result_id" | "possible_docket"> & {
  possible_docket?: string;
}, deferResultIds: boolean): SearchResult {
  const dockets = detectDockets(`${input.title} ${input.snippet ?? ""}`);
  return {
    result_id: deferResultIds ? "" : nextResultId(),
    ...input,
    possible_docket: input.possible_docket ?? dockets[0]?.number,
  };
}

async function corpusSearch(
  admin: SupabaseClient,
  query: string,
  limit: number,
  corpusOnly: boolean,
  deferResultIds: boolean,
  designB = false,
  signal?: AbortSignal,
): Promise<{ results: SearchResult[]; error?: string }> {
  try {
    for (const search_query of localSearchQueries(query)) {
      if (signal?.aborted) return { results: [], error: "corpus_timeout" };
      const request = admin.rpc("search_legal_chunks_text", {
        search_query, match_count: limit,
      });
      const { data, error } = await (signal && request.abortSignal ? request.abortSignal(signal) : request);
      if (error) return { results: [], error: `corpus_rpc_error: ${error.message}` };
      const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>;
      const results: SearchResult[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        // Only a server-issued ID can open a local document. A public link is
        // metadata and does not displace the body, even during mixed research.
        const id = isCorpusId(row.document_id) ? row.document_id : undefined;
        if (designB && !id) continue;
        const version = designB ? localVersion(row.metadata) : undefined;
        const url = designB && !corpusOnly ? publicCandidateUrl(row.source_url)
          : !corpusOnly && typeof row.source_url === "string" && isSafeFetchUrl(row.source_url)
          ? row.source_url : undefined;
        const key = id ?? url;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        results.push(toResult({
          title: String(row.document_title ?? "מסמך מקומי"),
          url,
          snippet: version ? `${version.note} · ${String(row.chunk_content ?? "")}`.slice(0, 600)
            : typeof row.chunk_content === "string" ? row.chunk_content.slice(0, 600) : undefined,
          ...(version?.sha ? { local_body_sha256: version.sha } : {}),
          origin: "corpus",
          ...(id ? { local_document_id: id, candidate_kind: "local_document" as const } : {}),
          possible_source_type: typeof row.source_type === "string" ? row.source_type : undefined,
        }, deferResultIds));
        if (results.length >= limit) break;
      }
      if (results.length) return { results };
    }
    return { results: [] };
  } catch (e) {
    return { results: [], error: `corpus_error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface SearchToolInput {
  query: string;
  scope?: SearchScope;
  limit?: number;
}

export interface SearchToolOutput extends IndexHints {
  local_check?: LocalCheck;
  reused?: boolean;
  results: SearchResult[];
  scope: SearchScope;
  error?: string;
}

export async function runSearch(
  admin: SupabaseClient,
  input: SearchToolInput,
  options?: { corpusOnly: boolean; designB?: boolean; known?: ReadonlyMap<string, SearchResult>; israeliCaseDiscovery?: boolean; deferResultIds?: boolean },
): Promise<SearchToolOutput> {
  if (options?.corpusOnly && input.scope !== "corpus") {
    return { results: [], scope: "corpus", error: "corpus_scope_required" };
  }
  const scope: SearchScope = input.scope ?? "web";
  const limit = Math.max(1, Math.min(10, input.limit ?? 6));
  const query = String(input.query ?? "").trim();
  if (!query) return { results: [], scope, error: "empty_query" };
  if (options?.designB && !options.corpusOnly && (input.scope === undefined || scope === "corpus")) {
    const target = discoveryTarget(query);
    // A publication in the official gazette is not the consolidated law.
    // Never suppress live discovery based on an unqualified statute lookup.
    const localOnly = scope === "corpus";
    const eligible = !localOnly && (!!target?.docket || (!!target?.statute && query.startsWith("נוסח מקורי ")));
    const live = () => directSearch(query, "web", limit, options.known, options.israeliCaseDiscovery, options.deferResultIds);
    // Ordinary keyword and applicability searches always need the web. Do
    // their bounded local probe concurrently, with no extra model round trip.
    const [local, parallelWeb] = await Promise.all([
      probeLocalDiscovery(admin, query, target, eligible, signal => corpusSearch(admin, query, limit, false, true, true, signal)),
      localOnly || eligible ? undefined : live(),
    ]);
    // Allocate only live handles. A timed-out probe has no visible effects.
    const assign = (r: SearchResult) => ({ ...r, result_id: options.deferResultIds ? "" : nextResultId() });
    const hints = { index_status: local.index_status,
      ...(!localOnly && local.related_publications ? { related_publications: local.related_publications } : {}) };
    if (localOnly || local.local_check === "exact") {
      return { ...hints, scope: "corpus", local_check: local.local_check, results: local.results.slice(0, limit).map(assign) };
    }
    const web = parallelWeb ?? await live();
    // Keep the first live result even with limit=1. A stale stored copy and a
    // live route to the same URL are distinct choices for the agent.
    const slots = Math.max(0, limit - (web.results.length ? 1 : 0));
    const localRows = local.results.slice(0, Math.min(slots, web.results.length ? 2 : limit)).map(assign);
    // Both web tools reuse every discovered handle bearing this query key.
    // A mixed preview that displaced web choices is not a complete web cache.
    // Preserve the keys of an earlier complete search when reusing its handles.
    const truncated = !web.reused && web.results.length + localRows.length > limit;
    const visibleWeb = web.results.slice(0, limit - localRows.length)
      .map(r => truncated ? { ...r, query_key: undefined } : r);
    const results = [...visibleWeb.slice(0, 1), ...localRows, ...visibleWeb.slice(1)];
    return { ...web, ...hints, scope: "web", local_check: local.local_check, results };
  }
  const out = scope === "corpus"
    ? await corpusSearch(admin, query, limit, !!options?.corpusOnly, !!options?.deferResultIds, options?.designB)
    : await directSearch(query, scope, limit, options?.known, options?.israeliCaseDiscovery, options?.deferResultIds);
  return { ...out, scope };
}

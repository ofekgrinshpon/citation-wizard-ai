import { isSafeFetchUrl } from "../shared/urlSafety.ts";
import { isDiscoveryEndpointUrl } from "../shared/bibliographic.ts";
import type { EvidenceSource, SearchResult } from "../types.ts";

export const isCorpusId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

type StoredSource = Pick<EvidenceSource, "origin" | "source_id" | "is_actual_document" | "fetch_status">;
export type CorpusStore = { get(id: string): StoredSource | null | undefined };

/** The model may reference an issued handle, never supply its backing locator. */
export function isCorpusRead(
  args: { url?: unknown; source_id?: unknown; result_id?: unknown; want?: unknown; refetch_reason?: unknown },
  discovered: ReadonlyMap<string, SearchResult>,
  store?: CorpusStore,
): boolean {
  if (args.url != null || args.refetch_reason != null ||
    (args.want != null && args.want !== "relevant_section") || "local_document_id" in args) return false;
  if (typeof args.result_id === "string" && args.source_id == null) {
    const record = discovered.get(args.result_id);
    return !!args.result_id && record?.result_id === args.result_id && record.origin === "corpus" &&
      record.candidate_kind === "local_document" && isCorpusId(record.local_document_id);
  }
  if (typeof args.source_id === "string" && args.result_id == null) {
    const source = store?.get(args.source_id);
    return !!args.source_id && source?.source_id === args.source_id && source.origin === "local_corpus" &&
      source.fetch_status === "ok" && source.is_actual_document;
  }
  return false;
}

export function publicCandidateUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !isSafeFetchUrl(value)) return;
  const u = new URL(value);
  if (u.username || u.password || isDiscoveryEndpointUrl(value)) return;
  for (const key of u.searchParams.keys()) {
    if (/^(?:access[-_]?token|token|sig(?:nature)?|key|api[-_]?key|auth(?:orization)?|session(?:id)?|x-(?:amz|goog)-.+)$/i.test(key)) return;
  }
  return value;
}

/** Open the exact indexed revision. A search preview never supplies evidence. */
import { identifyTitle, lawKey, titleYear } from "../corpus/editions.ts";
import { docketKey, judgmentFacts, proceedingKey } from "../corpus/judgments.ts";
import { provisionKey } from "../corpus/statutes.ts";
import { sha256Hex, type SupabaseClient } from "../shared/primitives.ts";
import type { EvidenceSource, ExpectedAuthorityIdentity, SearchResult } from "../types.ts";
import { corroborateAuthority, type CorroborationResult } from "./authorityCorroboration.ts";
import { isCorpusId, publicCandidateUrl } from "./corpusHandle.ts";
import { designBStatuteTitle } from "./designBIngest.ts";
import { lookupBodyProvision } from "./designBRead.ts";
import type { LocalDocumentRow } from "./localCorpusBody.ts";

interface IndexedDocument extends LocalDocumentRow {
  stamp: string;
  body_sha256: string;
  source_type: string;
  ingestion_status: "complete";
  metadata: Record<string, unknown>;
}

const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);

export async function openIndexedDocument(
  admin: SupabaseClient | undefined | null, discovery: SearchResult, signal?: AbortSignal,
): Promise<IndexedDocument | null> {
  const { local_document_id: id, corpus_stamp: stamp, local_body_sha256: sha } = discovery;
  if (!admin || signal?.aborted || !isCorpusId(id) || !digest(stamp) || !digest(sha) ||
      discovery.origin !== "corpus" || discovery.candidate_kind !== "local_document") return null;
  try {
    const request = admin.rpc("design_b_corpus_lookup", { p_request: { kind: "read", id, stamp } });
    const { data, error } = await (signal && request.abortSignal ? request.abortSignal(signal) : request);
    if (signal?.aborted || error || !Array.isArray(data) || data.length !== 1) return null;
    const row = data[0];
    if (row?.id !== id || row.stamp !== stamp || row.ingestion_status !== "complete" ||
        !["israeli_law", "caselaw", "supreme_court_il"].includes(row.source_type) ||
        row.source_type !== discovery.possible_source_type || row.title !== discovery.title ||
        typeof row.title !== "string" || !row.title.trim() || row.title.includes("\0") ||
        (row.source_url !== null && typeof row.source_url !== "string") ||
        row.body_sha256 !== sha || typeof row.content !== "string" || !row.content.trim() ||
        row.content.includes("\0") || await sha256Hex(row.content) !== sha) return null;
    const url = publicCandidateUrl(row.source_url);
    if (url !== discovery.url) return null;
    return {
      id, stamp, title: row.title, content: row.content, source_url: url, body_sha256: sha,
      source_type: row.source_type, ingestion_status: "complete",
      citation: typeof row.citation === "string" ? row.citation : null,
      case_number: typeof row.case_number === "string" ? row.case_number : null,
      metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    };
  } catch {
    // Missing migration, timeout, malformed response or changed revision.
    // Do not retry by id alone, or fetch the corresponding URL implicitly.
    return null;
  }
}

/** Do not corroborate a catalogue match with that same catalogue label.
 * A requested path has to exist in the actual text retained for this run. */
export function corroborateIndexedDocument(
  entry: EvidenceSource, discovery: SearchResult, originalHeader: string, expected?: ExpectedAuthorityIdentity,
): CorroborationResult {
  const text = entry.extracted_text;
  const sections: string[] = [];
  if (expected?.docket) {
    // Repeated running headers are removed when producing the canonical
    // body. Verify the caption on the pinned original, then require the
    // independent judgment-body gate below on the canonical evidence.
    const caption = judgmentFacts({ title: "", content: originalHeader }).dockets[0];
    const proceeding = proceedingKey(expected.docket);
    if (!caption || discovery.possible_source_type === "israeli_law" ||
        caption.number !== docketKey(expected.docket) || (proceeding && proceeding !== caption.proceeding)) {
      return { corroborated: false, basis: "docket_mention_not_self_identifying", detail: "unconfirmed caption" };
    }
  } else if (expected?.statute) {
    const identity = identifyTitle(discovery.title, text);
    const year = titleYear(expected.statute) ?? titleYear(discovery.title);
    const key = lawKey(expected.statute);
    // Gazette scans can have a masthead before the act. Require the same
    // single dated heading used by the public reader in that case.
    const heading = identity.basis === "heading" || identity.basis === "corroborated"
      ? identity.fullTitle : designBStatuteTitle(text) ?? text.slice(0, 600).split("\n", 1)[0];
    if (discovery.possible_source_type !== "israeli_law" || lawKey(discovery.title) !== key ||
        identity.basis === "conflict" || identity.warnings.includes("unmatched_page_heading") ||
        lawKey(heading) !== key || (year && titleYear(heading) !== year)) {
      return { corroborated: false, basis: "statute_title_absent_from_body", detail: "unconfirmed heading or year" };
    }
    if (expected.section) {
      let found = false;
      try {
        const [section, sub] = provisionKey(expected.section, "");
        const match = lookupBodyProvision(entry, section, sub);
        found = !!match && match !== "ambiguous";
      } catch { /* A malformed path cannot establish a binding. */ }
      if (!found) {
        return { corroborated: false, basis: "statute_section_absent_from_body", detail: "unconfirmed provision" };
      }
      sections.push(expected.section);
    }
    expected = { ...expected, statute: key };
  }
  return corroborateAuthority({
    expected, title: "", text, identity_fields: { dockets: [], statutes: [], sections },
    is_actual_document: entry.is_actual_document,
  });
}

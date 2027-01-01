/**
 * Design B discovery. A cheap local probe can replace live discovery only
 * when the agent asks for one unambiguous, recently acquired public text.
 * It does not register a read, serve quotes or establish applicability.
 */
import type { ExpectedAuthorityIdentity, SearchResult } from "../types.ts";
import {
  assessPrimaryDocumentDocket, detectDockets, normalizeDocketText, normalizedDocketId,
  sha256Hex, type SupabaseClient,
} from "../shared/primitives.ts";
import { indexedDiscovery, type IndexHints } from "./designBCorpus.ts";
import { openIndexedDocument } from "./designBCorpusOpen.ts";
import { authorityKeyOf } from "./acquisitionLedger.ts";
import { corroborateAuthority, statuteCoreName } from "./authorityCorroboration.ts";
import { isCorpusId, publicCandidateUrl } from "./corpusHandle.ts";
import { designBStatuteTitle, publicDocument } from "./designBIngest.ts";
import { checkIsActualDocument } from "./fetch.ts";
import { docketVariants, loadLocalDocument } from "./localCorpusBody.ts";

type Row = Record<string, unknown>;
export type LocalCheck = "exact" | "ambiguous" | "partial" | "miss" | "unavailable";
interface Probe extends IndexHints { results: SearchResult[]; local_check: LocalCheck }
type LexicalSearch = (signal: AbortSignal) => Promise<{ results: SearchResult[]; error?: string }>;

export function localVersion(raw: unknown) {
  const meta = (raw && typeof raw === "object" ? raw : {}) as Row;
  const sha = meta.design_b === true && typeof meta.body_sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(meta.body_sha256) ? meta.body_sha256 : undefined;
  const acquired = sha && typeof meta.fetched_at === "string" ? Date.parse(meta.fetched_at) : NaN;
  const date = Number.isFinite(acquired) ? new Date(acquired).toISOString().slice(0, 10) : "?";
  const hint = sha ? `עותק ${sha.slice(0, 10)} · נקלט ${date}` : "גרסה לא ידועה";
  const original = meta.reuse_family === "knesset_lsr" ? "פרסום מקורי · " : "";
  return { sha, acquired, basis: meta.identity_basis, family: meta.reuse_family,
    note: `${original}${hint} · תחולה לא נבדקה` };
}

// An extra term, a court qualifier, a date or a second authority must not
// disappear behind a document match. These searches still get live results.
export function discoveryTarget(raw: string): ExpectedAuthorityIdentity | undefined {
  const query = raw.replace(/^נוסח מקורי (?=חוק|סעיף)/u, "");
  if (query.length > 180) return;
  const refs = detectDockets(query);
  if (refs.length === 1) {
    const ref = refs[0];
    if (ref.variants.some(v => normalizeDocketText(v) === normalizeDocketText(query))) {
      return { docket: `${ref.prefix_he} ${ref.number}` };
    }
    return;
  }
  const before = query.match(/^סעיף\s+(\d{1,3}[א-ת]?)\s+ל(.+)$/u);
  const after = query.match(/^(.+?)\s+סעיף\s+(\d{1,3}[א-ת]?)$/u);
  const statute = (before?.[2] ?? after?.[1] ?? query).trim();
  if (!/^(?:חוק(?:[-־ ]יסוד)?|פקודת|תקנות)[: ]+[א-ת][א-ת "'׳״():־-]{2,}(?:, *ה?ת[א-ת"'׳״]+[-־– ](?:19|20)\d{2})?$/u.test(statute) ||
    /תיקון|נוסח|עדכני|תחולה|היסטורי|פסיקה|תוקף|הוראת שעה/u.test(statute)) return;
  return { statute, section: before?.[1] ?? after?.[2] };
}

// The freshness window is only an eligibility bound for skipping discovery.
// Even a fresh capture is not proof of the law in force on any date.
const MAX_AGE_MS = 24 * 60 * 60 * 1_000;

async function canSkipLive(
  admin: SupabaseClient, row: Row, target: ExpectedAuthorityIdentity, candidate: SearchResult, signal: AbortSignal,
): Promise<boolean> {
  const version = localVersion(row.metadata);
  const age = Date.now() - version.acquired;
  if (!version.sha || !(age >= 0 && age <= MAX_AGE_MS) || row.ingestion_status !== "complete" ||
      !candidate.local_document_id || !candidate.url?.startsWith("https://")) return false;
  if (publicDocument(candidate.url) !== version.family ||
    (target.docket ? version.family !== "supreme_judgments" || version.basis !== "docket_present_in_body"
      : version.family !== "knesset_lsr" || version.basis !== "statute_title_present_in_body")) return false;
  // Only a unique candidate passing the cheap gates warrants a body preflight.
  // Fetch checks the version again on the agent's actual read.
  const body = candidate.corpus_stamp ? await openIndexedDocument(admin, candidate, signal)
    : await loadLocalDocument(admin, candidate.local_document_id);
  if (candidate.corpus_stamp) {
    const current = localVersion(body && "metadata" in body ? body.metadata : null);
    if (current.sha !== version.sha || current.acquired !== version.acquired ||
      current.family !== version.family || current.basis !== version.basis) return false;
  }
  const text = body?.content;
  if (!body || body.id !== row.id || body.title !== row.title || body.source_url !== candidate.url ||
      !text || text.length >= 200_000 || await sha256Hex(text) !== version.sha || !checkIsActualDocument(text).is_actual_document) return false;
  if (target.docket) {
    const ref = detectDockets(target.docket)[0];
    const ids = assessPrimaryDocumentDocket(text.slice(0, 2_000)).primary_docket_ids;
    const labels = detectDockets(body.title);
    if (!ref || labels.length !== 1 || ids.length !== 1 ||
      ids[0] !== normalizedDocketId(ref) || ids[0] !== normalizedDocketId(labels[0]) ||
      !/פסק[\s־-]*דין/u.test(text.slice(0, 3_000)) ||
      /תקציר|החלטת ביניים/u.test(body.title + " " + text.slice(0, 250))) return false;
    return corroborateAuthority({
      expected: target, title: "", text, identity_fields: { dockets: [], statutes: [], sections: [] },
      is_actual_document: true,
    }).corroborated;
  }
  const heading = designBStatuteTitle(text);
  if (!target.statute || !heading || heading !== body.title ||
      statuteCoreName(heading) !== statuteCoreName(target.statute) ||
      (/\d/.test(target.statute) && normalizeDocketText(heading) !== normalizeDocketText(target.statute))) return false;
  // A cross-reference is not a section heading. Subsections and unclear
  // layout are intentionally left to the agent and live discovery.
  return !target.section || new RegExp(`^\\s*(?:סעיף\\s+)?${target.section}\\s*\\.(?!\\d)`, "mu").test(text);
}

async function legacyProbe(
  admin: SupabaseClient, target: ExpectedAuthorityIdentity | undefined, eligible: boolean, lexical: LexicalSearch, signal: AbortSignal, indexed?: SearchResult,
): Promise<Probe> {
  if (target) {
    const select = admin.from("legal_documents").select("id,title,source_url,case_number,source_type,metadata,ingestion_status");
    const filtered = target.docket
      ? select.in("case_number", docketVariants(target.docket).variants)
      : select.ilike("title", `${target.statute}%`);
    // Look beyond the caller's display limit so limit=1 cannot hide a collision.
    const request = filtered.limit(5);
    const { data, error } = await (request.abortSignal ? request.abortSignal(signal) : request);
    if (signal.aborted || error || !Array.isArray(data)) return { local_check: "unavailable", results: [] };
    const results: SearchResult[] = [];
    for (const row of data as Row[]) {
      if (!isCorpusId(row.id) || typeof row.title !== "string" || !row.title.trim()) continue;
      if (target.docket
        ? !["caselaw", "supreme_court_il"].includes(String(row.source_type))
        : row.source_type !== "israeli_law" || statuteCoreName(row.title) !== statuteCoreName(target.statute!)) continue;
      const version = localVersion(row.metadata);
      results.push({
        result_id: "", origin: "corpus", title: row.title, url: publicCandidateUrl(row.source_url),
        local_document_id: row.id, local_body_sha256: version.sha,
        local_match_basis: target.docket ? "case_number_exact" : "title_ilike",
        candidate_kind: "local_document", possible_source_type: String(row.source_type),
        possible_docket: target.docket ? String(row.case_number) : undefined,
        authority_key: authorityKeyOf(target) ?? undefined, expected_identity: target,
        snippet: version.note,
      });
    }
    if (indexed) {
      // An indexed unique hit may coexist with a newer, unindexed revision.
      // Confirm the original complete-library freshness and identity gates.
      if (data.length > 1 || results.some(r => r.local_document_id !== indexed.local_document_id)) {
        return { local_check: "ambiguous", results: [indexed, ...results.filter(r => r.local_document_id !== indexed.local_document_id)] };
      }
      const exact = results.length === 1 && eligible && await canSkipLive(admin, data[0], target, indexed, signal);
      return { local_check: exact ? "exact" : "partial", results: [indexed] };
    }
    if (results.length) {
      const local_check = data.length !== 1 ? "ambiguous"
        : eligible && await canSkipLive(admin, data[0], target, results[0], signal) ? "exact" : "partial";
      return { local_check, results };
    }
  }
  // Keyword matches are useful alternatives, never a reason to suppress web.
  const { results, error } = await lexical(signal);
  return { local_check: error ? "unavailable" : results.length ? "partial" : "miss", results };
}

async function probe(
  admin: SupabaseClient, query: string, target: ExpectedAuthorityIdentity | undefined, eligible: boolean,
  lexical: LexicalSearch, signal: AbortSignal,
): Promise<Probe> {
  const { results, qualified, preflight, ...hints } = await indexedDiscovery(admin, query, signal);
  if (signal.aborted) return { local_check: "unavailable", results: [] };
  if (results.length) {
    if (eligible && target && preflight) {
      const checked = await legacyProbe(admin, target, true, lexical, signal, results[0]);
      if (checked.results.length) return { ...hints, ...checked };
    }
    return { ...hints, results, local_check: hints.index_status === "ambiguous" ? "ambiguous" : "partial" };
  }
  // Empty and unavailable are different. Never weaken a dated lookup to
  // title-only retrieval, even when an old deployment lacks the new RPC.
  if (qualified && !(eligible && hints.index_status === "missing")) {
    return { ...hints, results: [], local_check: hints.index_status === "unavailable" ? "unavailable" : "miss" };
  }
  const fallback = await legacyProbe(admin, target, eligible && hints.index_status === "missing", lexical, signal);
  return { ...hints, ...fallback };
}

export async function probeLocalDiscovery(
  admin: SupabaseClient, query: string, target: ExpectedAuthorityIdentity | undefined, eligible: boolean, lexical: LexicalSearch,
): Promise<Probe> {
  const controller = new AbortController();
  const fallback: Probe = { local_check: "unavailable", results: [] };
  // The existing SQL RPC can run for 25s. A failed preflight should cost a
  // fraction of that, and no late completion may mutate the result-ID ledger.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<Probe>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(fallback); }, 800);
    });
    return await Promise.race([probe(admin, query, target, eligible, lexical, controller.signal), timeout]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

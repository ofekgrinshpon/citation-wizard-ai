import { runtimeDiagnostic, runtimeDiagnosticsActive } from "../shared/runtimeDiagnostics.ts";
/**
 * legal-research-v2 — `fetch` tool.
 *
 * Retrieve actual readable legal text and append it to the evidence store.
 * Reuses the proven low-level HTTP/extraction primitives (official fetch
 * profiles + court egress relay, bounded PDF page extraction, DOCX, HTML) and
 * nothing above them: no acquisition stage, no fallback hierarchy, no rescue.
 * If a fetch fails, the research agent decides what to do next.
 *
 * Context discipline: the full body is stored server-side; the tool response
 * carries only a summary plus bounded excerpts. An already-read source is
 * answered from the store, and `fetch({source_id, query})` re-reads a specific
 * part of it without re-injecting the document.
 */

import type { EvidenceSource, PdfExtractionMeta, SearchResult } from "../types.ts";
import { readBoundedBody } from "../../_shared/pdfExtractionProtocol.ts";

async function pdfByteHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
import {
  type BibliographicMetadata,
  bibliographicFromSearch,
  isDiscoveryEndpointUrl,
  mergeBibliographic,
  parseHtmlBibliographic,
  parsePdfInfoMetadata,
  documentLinksFromHtml,
  pdfUrlFromHtmlMeta,
  sanitizeBibliographic,
} from "../shared/bibliographic.ts";
import { judgmentCitationMetadata } from "../shared/judgmentCitation.ts";
import {
  classifyFetchException,
  classifyHttpStatus,
  classifyUnusableBody,
  type FetchFailureClass,
  isRecoverableFailure,
} from "../shared/fetchDiagnostics.ts";
import { fetchWithBoundedRetry } from "../shared/boundedFetchRetry.ts";
import { normalizeMalformedUrl } from "../shared/urlNormalize.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { excerptWindows } from "../evidence/evidenceStore.ts";
import {
  extractDocumentText,
  extractPdfPagesBounded,
  htmlToText,
  sha256Hex,
  looksLikeBlockPage,
  officialFetch,
  type SupabaseClient,
} from "../shared/primitives.ts";
import { decodeResponseText, isUnreadableEncoding } from "../shared/textDecoding.ts";
import { checkUrlSafety } from "../shared/urlSafety.ts";
import { isCorpusRead, publicCandidateUrl } from "./corpusHandle.ts";
import { loadLocalDocument, localAttemptKey } from "./localCorpusBody.ts";
import { AcquisitionLedger, type AuthorityState, authorityKeyOf } from "./acquisitionLedger.ts";
import { corroborateAuthority } from "./authorityCorroboration.ts";
import { locateSection, normalizeSectionToken, sectionMissingInstruction } from "../evidence/sectionLocator.ts";
import { judgmentIndex, judgmentLocator, judgmentLocatorKey, looksLikeJudgment, type JudgmentRole } from "../evidence/judgmentPassages.ts";
import { normalizeUrlKey } from "../evidence/evidenceStore.ts";
import type { ServedQuote } from "../evidence/quotable.ts";
import { restrictedPublication } from "./designBPermissions.ts";
import { corroborateIndexedDocument, openIndexedDocument } from "./designBCorpusOpen.ts";
import { boundedBody, incompletePdf, type PassageRead, type PassageRequest, servePassages, validPassages } from "./designBRead.ts";

export const FETCH_LIMITS = {
  TIMEOUT_MS: 25_000,
  MAX_BYTES: 24 * 1024 * 1024,
  MAX_TEXT_CHARS: 200_000,
  PDF_MAX_PAGES: 24,
  PDF_DEADLINE_MS: 12_000,
  PDF_ENOUGH_CHARS: 80_000,
  MIN_DOCUMENT_CHARS: 400,
  /** Bounded later-page continuation of an already-acquired PDF. */
  PDF_CONTINUATION_PAGES: 20,
  PDF_CONTINUATION_CHARS: 90_000,
  /** Context ceilings — the agent never receives a whole body. */
  HEAD_CHARS: 1_400,
  WINDOW_CHARS: 1_200,
  MAX_WINDOWS: 3,
  MAX_RESPONSE_CHARS: 6_500,
};

/** Deterministic "this is not a document" signatures. One small set, no taxonomy. */
const LISTING_SIGNATURES = [
  "תוצאות חיפוש",
  "לא נמצאו תוצאות",
  "search results",
  "no results found",
  "מנוע חיפוש",
  "רשימת פסקי דין",
  "התחבר כדי לצפות",
  "נדרשת הרשמה",
  "subscribe to continue",
  "enable javascript",
  "דפדפן אינו נתמך",
];

export interface DocumentCheck {
  is_actual_document: boolean;
  reason?: string;
}

export function checkIsActualDocument(text: string): DocumentCheck {
  const t = (text ?? "").trim();
  if (t.length < FETCH_LIMITS.MIN_DOCUMENT_CHARS) {
    return { is_actual_document: false, reason: "too_short_for_a_document" };
  }
  // Decode corruption: a body dominated by U+FFFD is not readable, however
  // long it is and however many ASCII docket digits survived inside it.
  if (isUnreadableEncoding(t)) {
    return { is_actual_document: false, reason: "unreadable_encoding" };
  }
  if (looksLikeBlockPage(t)) {
    return { is_actual_document: false, reason: "block_page" };
  }
  const head = t.slice(0, 3_000).toLowerCase();
  const hit = LISTING_SIGNATURES.find((s) => head.includes(s.toLowerCase()));
  if (hit && t.length < 8_000) {
    return { is_actual_document: false, reason: `listing_or_portal_shell:${hit}` };
  }
  // A portal shell is mostly navigation: very little running prose.
  const sentences = (t.match(/[.!?׃:]\s/g) ?? []).length;
  if (t.length < 2_000 && sentences < 3) {
    return { is_actual_document: false, reason: "portal_shell_no_prose" };
  }
  return { is_actual_document: true };
}

export interface DecodeTelemetry {
  charset_declared: string | null;
  charset_used: string;
  replacement_ratio_utf8: number;
  replacement_ratio: number;
  fallback_applied: boolean;
}

export interface ExtractResult {
  text: string;
  error?: string;
  decode?: DecodeTelemetry;
  /** Raw markup, kept only so bibliographic meta tags can be parsed. */
  html?: string;
  pdf?: PdfExtractionMeta;
  /** Bibliographic metadata found in the document itself. */
  bibliographic?: BibliographicMetadata;
  /** Repository landing page → the article PDF it declares. */
  pdf_link?: string;
  /**
   * Bounded, ordered direct-document candidates (citation_pdf_url first).
   * Acquisition candidates only — never evidence until fetched.
   */
  pdf_links?: string[];
}

export async function extractByContentType(
  url: string,
  contentType: string,
  bytes: Uint8Array,
  execution?: { signal?: AbortSignal; deadlineAt?: number },
): Promise<ExtractResult> {
  if (!runtimeDiagnosticsActive()) return checkpointSafeExtraction(await extractByContentTypeInner(url, contentType, bytes, execution));
  const started = performance.now();
  runtimeDiagnostic("source_extract_begin", { input_bytes: bytes.length });
  let ok = false, outputChars = 0;
  try {
    const result = checkpointSafeExtraction(await extractByContentTypeInner(url, contentType, bytes, execution));
    ok = !result.error; outputChars = result.text.length;
    return result;
  } finally {
    runtimeDiagnostic("source_extract_end", { ok: Number(ok), output_chars: outputChars, elapsed_ms: performance.now() - started });
  }
}

// All extraction paths, including parsed PDF/DOCX text and generated HTML metadata,
// flow into a JSONB checkpoint. Never silently splice a corrupted body into evidence.
function containsNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\0");
  return !!value && typeof value === "object" && Object.values(value).some(containsNul);
}

function checkpointSafeExtraction(result: ExtractResult): ExtractResult {
  return containsNul(result) ? { text: "", error: "unsupported_binary_content" } : result;
}

const OLE_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

async function extractByContentTypeInner(
  url: string,
  contentType: string,
  bytes: Uint8Array,
  execution?: { signal?: AbortSignal; deadlineAt?: number },
): Promise<ExtractResult> {
  // Some official .doc links are in fact HTML or text. Detect the container by
  // bytes rather than rejecting their extension or trusting the server's MIME.
  if (OLE_HEADER.every((byte, i) => bytes[i] === byte)) {
    return { text: "", error: "unsupported_ole_document" };
  }
  const ct = contentType.toLowerCase();
  const isPdf = ct.includes("pdf") || /\.pdf(\?|$)/i.test(url) ||
    (bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50);
  if (isPdf) {
    try {
      const res = await extractPdfPagesBounded(bytes, {
        maxPages: FETCH_LIMITS.PDF_MAX_PAGES,
        maxChars: FETCH_LIMITS.MAX_TEXT_CHARS,
        deadlineMs: FETCH_LIMITS.PDF_DEADLINE_MS,
        enoughChars: FETCH_LIMITS.PDF_ENOUGH_CHARS,
        signal: execution?.signal,
        deadlineAt: execution?.deadlineAt,
      });
      return {
        text: res.text,
        pdf: {
          document_url: url,
          sha256: await pdfByteHash(bytes),
          pages: res.pages.map(({ page, status }) => ({ page, status })),
          total_pages: res.total_pages,
          pages_attempted: res.pages_attempted,
          pages_extracted: res.pages_extracted,
          first_page: res.first_page_extracted,
          last_page: res.last_page_extracted,
          chars_extracted: res.chars_extracted,
          stop_reason: res.stopped_reason,
          continued_through_page: res.last_page_extracted ?? undefined,
          last_page_complete: !res.pages.find((p) => p.page === res.last_page_extracted)?.truncated,
        },
        bibliographic: parsePdfInfoMetadata(res.info),
      };
    } catch (e) {
      return { text: "", error: `pdf_extract_failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (ct.includes("wordprocessingml") || /\.docx(\?|$)/i.test(url)) {
    try {
      return { text: await extractDocumentText(bytes, "docx") };
    } catch (e) {
      return { text: "", error: `docx_extract_failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  // Charset-aware decode BEFORE any HTML stripping, so a windows-1255 page is
  // never stripped as mojibake.
  const observed = runtimeDiagnosticsActive(), textStarted = observed ? performance.now() : 0;
  if (observed) runtimeDiagnostic("text_process_begin", { input_bytes: bytes.length });
  try {
  const decoded = decodeResponseText(bytes, contentType);
  const raw = decoded.text;
  // Reject binary fallthrough before HTML parsing, including mislabeled files.
  if (raw.includes("\0")) return { text: "", error: "unsupported_binary_content" };
  const decode = {
    charset_declared: decoded.charset_declared,
    charset_used: decoded.charset_used,
    replacement_ratio_utf8: decoded.replacement_ratio_utf8,
    replacement_ratio: decoded.replacement_ratio,
    fallback_applied: decoded.fallback_applied,
  };
  if (ct.includes("html") || /<html[\s>]/i.test(raw.slice(0, 2_000))) {
    return {
      text: htmlToText(raw),
      decode,
      html: raw.slice(0, 400_000),
      bibliographic: parseHtmlBibliographic(raw),
      pdf_link: pdfUrlFromHtmlMeta(raw, url),
      pdf_links: documentLinksFromHtml(raw, url),
    };
  }
  return { text: raw.trim(), decode };
  } finally {
    if (observed) runtimeDiagnostic("text_process_end", { sync_elapsed_ms: performance.now() - textStarted });
  }
}

/** Return reading windows around the agent's search terms (verbatim slices). */
export function readingWindows(text: string, find: string[]): string[] {
  const observed = runtimeDiagnosticsActive(), started = observed ? performance.now() : 0;
  if (observed) runtimeDiagnostic("source_read_begin", { source_body_chars: text.length, term_count: find.length });
  try {
  return excerptWindows(text, find, {
    window: FETCH_LIMITS.WINDOW_CHARS,
    max: FETCH_LIMITS.MAX_WINDOWS,
  });
  } finally {
    if (observed) runtimeDiagnostic("source_read_end", { sync_elapsed_ms: performance.now() - started });
  }
}

interface ExactSourceText {
  quote_id: string;
  text: string;
  role?: JudgmentRole;
  locator?: string;
  dissent?: boolean;
}

function exactSourceText(src: EvidenceSource | null, quotes: ServedQuote[]): ExactSourceText[] {
  const index = src?.is_actual_document && src.origin !== "user_document" ? judgmentIndex(src.extracted_text) : null;
  return quotes.map(({ quote_id, text }) => {
    const passage = index?.forSpan(text);
    if (!passage) return { quote_id, text };
    return { quote_id, text, role: passage.role, locator: passage.locator, dissent: passage.dissent };
  });
}

/** Register windows as literal quotable text and shape them for the response. */
export function serveExactText(
  store: EvidenceStore,
  source_id: string,
  windows: string[] | undefined,
  issue?: string,
): {
  windows?: string[];
  exact_source_text?: ExactSourceText[];
  /** How many of the served quotes were new to this run (0 = nothing new). */
  new_quote_count: number;
  served_quote_count: number;
} {
  if (!windows?.length) return { new_quote_count: 0, served_quote_count: 0 };
  const { quotes: served, new_count }: { quotes: ServedQuote[]; new_count: number } = store
    .serveQuotesWithNovelty(source_id, windows, issue);
  if (!served.length) return { windows, new_quote_count: 0, served_quote_count: 0 };
  return {
    windows: served.map((q) => q.text),
    exact_source_text: exactSourceText(store.get(source_id), served),
    new_quote_count: new_count,
    served_quote_count: served.length,
  };
}

const QUOTE_RULE =
  " צטט מילה במילה מתוך exact_source_text בלבד — כל quoted_span חייב להיות העתקה מדויקת של רצף תווים מתוך הקטעים שהוחזרו, ללא ניסוח מחדש, קיצור פנימי או תרגום.";

export interface FetchInput {
  passages?: PassageRequest[];
  result_id?: string;
  url?: string;
  /** Targeted re-read of a document already in the evidence store. */
  source_id?: string;
  query?: string;
  locator?: string;
  want?: string;
  expected_identity?: { docket?: string; statute?: string; section?: string };
  /** Optional in-document search terms; returns verbatim windows around them. */
  find?: string[];
  /** Explicit justification for re-fetching an already-read URL. */
  refetch_reason?: string;
}

export interface FetchOutput {
  passage_reads?: PassageRead[];
  body_sha256?: string;
  body_scope?: "stored_text" | "partial";
  temporal_validity?: "unverified";
  ok: boolean;
  /** Caller must not debit the HTTP budget again, including explicit zero-attempt outcomes. */
  fetch_budget_accounted?: boolean;
  /** Base acquisition plus its possible 504 retry; excludes existing landing follow-ups. */
  http_attempts?: number;
  /** Extra 504 attempts charged to the independent run retry allowance. */
  http_retry_attempts?: number;
  source_id?: string;
  title?: string;
  judgment_identity?: BibliographicMetadata["judgment"];
  summary?: string;
  text_length?: number;
  is_actual_document?: boolean;
  not_document_reason?: string;
  identity_found?: { dockets: string[]; statutes: string[]; sections: string[] };
  identity_hint?: string;
  text_head?: string;
  windows?: string[];
  /**
   * The literal, quotable form of the returned windows. `quoted_span` in the
   * research memo must be copied from here, character for character.
   */
  exact_source_text?: ExactSourceText[];
  /** Served from a cached body or cached failure without a new HTTP call. */
  deduped?: boolean;
  already_read?: boolean;
  instruction?: string;
  acquisition_note?: string;
  /** Compact per-authority acquisition state (attempted hosts, usable body). */
  authority_state?: AuthorityState;
  /** True when a usable body for this authority already exists elsewhere. */
  authority_reuse?: boolean;
  /** Internal telemetry: the body corroborated the requested authority. */
  authority_identity_corroborated?: boolean;
  /** Internal telemetry: a binding authority_key → source was created. */
  authority_binding_created?: boolean;
  /** Internal telemetry: readable body, but identity unconfirmed → no binding. */
  authority_binding_withheld?: boolean;
  /** Deterministic reason string for the binding decision. */
  authority_binding_basis?: string;
  /** Which authority this fetch was aimed at, and where that came from. */
  expected_authority_key?: string;
  expected_identity_source?: "candidate" | "model" | "merged" | "none";
  /** Set when model-supplied identity contradicted the candidate's own. */
  expected_identity_conflict?: string;
  /** What the candidate was, as classified at discovery time. */
  candidate_kind?: "document" | "local_document" | "discovery_entry";
  /** How the body was obtained: an HTTP fetch, or the stored local corpus. */
  acquisition_transport?: "http" | "local_corpus";
  /** For a local corpus acquisition: how the row was matched to the authority. */
  local_match_basis?: "case_number_exact" | "citation_docket" | "title_ilike";
  /** Charset decision and decode-quality signal for a text/HTML body. */
  decode?: DecodeTelemetry;
  /** True when this exact URL already failed for this authority. */
  dead_path?: boolean;
  /** Targeted section retrieval outcome. */
  section_requested?: string;
  section_found?: boolean;
  section_coverage?: { first: string | null; last: string | null; count: number };
  /**
   * Advisory only: equivalent queries on this source have not been yielding.
   * The agent keeps full discretion over what to do next.
   */
  search_path_exhausted?: boolean;
  same_issue_no_yield?: number;
  no_new_evidence?: boolean;
  /**
   * Span-hunting discipline (v2_span_hunting_efficiency_v1): repeated targeted
   * reads of this source stopped producing any new quotable text.
   */
  span_hunting_exhausted?: boolean;
  /** This read was answered from state; no in-document search was performed. */
  span_hunting_suppressed?: boolean;
  /** Internal telemetry for the read that just ran. */
  span_hunting_newly_exhausted?: boolean;
  new_quote_count?: number;
  /** A malformed URL was deterministically repaired before fetching. */
  url_repaired?: boolean;
  /** A repository landing page was resolved to its article PDF. */
  repository_pdf_followed?: boolean;
  /** Specific terminal cause of an acquisition failure (never "http_failed"). */
  failure_class?: FetchFailureClass;
  /** True when a bounded alternative-copy attempt could plausibly help. */
  alternative_copy_worth_trying?: boolean;
  /**
   * same_work_live_recovery_v1 — this body came from another PUBLIC copy of
   * the SAME work, accepted by the deterministic equivalence check. It carries
   * no extra trust: every ordinary gate still applied.
   */
  same_work_recovered?: boolean;
  same_work_recovery_basis?: string;
  same_work_recovered_host?: string;
  /** Precise reason a bounded same-work recovery round did not help. */
  same_work_recovery_failed_reason?: string;
  /** Provenance of the structured bibliographic metadata, if any. */
  bibliographic_basis?: string[];
  /** Landing page → direct-document candidates discovered / tried (telemetry). */
  landing_document_candidates?: number;
  landing_document_attempted?: number;
  /** Deterministic same-work recovery telemetry (diagnostic only). */
  same_work_candidate_fetch_attempts?: number;
  same_work_candidate_fetch_failures?: string[];
  /** Bounded later-page continuation of an already-acquired PDF. */
  pdf_continued?: boolean;
  pdf_pages_added?: string;
  pdf_chars_added?: number;
  served_quote_count?: number;
  error?: string;
}

// A failed URL is cached to prevent a duplicate request. It has no readable
// body, even if the next call addresses its source ID directly.
function cachedFetchFailure(src: EvidenceSource): FetchOutput {
  return {
    ok: false, error: src.fetch_error ?? src.not_document_reason ?? "fetch_failed",
    source_id: src.source_id, deduped: true, dead_path: true, no_new_evidence: true,
    http_attempts: 0, fetch_budget_accounted: true,
    instruction: "הקריאה במקור נכשלה ואין מסמך קריא. בחר מקור חלופי או ציין את הפער.",
  };
}

function alreadyReadPayload(
  store: EvidenceStore,
  cached: EvidenceSource,
  input: FetchInput,
): FetchOutput {
  if (cached.fetch_status === "error") return cachedFetchFailure(cached);
  const terms = [
    ...(input.find ?? []),
    ...(input.query ? [input.query] : []),
    ...(input.locator ? [input.locator] : []),
  ];
  const raw = input.passages ? undefined : isPublicJudgment(cached)
    ? store.excerpt(cached.source_id, input)?.windows
    : terms.length ? readingWindows(cached.extracted_text, terms) : undefined;
  const served = serveExactText(store, cached.source_id, raw, input.query ?? input.locator);
  const windows = served.windows;
  return {
    ok: true,
    already_read: true,
    deduped: true,
    source_id: cached.source_id,
    title: cached.title,
    judgment_identity: cached.bibliographic?.judgment,
    summary: cached.summary,
    text_length: cached.text_length,
    is_actual_document: cached.is_actual_document,
    not_document_reason: cached.not_document_reason,
    identity_found: cached.identity_fields,
    windows: windows?.length ? windows : undefined,
    exact_source_text: served.exact_source_text,
    text_head: windows?.length ? undefined : cached.extracted_text.slice(0, FETCH_LIMITS.HEAD_CHARS),
    instruction: cached.is_actual_document
      ? `מקור זה כבר נקרא בריצה זו. אל תביא אותו שוב אלא אם נדרשת הבאה שונה מהותית. לקריאה ממוקדת בתוכו: fetch({source_id, query}).${
        windows?.length ? QUOTE_RULE : ""
      }`
      : `נתיב זה כבר נוסה בריצה זו ולא הניב מסמך קריא (${cached.not_document_reason ?? cached.fetch_error ?? "unusable"}). אל תחזור עליו — פנה למקור רשמי אחר או לנוסח משולב אמין.`,
  };
}

/** Clamp every string field so a single tool response can never blow up context. */
export function clampFetchOutput(out: FetchOutput): FetchOutput {
  const clamped: FetchOutput = { ...out };
  if (clamped.text_head) clamped.text_head = clamped.text_head.slice(0, FETCH_LIMITS.HEAD_CHARS);
  if (clamped.summary) clamped.summary = clamped.summary.slice(0, 900);
  if (clamped.windows) {
    clamped.windows = clamped.windows
      .slice(0, FETCH_LIMITS.MAX_WINDOWS)
      .map((w) => w.slice(0, FETCH_LIMITS.WINDOW_CHARS));
  }
  if (clamped.exact_source_text) {
    clamped.exact_source_text = clamped.exact_source_text
      .slice(0, FETCH_LIMITS.MAX_WINDOWS)
      .map((q) => ({ ...q, text: q.text.slice(0, FETCH_LIMITS.WINDOW_CHARS) }));
  }
  // Last-resort ceiling on the serialized payload.
  let json = JSON.stringify(clamped);
  // A long judgment can otherwise lose the last paragraph after it has
  // already been counted as served. First drop only a proven duplicate
  // copy, preserving all three citable texts and their paragraph labels.
  const rows = clamped.exact_source_text;
  if (json.length > FETCH_LIMITS.MAX_RESPONSE_CHARS && rows?.some(q => q.role) &&
      clamped.windows?.length === rows.length && clamped.windows.every((w, i) => w === rows[i].text)) {
    const compact = { ...clamped, windows: undefined };
    if (JSON.stringify(compact).length <= FETCH_LIMITS.MAX_RESPONSE_CHARS) return compact;
  }
  while (json.length > FETCH_LIMITS.MAX_RESPONSE_CHARS && clamped.windows?.length) {
    clamped.windows = clamped.windows.slice(0, clamped.windows.length - 1);
    if (clamped.exact_source_text?.length) {
      clamped.exact_source_text = clamped.exact_source_text.slice(0, clamped.windows.length);
    }
    json = JSON.stringify(clamped);
  }
  if (json.length > FETCH_LIMITS.MAX_RESPONSE_CHARS && clamped.text_head) {
    clamped.text_head = clamped.text_head.slice(0, 800);
  }
  return clamped;
}

/**
 * Merge the identity the candidate was discovered FOR with any identity the
 * model restated. Deterministic candidate metadata wins on conflict: the model
 * may add detail (a section), never silently retarget a known candidate.
 */
export function resolveExpectedIdentity(
  candidate: Pick<SearchResult, "expected_identity" | "authority_key"> | null | undefined,
  fromModel: FetchInput["expected_identity"],
): {
  identity?: { docket?: string; statute?: string; section?: string };
  source: "candidate" | "model" | "merged" | "none";
  conflict?: string;
} {
  const c = candidate?.expected_identity;
  const m = fromModel;
  const clean = (v?: string) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const cd = clean(c?.docket), md = clean(m?.docket);
  const cs = clean(c?.statute), ms = clean(m?.statute);
  if (!cd && !cs) {
    return m && (md || ms || clean(m.section))
      ? { identity: { docket: md, statute: ms, section: clean(m.section) }, source: "model" }
      : { source: "none" };
  }
  const num = (v?: string) => v?.match(/\d{1,6}\s*\/\s*\d{2,4}/)?.[0]?.replace(/\s+/g, "") ?? v;
  const conflict = (cd && md && num(cd) !== num(md))
    ? `model_expected_identity_ignored: candidate=${cd} model=${md}`
    : (cs && ms && !cs.includes(ms) && !ms.includes(cs))
    ? `model_expected_identity_ignored: candidate=${cs} model=${ms}`
    : undefined;
  return {
    identity: {
      docket: cd,
      statute: cs,
      // A section is extra precision, accepted only when it does not contradict.
      section: clean(c?.section) ?? (conflict ? undefined : clean(m?.section)),
    },
    source: m && (md || ms) ? "merged" : "candidate",
    conflict,
  };
}

export interface FetchOptions {
  /** Server-selected internal arm only. Never read these flags from a tool call. */
  designB?: boolean;
  onPublicRead?: (source: EvidenceSource, result: FetchOutput, html?: string) => void;
  corpusOnly?: boolean;
  admin?: SupabaseClient | null;
  /** Only for a real public read, after local/cached paths and URL policy. */
  beforePublicFetch?: () => Promise<"start" | "pause" | "skip">;
  /** Caller owns the unchanged base acquisition budget. */
  reserveHttpAttempt?: () => boolean;
  /** Caller owns a separate bounded retry allowance; no callback means no retry. */
  reserveHttpRetry?: () => boolean;
  deadlineAt?: number;
  signal?: AbortSignal;
}

/** Stop a repeatedly interrupted read without treating it as a successful source. */
async function checkPublicFetch(opts?: FetchOptions): Promise<FetchOutput | null> {
  const decision = await opts?.beforePublicFetch?.();
  if (decision === "pause") {
    return { ok: false, error: "fetch_checkpoint_failed", http_attempts: 0, fetch_budget_accounted: true };
  }
  if (decision !== "skip") return null;
  return {
    ok: false, error: "fetch_interrupted_twice", dead_path: true, http_attempts: 0,
    fetch_budget_accounted: true,
    instruction: "הקריאה במקור נקטעה פעמיים. בחר מקור חלופי או ציין את הפער. אל תסתמך על תוצאת החיפוש לבדה.",
  };
}

export async function runFetch(
  store: EvidenceStore,
  discovered: Map<string, SearchResult>,
  input: FetchInput,
  ledger?: AcquisitionLedger,
  opts?: FetchOptions,
): Promise<FetchOutput> {
  if (opts?.corpusOnly && !isCorpusRead(input, discovered, store)) {
    return { ok: false, error: "corpus_handle_required", http_attempts: 0 };
  }
  if (input.passages !== undefined && (!opts?.designB || !validPassages(input.passages) ||
      input.want === "later_pages" || input.want === "pdf_page_range" ||
      (input.source_id && (input.url || input.result_id)))) {
    return { ok: false, error: "invalid_passages", fetch_budget_accounted: true, http_attempts: 0 };
  }
  let checked = false;
  let attempts = 0;
  let retries = 0;
  const guardedOpts = opts?.reserveHttpAttempt ? {
    ...opts,
    reserveHttpAttempt: () => {
      checked = true;
      if (!opts.reserveHttpAttempt!()) return false;
      attempts += 1;
      return true;
    },
    reserveHttpRetry: opts.reserveHttpRetry ? () => {
      if (!opts.reserveHttpRetry!()) return false;
      attempts += 1;
      retries += 1;
      return true;
    } : undefined,
  } : opts;
  const priorRevision = opts?.designB ? store.quoteRevision : 0;
  let out = await runFetchBody(store, discovered, input, ledger, guardedOpts);
  const src = opts?.designB && out.source_id && out.ok ? store.get(out.source_id) : undefined;
  if (src?.is_actual_document && src.fetch_status === "ok" && !src.user_document && src.origin !== "user_document") {
    const partial = !!store.revision(src.source_id)?.clipped || incompletePdf(src.pdf_extraction);
    out.body_scope = partial ? "partial" : "stored_text";
    out.body_sha256 = src.sha256;
    if (src.origin === "local_corpus") out.temporal_validity = "unverified";
    if (partial) delete out.instruction;
    if (input.passages) {
      // Identity diagnostics stay visible even when some requested locations
      // do not exist. No incidental head, duplicate windows or quote handles.
      delete out.instruction;
      delete out.summary;
      delete out.text_head;
      delete out.windows;
      delete out.identity_found;
      delete out.authority_state;
      delete out.acquisition_note;
      delete out.bibliographic_basis;
      if (out.title) out.title = out.title.slice(0, 180);
      if (out.identity_hint) out.identity_hint = out.identity_hint.slice(0, 180);
      if (JSON.stringify(out).length > 1700) {
        delete out.title;
        delete out.judgment_identity;
        delete out.identity_hint;
        delete out.expected_authority_key;
        if (out.expected_identity_conflict) out.expected_identity_conflict = "identity_conflict";
      }
      const read = servePassages(store, src, input.passages, partial);
      if (out.already_read) {
        ledger?.noteRead(src.source_id, { yielded: !!read.served_quote_count, locator: null });
        ledger?.noteQuoteYield(src.source_id, read.new_quote_count ?? 0);
      }
      out = { ...out, ...read };
    }
    // Legacy single reads may drop a complete row when clamping the payload.
    // A handle for an unseen row must not survive in the checkpoint or memo.
    if (store.quoteRevision > priorRevision) {
      const delivered = out.exact_source_text ?? [];
      const removed = store.discardUndelivered(src.source_id, priorRevision, delivered);
      if (removed) {
        out.new_quote_count = Math.max(0, (out.new_quote_count ?? (store.quoteRevision - priorRevision)) - removed);
        out.served_quote_count = delivered.length;
      }
    }
  }
  return checked
    ? { ...out, fetch_budget_accounted: true, http_attempts: attempts, http_retry_attempts: retries }
    : out;
}

function isPublicJudgment(src: EvidenceSource) {
  return src.origin !== "user_document" && src.is_actual_document && looksLikeJudgment(src.extracted_text);
}

async function runFetchBody(
  store: EvidenceStore,
  discovered: Map<string, SearchResult>,
  input: FetchInput,
  ledger?: AcquisitionLedger,
  opts?: FetchOptions,
): Promise<FetchOutput> {
  // ── Targeted re-read of an already-stored body (no HTTP, no budget) ──────
  if (input.source_id && !input.url && !input.result_id) {
    const src = store.get(input.source_id);
    if (!src) return { ok: false, error: `unknown_source_id:${input.source_id}` };
    if (src.fetch_status === "error") return cachedFetchFailure(src);
    if (input.passages) {
      if (!src.is_actual_document || src.user_document || src.origin === "user_document") {
        return { ok: false, error: "public_body_required", http_attempts: 0, fetch_budget_accounted: true };
      }
      return alreadyReadPayload(store, src, input);
    }

    // ── Targeted section retrieval ────────────────────────────────────────
    // A long consolidated statute is not limited to its first text window:
    // the requested provision is located inside the stored body, and if the
    // body cannot serve it that is said plainly so the agent pivots.
    const judgment = isPublicJudgment(src);
    const paragraphKey = judgment ? judgmentLocatorKey(judgmentLocator(input)) : undefined;
    const sectionRequest = input.expected_identity?.section ?? (judgment ? undefined :
      input.locator ?? (input.want === "relevant_section" ? input.query : undefined));
    const sectionToken = sectionRequest ? normalizeSectionToken(sectionRequest) : null;

    // ── Bounded later-page continuation (academic_evidence_yield_v1) ──────
    // A long law-review article often spends its first pages on title, table
    // of contents and introduction, so the argument the agent needs sits past
    // the initial page bound. This reads a BOUNDED further page range of a
    // PDF already acquired in this run — append-only, hard ceilings intact,
    // never the whole journal issue.
    if (input.want === "pdf_page_range" || input.want === "later_pages") {
      const cont = await continuePdfRead(store, src, input, opts);
      if (cont) return clampFetchOutput(cont);
    }

    // ── Span-hunting suppression (v2_span_hunting_efficiency_v1) ──────────
    // Repeated paraphrased reads of a body that keep returning text already
    // served cost a whole agent turn each and add nothing. Once this source
    // is span-hunting exhausted, such a read is answered from state without
    // running another in-document search. Structurally different reads — a
    // section/locator never attempted here, or an explicit refetch_reason —
    // still execute normally, so no source is ever permanently locked.
    const structurallyNew = (!!paragraphKey && ledger?.isNewLocator(src.source_id, paragraphKey) === true) ||
      (!!sectionToken && ledger?.isNewLocator(src.source_id, sectionToken) === true &&
      !ledger?.knownMissingLocator(src.source_id, sectionToken)) ||
      !!input.refetch_reason?.trim();
    if (ledger?.spanHuntingExhausted(src.source_id) && !structurallyNew) {
      const prior = store.servedQuotes(src.source_id).slice(-FETCH_LIMITS.MAX_WINDOWS);
      const state = ledger.readState(src.source_id);
      return clampFetchOutput({
        ok: false,
        already_read: true,
        no_new_evidence: true,
        span_hunting_exhausted: true,
        span_hunting_suppressed: true,
        source_id: src.source_id,
        same_issue_no_yield: state?.no_yield,
        exact_source_text: prior.length
          ? exactSourceText(src, prior)
          : undefined,
        instruction:
          `מספר קריאות ממוקדות ב-${src.source_id} לא הפיקו טקסט ציטוט חדש. אל תמשיך לחפש במקור זה בניסוחים שונים. עשה אחת מאלה: (1) השתמש בקטעים המדויקים שכבר הוגשו לך; (2) פנה למקור או לנתיב השגה קונקרטי אחר; (3) הגש את תזכיר המחקר. קריאה בעלת מטרה שונה מהותית (סעיף מסוים שטרם התבקש כאן) עדיין אפשרית.`,
      });
    }
    if (sectionToken) {
      ledger?.noteLocatorAttempt(src.source_id, sectionToken);
      if (ledger?.knownMissingLocator(src.source_id, sectionToken)) {
        const known = locateSection(src.extracted_text, sectionToken, {
          truncated: src.text_length >= FETCH_LIMITS.MAX_TEXT_CHARS,
        });
        const prior = store.servedQuotes(src.source_id).slice(-2);
        return clampFetchOutput({
          ok: false,
          already_read: true,
          no_new_evidence: true,
          search_path_exhausted: true,
          same_issue_no_yield: ledger?.readState(src.source_id)?.no_yield,
          source_id: src.source_id,
          section_requested: sectionToken,
          section_found: false,
          section_coverage: known.coverage,
          exact_source_text: prior.length
            ? exactSourceText(src, prior)
            : undefined,
          instruction: sectionMissingInstruction(known, src.source_id),
        });
      }
      const found = locateSection(src.extracted_text, sectionToken, {
        window: FETCH_LIMITS.WINDOW_CHARS + 600,
        truncated: src.text_length >= FETCH_LIMITS.MAX_TEXT_CHARS,
      });
      const read = ledger?.noteRead(src.source_id, {
        yielded: found.found,
        locator: found.found ? null : sectionToken,
      });
      // Not the requested section, but do not withhold what the body does say:
      // return bounded term windows as clearly-labelled context.
      const fallback = found.found ? null : store.excerpt(src.source_id, {
        query: input.query,
        find: input.find,
        maxChars: FETCH_LIMITS.WINDOW_CHARS,
      });
      const fallbackWindows = fallback && fallback.from !== "head" ? fallback.windows : undefined;
      const servedSection = serveExactText(
        store,
        src.source_id,
        found.found ? found.windows : fallbackWindows,
        found.found ? `סעיף ${sectionToken}` : input.query,
      );
      const sectionYield = ledger?.noteQuoteYield(src.source_id, servedSection.new_quote_count);
      return clampFetchOutput({
        ok: found.found && src.fetch_status === "ok",
        already_read: true,
        new_quote_count: servedSection.new_quote_count,
        served_quote_count: servedSection.served_quote_count,
        span_hunting_exhausted: sectionYield?.span_hunting_exhausted || undefined,
        span_hunting_newly_exhausted: sectionYield?.newly_exhausted || undefined,
        source_id: src.source_id,
        title: src.title,
        judgment_identity: src.bibliographic?.judgment,
        text_length: src.text_length,
        is_actual_document: src.is_actual_document,
        identity_found: src.identity_fields,
        section_requested: sectionToken,
        section_found: found.found,
        section_coverage: found.coverage,
        windows: servedSection.windows,
        exact_source_text: servedSection.exact_source_text,
        no_new_evidence: found.found || fallbackWindows ? undefined : true,
        search_path_exhausted: found.found ? undefined : read?.exhausted || undefined,
        same_issue_no_yield: found.found ? undefined : read?.no_yield,
        instruction: found.found
          ? `סעיף ${sectionToken} אותר בתוך ${src.source_id}.${QUOTE_RULE}`
          : `${sectionMissingInstruction(found, src.source_id)}${
            fallbackWindows ? " (הוחזרו חלונות טקסט לפי מונחי החיפוש בלבד — אינם הסעיף המבוקש.)" : ""
          }`,
      });
    }

    const ex = store.excerpt(input.source_id, {
      query: input.query,
      locator: input.locator,
      find: input.find,
      maxChars: FETCH_LIMITS.WINDOW_CHARS,
    })!;
    // "head" means no query term matched: this read produced no new evidence.
    const yielded = ex.from !== "head" && ex.windows.length > 0;
    const read = ledger?.noteRead(src.source_id, {
      yielded,
      locator: yielded ? null : (paragraphKey ?? input.query ?? input.locator ?? null),
    });
    const servedRead = serveExactText(store, src.source_id, ex.windows, input.query ?? input.locator);
    if (paragraphKey || input.locator) ledger?.noteLocatorAttempt(src.source_id, paragraphKey ?? input.locator);
    const quoteYield = ledger?.noteQuoteYield(src.source_id, servedRead.new_quote_count);
    const spanAdvisory = quoteYield?.span_hunting_exhausted
      ? ` מספר קריאות ממוקדות במקור זה לא הפיקו טקסט ציטוט חדש; קריאות נוספות בניסוח אחר יוחזרו ללא חיפוש נוסף. השתמש בקטעים שכבר הוגשו, פנה למקור אחר, או הגש את התזכיר.`
      : "";
    const advisory = !yielded && read?.exhausted
      ? ` שים לב: ${read.no_yield} קריאות ממוקדות רצופות על מקור זה לא הניבו ראיה חדשה. ההמלצה היא לפנות למקור אחר או לנתיב השגה אחר, אך ההחלטה שלך.`
      : "";
    return clampFetchOutput({
      ok: src.fetch_status === "ok",
      already_read: true,
      source_id: src.source_id,
      title: src.title,
      judgment_identity: src.bibliographic?.judgment,
      summary: src.summary,
      text_length: src.text_length,
      is_actual_document: src.is_actual_document,
      identity_found: src.identity_fields,
      windows: servedRead.windows,
      exact_source_text: servedRead.exact_source_text,
      new_quote_count: servedRead.new_quote_count,
      served_quote_count: servedRead.served_quote_count,
      span_hunting_exhausted: quoteYield?.span_hunting_exhausted || undefined,
      span_hunting_newly_exhausted: quoteYield?.newly_exhausted || undefined,
      no_new_evidence: yielded && servedRead.new_quote_count > 0 ? undefined : true,
      search_path_exhausted: !yielded && read?.exhausted ? true : undefined,
      same_issue_no_yield: yielded ? undefined : read?.no_yield,
      instruction: yielded
        ? `קריאה ממוקדת בתוך ${src.source_id} (${ex.from}).${
          servedRead.new_quote_count > 0 ? "" : " הטקסט שהוחזר כבר הוגש לך קודם — אין כאן ראיה חדשה."
        }${spanAdvisory}${QUOTE_RULE}`
        : ex.from === "judgment"
        ? `לא אותר קטע מתאים בגוף פסק הדין ${src.source_id}. נסה מונח אחר או ציין פסקה ושופט.${advisory}${spanAdvisory}`
        : `לא נמצאה התאמה לשאילתה בתוך ${src.source_id}; הוחזרה פתיחת המסמך בלבד (טקסט מילולי).${advisory}${spanAdvisory}${QUOTE_RULE}`,
    });
  }

  const discovery = input.result_id ? discovered.get(input.result_id) ?? null : null;
  // A pinned handle never degrades to an unversioned read or a URL.
  if (discovery?.corpus_stamp !== undefined && (!opts?.designB || !discovery.local_document_id ||
      discovery.result_id !== input.result_id)) {
    return { ok: false, error: "corpus_handle_required", fetch_budget_accounted: true, http_attempts: 0 };
  }

  // ── Local corpus body (no HTTP) ──────────────────────────────────────────
  // Only reachable through a durable lookup candidate: the model cannot name
  // a local_document_id, and identity comes from the candidate, not the call.
  if (discovery?.local_document_id) {
    // Never let a caller change the network destination of a local handle.
    if (input.url && input.url !== discovery.url) {
      return { ok: false, error: discovery.url ? "conflicting_result_url" : "no_usable_url", http_attempts: 0 };
    }
    const local = await acquireLocalBody(store, discovery, input, ledger, opts?.admin, opts?.corpusOnly, opts?.designB);
    // A B local handle is a local-only request even in mixed mode. An agent
    // can still issue a web search or a new direct URL read explicitly.
    if (opts?.designB) return local;
    // An absent/empty local body may still be available at its own public
    // URL. No fallback for a closed plan, conflicting identity or stale path.
    if (opts?.corpusOnly || !discovery.url || discovery.origin !== "corpus" ||
        !/^local_(?:document_unavailable|body_)/.test(local.error ?? "")) return local;
    // Fall through to ordinary URL safety, checkpoint and request budgets.
  }

  if (opts?.corpusOnly) return { ok: false, error: "corpus_handle_required", http_attempts: 0 };

  // Deterministic URL hygiene before anything else: backslash path separators
  // and duplicated slashes leak in from PDFs and document text (observed on
  // `https://fs.knesset.gov.il/\7\law\…`) and kill the fetch before it starts.
  const rawUrl = input.url || discovery?.url;
  const url = normalizeMalformedUrl(rawUrl);
  const url_repaired = !!rawUrl && url !== String(rawUrl).trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: "no_usable_url" };
  }

  // Outbound safety gate — applies to every URL, whoever supplied it
  // (model, lookup candidate, broad web search). Nothing downstream is
  // relaxed by it: relay allowlists and official profiles still run.
  const safety = checkUrlSafety(url);
  if (!safety.safe) {
    return {
      ok: false,
      error: "unsafe_url_blocked",
      instruction: `כתובת זו נחסמה מטעמי אבטחה (${safety.reason}). בחר מקור ציבורי אחר.`,
    };
  }

  // A discovery / metadata API endpoint is not a document. Crossref, OpenAlex
  // and similar services may point at scholarship; their query responses are
  // never scholarship themselves and must never become an evidence citation.
  if (isDiscoveryEndpointUrl(url)) {
    return {
      ok: false,
      failure_class: "discovery_endpoint_not_a_document",
      error: "discovery_endpoint_not_a_document",
      instruction:
        "כתובת זו היא ממשק חיפוש/מטא-דאטה ואינה גוף מסמך. השתמש בה לאיתור בלבד, והבא את המאמר או המסמך עצמו.",
    };
  }

  // Identity the deterministic layer already knows for this candidate travels
  // with it; the model does not have to restate it. It remains an acquisition
  // TARGET only — the body still has to corroborate it below.
  const resolvedIdentity = resolveExpectedIdentity(discovery, input.expected_identity);
  const expectedIdentity = resolvedIdentity.identity;
  const authorityKey = authorityKeyOf(expectedIdentity ?? {});

  // Per-run fetch dedupe: an already-read URL is served from the evidence
  // store and does not consume fetch budget, unless a refetch reason is given.
  const priorUrl = store.findByUrl(url);
  const cached = opts?.designB && priorUrl?.origin === "local_corpus" ? null : priorUrl;
  if (cached && (!input.refetch_reason?.trim() || cached.fetch_error === "fetch_interrupted_twice")) {
    return clampFetchOutput(alreadyReadPayload(store, cached, input));
  }

  // ── Same-authority acquisition efficiency ────────────────────────────────
  // Identity verification is unchanged: this only avoids repeating network
  // work for an authority whose body was ALREADY acquired with a matching
  // identity, and avoids re-walking a path that already failed.
  if (ledger && authorityKey && !input.refetch_reason?.trim()) {
    const acquiredId = ledger.get(authorityKey)?.acquired_source_id;
    const acquired = acquiredId ? store.get(acquiredId) : null;
    if (!opts?.designB && acquired && normalizeUrlKey(acquired.url ?? "") !== normalizeUrlKey(url)) {
      return clampFetchOutput({
        ...alreadyReadPayload(store, acquired, input),
        authority_reuse: true,
        authority_state: ledger.state(authorityKey) ?? undefined,
        instruction:
          `גוף האסמכתה ${authorityKey} כבר הובא ואומת זהותית (${acquired.source_id}). עבוד מתוכו: fetch({source_id:"${acquired.source_id}", query}). אל תחפש עותקים נוספים אלא אם חסר בו רכיב ספציפי — ואז ציין refetch_reason.`,
      });
    }
    // ── Parent-statute reuse (exact_authority_resilience_v1) ───────────────
    // `statute:X#12` and `statute:X` are the same body. When the consolidated
    // statute was already acquired and identity-corroborated in this run, the
    // requested section is located INSIDE it instead of spending another
    // network attempt on a section-specific URL. Verification is unchanged:
    // the parent body already passed corroboration, and a section that is not
    // in the body is reported as missing, never assumed.
    const hashAt = authorityKey.indexOf("#");
    const parentKey = hashAt > 0 ? authorityKey.slice(0, hashAt) : null;
    const parentId = parentKey ? ledger.get(parentKey)?.acquired_source_id : undefined;
    const parentBody = parentId ? store.get(parentId) : null;
    if (!opts?.designB && parentBody && parentBody.is_actual_document) {
      const token = normalizeSectionToken(
        expectedIdentity?.section ?? authorityKey.slice(hashAt + 1),
      );
      const located = token
        ? locateSection(parentBody.extracted_text, token, {
          window: FETCH_LIMITS.WINDOW_CHARS + 600,
          truncated: parentBody.text_length >= FETCH_LIMITS.MAX_TEXT_CHARS,
        })
        : null;
      if (located?.found) {
        const servedParent = serveExactText(
          store,
          parentBody.source_id,
          located.windows,
          `סעיף ${token}`,
        );
        return clampFetchOutput({
          ok: true,
          authority_reuse: true,
          already_read: true,
          source_id: parentBody.source_id,
          title: parentBody.title,
          text_length: parentBody.text_length,
          is_actual_document: true,
          identity_found: parentBody.identity_fields,
          section_requested: token ?? undefined,
          section_found: true,
          section_coverage: located.coverage,
          windows: servedParent.windows,
          exact_source_text: servedParent.exact_source_text,
          new_quote_count: servedParent.new_quote_count,
          served_quote_count: servedParent.served_quote_count,
          authority_state: ledger.state(authorityKey) ?? undefined,
          instruction:
            `נוסח החוק המלא (${parentBody.source_id}) כבר הובא ואומת בריצה זו, וסעיף ${token} אותר בתוכו. אין צורך בהבאה נוספת.${QUOTE_RULE}`,
        });
      }
    }

    const prior = ledger.attemptOn(authorityKey, url);
    if (prior && prior.outcome !== "acquired" && prior.outcome !== "readable_unconfirmed_identity") {
      return clampFetchOutput({
        ok: false,
        dead_path: true,
        error: `dead_acquisition_path:${prior.reason}`.slice(0, 160),
        authority_state: ledger.state(authorityKey) ?? undefined,
        instruction:
          "כתובת זו כבר נוסתה בריצה זו ונכשלה. אל תחזור עליה. נסה מקור שונה מהותית או המשך עם מה שכבר נקרא.",
      });
    }
  }

  const title = discovery?.title || url;
  const origin = discovery?.origin ?? "direct_url";

  const controller = new AbortController();
  const deadlineAt = Math.min(Date.now() + FETCH_LIMITS.TIMEOUT_MS, opts?.deadlineAt ?? Infinity);
  // An exhausted deadline/cancellation starts no HTTP work and consumes no slot.
  if (opts?.signal?.aborted || Date.now() >= deadlineAt) {
    return { ok: false, error: "fetch_deadline_exhausted", fetch_budget_accounted: true, http_attempts: 0 };
  }
  const stopped = await checkPublicFetch(opts);
  if (stopped) {
    if (stopped.dead_path && !cached) {
      const reason = "fetch_interrupted_twice";
      const failed = await store.append({
        url, title, origin, fetch_status: "error", fetch_error: reason, extracted_text: "",
        is_actual_document: false, not_document_reason: reason,
      });
      if (ledger && authorityKey) {
        ledger.note(authorityKey, { url, outcome: "failed", reason, at: new Date().toISOString() });
      }
      stopped.source_id = failed.source_id;
    }
    return stopped;
  }
  if (opts?.signal?.aborted || Date.now() >= deadlineAt) {
    return { ok: false, error: "fetch_deadline_exhausted", fetch_budget_accounted: true, http_attempts: 0 };
  }
  const abort = () => controller.abort();
  opts?.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, Math.max(0, deadlineAt - Date.now()));
  let entry: EvidenceSource;
  let decodeMeta: DecodeTelemetry | undefined;
  let shareableRead = false;
  let publicMarkup: string | undefined;
  let repositoryPdfFollowed = false;
  let landingDocumentCandidates = 0;
  let landingDocumentAttempted = 0;
  let failureClass: FetchFailureClass | undefined;
  const noteFailure = (reason: string) => {
    if (ledger && authorityKey) {
      ledger.note(authorityKey, { url, outcome: "failed", reason, at: new Date().toISOString() });
    }
  };
  try {
    const res = await fetchWithBoundedRetry(url, {
      signal: controller.signal,
      deadlineAt,
      fetchOnce: officialFetch,
      isSafeUrl: (target) => checkUrlSafety(target).safe,
      reserveAttempt: opts?.reserveHttpAttempt,
      reserveRetry: opts?.reserveHttpRetry,
      // Do not stack a new retry on the court transport's own retry/relay
      // policy, or grant another automatic retry to an explicit cached refetch.
      allowRetry: !/(^|\.)court\.gov\.il$/i.test(new URL(url).hostname) && !store.findByUrl(url),
    });
    // A redirect must not land anywhere the original URL could not go.
    const finalUrl = typeof res.url === "string" && res.url ? res.url : url;
    if (finalUrl !== url && !checkUrlSafety(finalUrl).safe) {
      noteFailure("unsafe_redirect_blocked");
      return clampFetchOutput({ ok: false, error: "unsafe_url_blocked" });
    }
    if (!res.ok) {
      const cls = classifyHttpStatus(res.status);
      entry = await store.append({
        url,
        title,
        origin,
        fetch_status: "error",
        fetch_error: `${cls}:http_${res.status}`,
        extracted_text: "",
        is_actual_document: false,
        not_document_reason: `${cls}:http_${res.status}`,
      });
      noteFailure(`${cls}:http_${res.status}`);
      return clampFetchOutput({
        ok: false,
        source_id: entry.source_id,
        failure_class: cls,
        alternative_copy_worth_trying: isRecoverableFailure(cls),
        error: `http_${res.status}`,
        instruction: isRecoverableFailure(cls)
          ? "השרת סירב לבקשה או שהמסמך אינו זמין בכתובת זו. חפש עותק ציבורי אחר של אותו מקור (מאגר מוסדי, אתר כתב העת, דף הסגל של המחבר, DOI) — לא מקור אחר."
          : undefined,
        acquisition_note: authorityKey ? ledger?.advice(authorityKey) : undefined,
      });
    }
    const buf = await readBoundedBody(res.body, FETCH_LIMITS.MAX_BYTES, controller.signal);
    if (buf.length > FETCH_LIMITS.MAX_BYTES) {
      entry = await store.append({
        url,
        title,
        origin,
        fetch_status: "error",
        fetch_error: "document_too_large",
        extracted_text: "",
        is_actual_document: false,
        not_document_reason: "document_too_large",
      });
      noteFailure("document_too_large");
      return clampFetchOutput({ ok: false, source_id: entry.source_id, error: "document_too_large" });
    }
    const contentType = res.headers.get("content-type") ?? "";
    let extracted = await extractByContentType(finalUrl, contentType, buf, { signal: controller.signal, deadlineAt });
    let bodyContentType = contentType;

    // ── Repository landing page → the article itself ────────────────────
    // Digital Commons / bepress / university repositories publish the article
    // PDF in `citation_pdf_url` alongside full citation metadata. Following it
    // once turns an abstract page into a readable body, and merges landing
    // metadata with PDF body under ONE evidence identity.
    //
    // Generalised (landing_document_discovery_v1): citation_pdf_url stays the
    // first candidate; other generic direct-document links follow. At most
    // MAX_LANDING_DOCUMENT_CANDIDATES are tried, first success wins, no
    // recursion (a followed PDF's own links are never followed).
    let repository_pdf_followed = false;
    const landingCandidates = (extracted.pdf_links ?? (extracted.pdf_link ? [extracted.pdf_link] : []))
      .filter((l) => l !== url);
    landingDocumentCandidates = landingCandidates.length;
    const landingText = extracted.text.trim().length;
    for (const link of landingCandidates) {
      if (repository_pdf_followed) break;
      const pdfUrl = normalizeMalformedUrl(link);
      if (!checkUrlSafety(pdfUrl).safe) continue;
      if (controller.signal.aborted || Date.now() >= deadlineAt) break;
      if (opts?.reserveHttpAttempt && !opts.reserveHttpAttempt()) break;
      landingDocumentAttempted += 1;
      try {
        const pdfRes = await officialFetch(pdfUrl, { signal: controller.signal });
        const finalPdfUrl = typeof pdfRes.url === "string" && pdfRes.url ? pdfRes.url : pdfUrl;
        if (!pdfRes.ok || !checkUrlSafety(finalPdfUrl).safe) continue;
        const pdfBuf = await readBoundedBody(pdfRes.body, FETCH_LIMITS.MAX_BYTES, controller.signal);
        if (pdfBuf.length > FETCH_LIMITS.MAX_BYTES) continue;
        const pdfCt = pdfRes.headers.get("content-type") ?? "application/pdf";
        const body = await extractByContentType(finalPdfUrl, pdfCt, pdfBuf, { signal: controller.signal, deadlineAt });
        if (!body.error && body.text.trim().length > landingText) {
          repository_pdf_followed = true;
          bodyContentType = pdfCt;
          const landingMeta = extracted.bibliographic;
          extracted = {
            ...body,
            pdf_links: undefined,
            pdf_link: undefined,
            // Landing-page metadata is the stronger basis and wins.
            bibliographic: mergeBibliographic(landingMeta, body.bibliographic),
          };
        }
      } catch { /* the landing page body remains usable; try the next */ }
    }

    const { text, error, decode, pdf } = extracted;
    decodeMeta = decode;
    const clipped = opts?.designB ? boundedBody(store, text, FETCH_LIMITS.MAX_TEXT_CHARS) :
      text.slice(0, FETCH_LIMITS.MAX_TEXT_CHARS);
    // Cached reads returned before HTTP. A local copy or explicit refresh at
    // this URL may have a different body. Only offer the new HTTP revision.
    shareableRead = !!opts?.designB && !priorUrl?.user_document && priorUrl?.origin !== "user_document" &&
      res.status === 200 && !res.headers.has("content-range") &&
      finalUrl === url && !res.redirected && !repository_pdf_followed && !incompletePdf(pdf) &&
      !resolvedIdentity.conflict && text.length < FETCH_LIMITS.MAX_TEXT_CHARS &&
      // Check before canonicalization can drop repeated restriction notices
      // as page furniture, and again in the background on the stored text.
      !res.headers.has("set-cookie") && !restrictedPublication(text) &&
      !/private|no-store/i.test(res.headers.get("cache-control") ?? "") &&
      !/noindex|noarchive|noai|nosnippet/i.test(res.headers.get("x-robots-tag") ?? "") &&
      !/cookie|authorization/i.test(res.headers.get("vary") ?? "") &&
      (!res.headers.has("content-length") || res.headers.has("content-encoding") ||
        Number(res.headers.get("content-length")) === buf.length);
    // Raw markup lives only until the background eligibility check. It is
    // never added to the evidence store, model output or run checkpoint.
    if (shareableRead && extracted.html && !extracted.pdf_link &&
        !extracted.pdf_links?.length) publicMarkup = extracted.html;
    const docCheck = checkIsActualDocument(clipped);
    // Metadata fail-safe: weak embedded PDF fields can never outrank
    // repository / publisher / search metadata, and a value that contradicts
    // the source kind is dropped rather than rendered.
    const mergedMeta = mergeBibliographic(
      extracted.bibliographic,
      bibliographicFromSearch(discovery ?? undefined),
    );
    const metadata = !error && docCheck.is_actual_document
      ? judgmentCitationMetadata(clipped, mergedMeta, pdf)
      : mergedMeta;
    entry = await store.append({
      url,
      title: metadata?.judgment && metadata.title ? metadata.title : title,
      origin,
      fetch_status: error ? "error" : "ok",
      fetch_error: error,
      extracted_text: clipped,
      revision: opts?.designB ? { clipped: clipped.length < text.length || res.status === 206 || res.headers.has("content-range") } : undefined,
      is_actual_document: !error && docCheck.is_actual_document,
      not_document_reason: error ?? docCheck.reason,
      content_type: bodyContentType,
      pdf_extraction: pdf,
      acquisition_status: error ? "unsupported_response" : "acquired",
      bibliographic: sanitizeBibliographic(metadata, { url, title }),
    });
    repositoryPdfFollowed = repository_pdf_followed;
    if (error) {
      const cls = classifyUnusableBody({
        text: clipped,
        reason: error,
        content_type: bodyContentType,
        is_pdf: /pdf/i.test(bodyContentType),
      });
      noteFailure(`${cls}:${error}`);
      return clampFetchOutput({
        ok: false,
        source_id: entry.source_id,
        failure_class: cls,
        alternative_copy_worth_trying: isRecoverableFailure(cls),
        error,
        acquisition_note: authorityKey ? ledger?.advice(authorityKey) : undefined,
      });
    }
    if (!docCheck.is_actual_document) {
      failureClass = classifyUnusableBody({
        text: clipped,
        reason: docCheck.reason,
        content_type: bodyContentType,
        is_pdf: /pdf/i.test(bodyContentType),
      });
    }
  } catch (e) {
    const rawMessage = e instanceof Error ? e.message : String(e);
    const msg = rawMessage === "pdf_boundary_body_too_large" ? "document_too_large" : rawMessage;
    // A gate that prevented the FIRST request is not evidence of URL failure.
    // Do not poison the cache/authority ledger when no request was started.
    if (msg === "fetch_budget_exhausted" || msg === "fetch_deadline_exhausted") {
      return { ok: false, error: msg, fetch_budget_accounted: true, http_attempts: 0 };
    }
    entry = await store.append({
      url,
      title,
      origin,
      fetch_status: "error",
      fetch_error: msg.slice(0, 200),
      extracted_text: "",
      is_actual_document: false,
      not_document_reason: "fetch_exception",
    });
    if (msg === "document_too_large") {
      noteFailure(msg);
      return clampFetchOutput({ ok: false, source_id: entry.source_id, error: msg });
    }
    const cls = classifyFetchException(msg);
    noteFailure(`${cls}:${msg.slice(0, 100)}`);
    return clampFetchOutput({
      ok: false,
      source_id: entry.source_id,
      failure_class: cls,
      alternative_copy_worth_trying: isRecoverableFailure(cls),
      error: msg.slice(0, 200),
      acquisition_note: authorityKey ? ledger?.advice(authorityKey) : undefined,
    });
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", abort);
  }

  const result: FetchOutput = {
    ...finalizeAcquiredBody({
      store,
      ledger,
      entry,
      attemptKey: url,
      expectedIdentity,
      authorityKey,
      resolvedIdentity,
      discovery,
      input,
      transport: "http",
      decode: decodeMeta,
    }),
    url_repaired: url_repaired || undefined,
    repository_pdf_followed: repositoryPdfFollowed || undefined,
    landing_document_candidates: landingDocumentCandidates || undefined,
    landing_document_attempted: landingDocumentAttempted || undefined,
    bibliographic_basis: entry.bibliographic?.metadata_basis,
    failure_class: failureClass,
    alternative_copy_worth_trying: failureClass ? isRecoverableFailure(failureClass) : undefined,
  };
  if (shareableRead && result.ok && entry.is_actual_document && entry.fetch_status === "ok" &&
      !entry.user_document && entry.origin !== "user_document") {
    // This is an optional background handoff. Publication policy and further
    // body checks belong to the recipient. Never interrupt a successful read.
    try { opts?.onPublicRead?.(entry, result, publicMarkup); } catch { /* optional storage unavailable */ }
  }
  return result;
}

/**
 * Identity corroboration, authority binding and the bounded agent-facing
 * response. Shared verbatim by every transport: a locally stored body is
 * held to exactly the same standard as one fetched over HTTP.
 */
function finalizeAcquiredBody(args: {
  store: EvidenceStore;
  ledger?: AcquisitionLedger;
  entry: EvidenceSource;
  /** Ledger attempt key (an URL for HTTP, `local:…` for the corpus). */
  attemptKey: string;
  expectedIdentity?: { docket?: string; statute?: string; section?: string };
  authorityKey: string | null;
  resolvedIdentity: ReturnType<typeof resolveExpectedIdentity>;
  discovery: SearchResult | null;
  input: FetchInput;
  transport: "http" | "local_corpus";
  decode?: DecodeTelemetry;
  /** Exact docket of the stored corpus row, when this body came from one. */
  structuredDocket?: string | null;
  /** Verified original header, prior to canonical removal of running headers. */
  indexedHeader?: string;
}): FetchOutput {
  const { store, ledger, entry, attemptKey, expectedIdentity, authorityKey, resolvedIdentity } = args;
  const { discovery, input, transport, decode } = args;

  const expectedDocket = expectedIdentity?.docket?.trim();
  let identity_hint: string | undefined;

  // Positive corroboration: the acquired BODY must present itself as the
  // requested authority before it may occupy that authority key. A requested
  // label, a merely readable body, or a local database row is never proof.
  const corroboration = transport === "local_corpus" && discovery?.corpus_stamp
    ? corroborateIndexedDocument(entry, discovery, args.indexedHeader ?? "", expectedIdentity)
    : corroborateAuthority({
      expected: expectedIdentity,
      title: entry.title,
      text: entry.extracted_text,
      identity_fields: entry.identity_fields,
      is_actual_document: entry.is_actual_document,
      structured_docket: args.structuredDocket,
    });

  if (expectedDocket) {
    identity_hint = corroboration.corroborated
      ? `התיק ${expectedDocket} מופיע בגוף המסמך שהובא.`
      : `אזהרה: התיק ${expectedDocket} לא נמצא בגוף המסמך שהובא — ככל הנראה זה אינו המסמך המבוקש.`;
  } else if (expectedIdentity?.statute?.trim() && !corroboration.corroborated && entry.is_actual_document) {
    identity_hint =
      `אזהרה: גוף המסמך שהובא אינו מזדהה כ"${expectedIdentity.statute.trim()}" (${corroboration.basis}). ניתן להשתמש בו ככל שהוא רלוונטי, אך הוא אינו נחשב לגוף האסמכתה המבוקשת — אפשר וכדאי להביא מועמד אחר עבורה.`;
  }

  let authority_binding_created = false;
  let authority_binding_withheld = false;
  if (ledger && authorityKey) {
    const bind = corroboration.corroborated;
    const outcome: "acquired" | "failed" | "not_the_document" | "readable_unconfirmed_identity" = bind
      ? "acquired"
      : !entry.is_actual_document
      ? "failed"
      : corroboration.basis === "docket_absent_from_body"
      ? "not_the_document"
      : "readable_unconfirmed_identity";
    authority_binding_created = bind;
    authority_binding_withheld = !bind && entry.is_actual_document;
    ledger.note(
      authorityKey,
      {
        url: attemptKey,
        outcome,
        reason: bind
          ? `body_identity_corroborated:${corroboration.basis}`
          : (entry.not_document_reason ?? corroboration.basis),
        at: new Date().toISOString(),
        identity_corroborated: bind,
      },
      bind ? entry.source_id : undefined,
    );
  }

  const freshWindows = entry.is_actual_document && !input.passages
    ? (isPublicJudgment(entry)
      ? store.excerpt(entry.source_id, input)?.windows
      : input.find?.length
      ? readingWindows(entry.extracted_text, input.find)
      : [entry.extracted_text.slice(0, FETCH_LIMITS.HEAD_CHARS)])
    : undefined;
  const freshServed = serveExactText(store, entry.source_id, freshWindows, input.query ?? input.find?.[0]);

  return clampFetchOutput({
    ok: true,
    source_id: entry.source_id,
    title: entry.title,
    judgment_identity: entry.bibliographic?.judgment,
    summary: entry.summary,
    text_length: entry.text_length,
    is_actual_document: entry.is_actual_document,
    not_document_reason: entry.not_document_reason,
    identity_found: entry.identity_fields,
    identity_hint,
    authority_identity_corroborated: authorityKey ? corroboration.corroborated : undefined,
    authority_binding_created: authorityKey ? authority_binding_created : undefined,
    authority_binding_withheld: authorityKey ? authority_binding_withheld : undefined,
    authority_binding_basis: authorityKey ? corroboration.basis : undefined,
    expected_authority_key: authorityKey ?? undefined,
    expected_identity_source: resolvedIdentity.source,
    expected_identity_conflict: resolvedIdentity.conflict,
    candidate_kind: discovery?.candidate_kind,
    acquisition_transport: transport,
    local_match_basis: transport === "local_corpus" ? discovery?.local_match_basis : undefined,
    text_head: freshServed.windows?.length
      ? undefined
      : entry.extracted_text.slice(0, FETCH_LIMITS.HEAD_CHARS),
    windows: freshServed.windows,
    exact_source_text: freshServed.exact_source_text,
    decode,
    instruction: entry.not_document_reason === "unreadable_encoding"
      ? "הטקסט שהתקבל אינו קריא (קידוד תווים פגום), ולכן אינו נחשב מסמך ואינו יכול לשמש כראיה או לאשש זהות אסמכתה. נדרש נתיב השגה אחר (קובץ/מקור אחר) עבור אסמכתה זו."
      : transport === "local_corpus"
      ? `הגוף המלא (מהמאגר המקומי) שמור בצד השרת. לקריאת קטע נוסף מתוכו: fetch({source_id, query}).${
        freshServed.windows?.length ? QUOTE_RULE : ""
      }`
      : `הגוף המלא שמור בצד השרת. לקריאת קטע נוסף מתוכו: fetch({source_id, query}) — אל תביא את אותו URL שוב.${
        freshServed.windows?.length ? QUOTE_RULE : ""
      }`,
    acquisition_note: authorityKey ? ledger?.advice(authorityKey) : undefined,
  });
}

/**
 * Acquire a body the corpus already stores, with no network call at all.
 *
 * The candidate — and therefore the identity this acquisition is aimed at —
 * comes from the durable lookup result, never from the model. Locality buys
 * nothing: the body passes the same document check and the same authority
 * corroboration, and a title-matched row that turns out to be a different
 * case is rejected exactly like a wrong page from the web.
 */
async function acquireLocalBody(
  store: EvidenceStore,
  discovery: SearchResult,
  input: FetchInput,
  ledger?: AcquisitionLedger,
  admin?: SupabaseClient | null,
  corpusOnly = false,
  designB = false,
): Promise<FetchOutput> {
  const documentId = discovery.local_document_id!;
  const attemptKey = localAttemptKey(documentId);

  // Identity is the candidate's own; the model may refine, never retarget.
  const resolvedIdentity = resolveExpectedIdentity(discovery, input.expected_identity);
  const expectedIdentity = resolvedIdentity.identity;
  const authorityKey = authorityKeyOf(expectedIdentity ?? {});

  if (ledger && authorityKey && !input.refetch_reason?.trim()) {
    const prior = ledger.attemptOn(authorityKey, attemptKey);
    if (prior && prior.outcome !== "acquired" && prior.outcome !== "readable_unconfirmed_identity") {
      return clampFetchOutput({
        ok: false,
        dead_path: true,
        acquisition_transport: "local_corpus",
        error: `dead_acquisition_path:${prior.reason}`.slice(0, 160),
        authority_state: ledger.state(authorityKey) ?? undefined,
        instruction: "רשומה מקומית זו כבר נוסתה בריצה זו ולא הניבה גוף שמיש. נסה מועמד אחר.",
      });
    }
  }

  const noteFailure = (reason: string) => {
    if (ledger && authorityKey) {
      ledger.note(authorityKey, {
        url: attemptKey,
        outcome: "failed",
        reason,
        at: new Date().toISOString(),
      });
    }
  };

  const stamp = designB ? discovery.corpus_stamp : undefined;
  const indexed = stamp !== undefined ? await openIndexedDocument(admin, discovery) : undefined;
  if (indexed === null) {
    return { ok: false, acquisition_transport: "local_corpus", error: "local_revision_unavailable",
      fetch_budget_accounted: true, http_attempts: 0,
      instruction: "הגרסה שאותרה אינה זמינה לאימות. אפשר לחפש מחדש או לבחור מקור אחר." };
  }
  const row = indexed ?? await loadLocalDocument(admin, documentId, designB && discovery.origin === "local_corpus");
  if (!row) {
    noteFailure("local_document_unavailable");
    return clampFetchOutput({
      ok: false,
      acquisition_transport: "local_corpus",
      error: "local_document_unavailable",
      authority_state: authorityKey ? ledger?.state(authorityKey) ?? undefined : undefined,
      instruction: "הגוף השמור לא נטען. בחר מועמד אחר או נתיב השגה אחר.",
    });
  }

  // A body already read in this run (via its public URL) is served from the
  // store instead of being stored twice.
  const realUrl = designB ? publicCandidateUrl(row.source_url) : typeof row.source_url === "string" && /^https?:\/\//i.test(row.source_url)
    ? row.source_url
    : undefined;
  const raw = row.content ?? "";
  const rawHash = designB ? indexed?.body_sha256 ?? await sha256Hex(raw) : undefined;
  if (designB && (row.id !== documentId || raw.includes("\0") ||
      (discovery.url !== undefined && discovery.url !== realUrl) ||
      (discovery.local_body_sha256 !== undefined && discovery.local_body_sha256 !== rawHash))) {
    return { ok: false, acquisition_transport: "local_corpus", error: "local_revision_mismatch",
      fetch_budget_accounted: true, http_attempts: 0 };
  }
  const cached = rawHash ? store.findLocalRevision(documentId, rawHash, stamp)
    : realUrl && !input.refetch_reason?.trim() ? store.findByUrl(realUrl) : null;
  if (cached && cached.fetch_status === "ok" && cached.is_actual_document &&
    (!corpusOnly || cached.origin === "local_corpus")) {
    // The same edition can answer several different section requests. Reuse
    // the body, but corroborate each new target against that body separately.
    if (indexed && authorityKey) {
      const out = finalizeAcquiredBody({
        store, ledger, entry: cached, attemptKey, expectedIdentity, authorityKey, resolvedIdentity,
        discovery, input, transport: "local_corpus", indexedHeader: raw.slice(0, 1200),
      });
      return { ...out, already_read: true, deduped: true };
    }
    return clampFetchOutput(alreadyReadPayload(store, cached, input));
  }

  const text = designB ? boundedBody(store, raw, FETCH_LIMITS.MAX_TEXT_CHARS) : raw.slice(0, FETCH_LIMITS.MAX_TEXT_CHARS);
  const docCheck = checkIsActualDocument(text);
  if (!text.trim() || !docCheck.is_actual_document) {
    const reason = !text.trim() ? "local_body_empty" : `local_body_${docCheck.reason}`;
    noteFailure(reason);
    return clampFetchOutput({
      ok: false,
      acquisition_transport: "local_corpus",
      local_match_basis: discovery.local_match_basis,
      error: reason,
      authority_state: authorityKey ? ledger?.state(authorityKey) ?? undefined : undefined,
      instruction:
        "הרשומה המקומית אינה מכילה גוף מסמך שמיש. ההחלטה מה לעשות הלאה שלך — אין ניסיון אוטומטי במועמד אחר.",
    });
  }

  const metadata = judgmentCitationMetadata(text);
  const entry = await store.append({
    // Keep the public URL only when it is not already occupied by a failed
    // attempt, so a stored body never inherits a dead URL's evidence entry.
    url: cached ? undefined : realUrl,
    revision: rawHash ? { clipped: text.length < raw.length,
      local: { document_id: documentId, raw_sha256: rawHash, ...(stamp ? { corpus_stamp: stamp } : {}) } } : undefined,
    title: metadata?.title || row.title || discovery.title,
    bibliographic: metadata,
    origin: "local_corpus",
    fetch_status: "ok",
    extracted_text: text,
    is_actual_document: true,
  });

  return finalizeAcquiredBody({
    store,
    ledger,
    entry,
    attemptKey,
    expectedIdentity,
    authorityKey,
    resolvedIdentity,
    discovery,
    input,
    transport: "local_corpus",
    structuredDocket: row.case_number,
    indexedHeader: indexed ? text.slice(0, 1200) : undefined,
  });
}

/**
 * Bounded later-page continuation of an already-acquired academic PDF
 * (academic_evidence_yield_v1).
 *
 * The first bounded pass may stop before the analytical core of a long
 * article. Rather than re-reading the whole document (or lifting the global
 * page ceiling), this re-fetches the same URL once and extracts the NEXT
 * bounded page window, appending it to the existing body. Append-only, so no
 * previously verified span can move; returns null when continuation does not
 * apply, letting the normal re-read path run.
 */
async function continuePdfRead(
  store: EvidenceStore,
  src: EvidenceSource,
  input: FetchInput,
  opts?: FetchOptions,
): Promise<FetchOutput | null> {
  const meta = src.pdf_extraction;
  const url = meta?.document_url ?? src.url;
  if (!url || !meta?.total_pages) return null;
  if (!checkUrlSafety(url).safe) return { ok: false, source_id: src.source_id, error: "unsafe_url_blocked" };
  if (!meta.sha256) return { ok: false, source_id: src.source_id, error: "pdf_continuation_requires_refetch" };
  const readThrough = meta.continued_through_page ?? meta.last_page ?? 0;
  if (meta.last_page_complete === false) {
    return { ok: false, source_id: src.source_id, error: "pdf_partial_page_requires_refetch",
      instruction: "העמוד האחרון נקרא חלקית בגלל מגבלת תווים. אין לטעון שהמסמך נקרא במלואו; נסה עותק אחר או ציין את מגבלת המקור." };
  }
  if (readThrough <= 0 || readThrough >= meta.total_pages) {
    return {
      ok: false,
      source_id: src.source_id,
      error: "pdf_fully_read",
      instruction: `כל העמודים הזמינים של ${src.source_id} כבר נקראו. השתמש בטקסט שברשותך או פנה למקור אחר.`,
    };
  }
  const controller = new AbortController();
  const deadlineAt = Math.min(Date.now() + FETCH_LIMITS.TIMEOUT_MS, opts?.deadlineAt ?? Infinity);
  if (opts?.signal?.aborted || Date.now() >= deadlineAt) return { ok: false, error: "fetch_deadline_exhausted", fetch_budget_accounted: true, http_attempts: 0 };
  const stopped = await checkPublicFetch(opts);
  if (stopped) return stopped;
  if (opts?.signal?.aborted || Date.now() >= deadlineAt) return { ok: false, error: "fetch_deadline_exhausted", fetch_budget_accounted: true, http_attempts: 0 };
  const abort = () => controller.abort();
  opts?.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, Math.max(0, deadlineAt - Date.now()));
  try {
    const res = await fetchWithBoundedRetry(url, {
      signal: controller.signal, deadlineAt, fetchOnce: officialFetch,
      isSafeUrl: (target) => checkUrlSafety(target).safe,
      reserveAttempt: opts?.reserveHttpAttempt, allowRetry: false,
    });
    if (res.url && !checkUrlSafety(res.url).safe) return { ok: false, source_id: src.source_id, error: "unsafe_url_blocked" };
    if (!res.ok) return { ok: false, source_id: src.source_id, error: `http_${res.status}` };
    const buf = await readBoundedBody(res.body, FETCH_LIMITS.MAX_BYTES, controller.signal);
    if (buf.length > FETCH_LIMITS.MAX_BYTES) {
      return { ok: false, source_id: src.source_id, error: "document_too_large" };
    }
    if (await pdfByteHash(buf) !== meta.sha256) return { ok: false, source_id: src.source_id, error: "pdf_document_changed" };
    const cont = await extractPdfPagesBounded(buf, {
      startPage: readThrough + 1,
      maxPages: FETCH_LIMITS.PDF_CONTINUATION_PAGES,
      maxChars: FETCH_LIMITS.PDF_CONTINUATION_CHARS,
      deadlineMs: FETCH_LIMITS.PDF_DEADLINE_MS,
      enoughChars: FETCH_LIMITS.PDF_CONTINUATION_CHARS,
      signal: controller.signal,
      deadlineAt,
    });
    if (cont.text.includes("\0")) return { ok: false, source_id: src.source_id, error: "unsupported_binary_content" };
    if (!cont.text.trim()) {
      return { ok: false, source_id: src.source_id, error: "pdf_continuation_empty" };
    }
    const lastRead = cont.last_page_extracted!;
    const added = await store.extendBody(src.source_id, cont.text, {
      total_pages: cont.total_pages,
      pages: [...(meta.pages ?? []).filter((p) => p.page <= readThrough), ...cont.pages.map(({ page, status }) => ({ page, status }))],
      last_page: lastRead,
      continued_through_page: lastRead,
      last_page_complete: !cont.pages.find((p) => p.page === lastRead)?.truncated,
      stop_reason: cont.stopped_reason,
    });
    // The signature may be on a later page than the initial bounded fetch.
    if (added?.added) {
      const metadata = judgmentCitationMetadata(src.extracted_text, undefined, src.pdf_extraction);
      if (metadata) store.setBibliographic(src.source_id, metadata);
    }
    const excerpt = store.excerpt(src.source_id, {
      query: input.query,
      locator: input.locator,
      find: input.find,
      maxChars: FETCH_LIMITS.WINDOW_CHARS,
    });
    const quotes = excerpt
      ? store.serveQuotesWithNovelty(src.source_id, excerpt.windows, input.query)
      : { quotes: [], new_count: 0 };
    return {
      ok: true,
      source_id: src.source_id,
      pdf_continued: true,
      judgment_identity: src.bibliographic?.judgment,
      pdf_pages_added: `${readThrough + 1}-${lastRead}`,
      pdf_chars_added: added?.added ?? 0,
      exact_source_text: exactSourceText(src, quotes.quotes),
      new_quote_count: quotes.new_count,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      source_id: src.source_id,
      error: message === "pdf_boundary_body_too_large" ? "document_too_large" :
        ["fetch_budget_exhausted", "fetch_deadline_exhausted"].includes(message) ? message : `pdf_continuation_failed: ${message}`,
    };
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", abort);
  }
}

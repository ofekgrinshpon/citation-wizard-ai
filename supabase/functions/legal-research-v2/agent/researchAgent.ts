import { DESIGN_A_TOOL } from "./designAPlan.ts";
import { executePlan, newPlanMetrics, type PlanMetrics } from "./designAExecution.ts";
import { designASubmissionSpec, expandDesignASubmission } from "./designASubmission.ts";
import { applyD7Pins, d7ToolSpec, splitD7Pins } from "./d7Memory.ts";
import { createD7Catalog, projectD7History } from "./d7Context.ts";
import { d6ToolSpec, resolveTurnRead } from "./d6Reads.ts";
import { createD5Catalog, d5ToolSpec, projectD5History } from "./d5Context.ts";
import { compactD4Readings, d4SubmissionSpec } from "./d4Context.ts";
import { autonomousResearch, autonomySpec, compactPilot, efficientD4, independentAuthor, PIN_QUOTES } from "./autonomy.ts";
import { EVIDENCE_GUIDANCE, usesAnswerReview } from "./answerCorrection.ts";
import { ordinaryFailureIsDefinitive } from "../shared/ordinaryDirect.ts";
import { runtimeDiagnostic, setRuntimeDiagnosticStep } from "../shared/runtimeDiagnostics.ts";
/**
 * legal-research-v2 — the single research agent.
 *
 * A plain tool-calling loop: the model decides what to research, calls
 * search / lookup_authority / fetch, reads real bodies, and finishes with a
 * structured research memo. The loop itself contains no legal logic.
 *
 * Three disciplines wrap the loop (and only these):
 *   • commit policy   — reserved memo capacity + deterministic commit signals
 *   • repetition      — repeating a call is cheap, useless and discouraged
 *   • context budget  — bodies live in the evidence store, not in the messages
 *
 * The loop is chunkable: it can stop after a bounded number of steps or at a
 * wall-clock deadline, serialize its state and resume in a later invocation.
 */

import type {
  Intake,
  EvidenceSource,
  MemoClaim,
  ResearchMemo,
  SearchResult,
  SearchScope,
} from "../types.ts";
import { EvidenceStore, type EvidenceStoreJson } from "../evidence/evidenceStore.ts";
import type { SupabaseClient } from "../shared/primitives.ts";
import { chat, type ChatMessage, enforceReplayBudget, parseJsonLoose, reasoningReplayEnabled, type ToolSpec, type UsageLedger } from "../shared/model.ts";
import { runSearch, type SearchToolOutput } from "../tools/search.ts";
import { agentSearchRequest, parallelSearchPair } from "./parallelSearch.ts";
import { DOCUMENT_TOOL_SPECS, runDocumentTool } from "../evidence/documentTools.ts";
import { primaryCaseScore, rankByCaseRelevance, selectReadAlternative, wantsCaseLaw } from "../tools/failedReadRecovery.ts";
import { checkResearchAction, corpusOnlyPlan, hasPrivateInputs, permittedTool, privateCorpusQuery } from "./planTools.ts";
import { rawQueryKey, runRawWebSearch } from "../tools/rawWebSearch.ts";
import type { RecoverySearchFn } from "../tools/exactAuthorityRecovery.ts";
import { runFetch } from "../tools/fetch.ts";
import {
  emptySameWorkRecoveryStats,
  buildTrustedWorkIdentity,
  identityFromSearchResult,
  noteSameWorkRecovery,
  recoverSameWork,
  type SameWorkRecoveryStats,
  queryIdentity,
  workKey,
  normalizeUrlKey,
} from "../tools/sameWorkRecovery.ts";
import { liveEnrichmentDeps } from "../tools/identityEnrichmentLive.ts";
import { runLookupAuthority } from "../tools/lookupAuthority.ts";
import { seedResultIds } from "../tools/resultIds.ts";
import { registerCandidateProvenance } from "../shared/egressTelemetry.ts";
import {
  AcquisitionLedger,
  type AcquisitionLedgerJson,
  authorityKeyOf,
} from "../tools/acquisitionLedger.ts";
import {
  type AcquisitionStats,
  attachDiscoveryResults,
  emptyAcquisitionStats,
  pickMemoAcquisitionTarget,
  runAcquireAuthority,
} from "../tools/acquisitionOrchestrator.ts";

import {
  AGENT_ANSWER_MEMO_TOOL,
  AGENT_AUTHORED_ANSWER_ADDENDUM,
  ASK_USER_GUIDANCE,
  ASK_USER_TOOL,
  researchSystemPrompt,
  buildAgentUserMessage,
  MEMO_TOOL,
} from "./prompt.ts";
import { AGENT_ANSWER_LIMITS, normalizeAnswerBlocks } from "../drafting/draft.ts";
import { type AskUserRequest, parseAskUserArgs } from "../beta/clarification.ts";
import {
  buildCoverageReflection,
  buildUnusedSourceSummary,
  type CoverageCheckStats,
  emptyCoverageCheckStats,
  memoedSourceIds,
  noteCoverageOutcome,
  shouldRunCoverageCheck,
  unusedReadSources,
} from "./coverageCheck.ts";
import {
  checkConfirm,
  CONFIRM_MEMO_TOOL_NAME,
  coverageFingerprint,
  createPendingCoverage,
  parsePendingCoverage,
  type PendingCoverage,
} from "./coverageCheck.ts";
import {
  emptyQuoteResolutionStats,
  type QuoteResolutionStats,
  resolveMemoQuoteRefs,
} from "../evidence/quoteResolution.ts";
import { normalizeDraftingBrief } from "../drafting/draftingBrief.ts";

import { StopPolicy, type StopPolicyJson } from "./stopPolicy.ts";
import { judgmentReminder } from "./judgmentReview.ts";
import { CommitTracker, obligationsSatisfied } from "./commitPolicy.ts";
import {
  CONTEXT,
  buildResearchStateMessage,
  compactAgentMessages,
  dropPriorStateMessages,
} from "./contextWindow.ts";
import { RunTimer } from "../shared/timing.ts";
import { beginPublicFetch, pendingToolCalls, type PendingToolTurn } from "./pendingToolTurn.ts";
import { normalizeResearchSynthesis } from "../drafting/synthesis.ts";

/**
 * The smallest useful answer to a re-read that would add no new evidence.
 * It never re-sends a body: it points back at the evidence already held.
 */
export function minimalAlreadyReadPayload(
  source_id: string | undefined,
  repeatCount: number,
  store?: EvidenceStore,
): Record<string, unknown> {
  // A repeat adds no new evidence, but the literal text already served for
  // this source is re-attached: it is the only text the agent may quote.
  const quotes = source_id && store
    ? store.servedQuotes(source_id).slice(-2).map((q) => ({ quote_id: q.quote_id, text: q.text }))
    : undefined;
  return {
    already_read: true,
    no_new_evidence: true,
    source_id,
    exact_source_text: quotes?.length ? quotes : undefined,
    instruction: repeatCount >= 3
      ? `הפעולה הזו חוזרת בפעם ה-${repeatCount} ואינה מייצרת ראיה חדשה. עבור לפעולה שונה מהותית (שאילתה אחרת, מסמך אחר, או קטע אחר בתוך ${source_id}) או הגש עכשיו את תזכיר המחקר.`
      : `אין ראיה חדשה: ${source_id} כבר נקרא בריצה זו והתוכן שמור בצד השרת. השתמש במה שכבר יש, או בקש קטע אחר: fetch({source_id:"${source_id}", query:"..."}).`,
  };
}

/**
 * Present from the first turn so the tools array never changes mid-run; only
 * honoured while a coverage reflection is pending (coverage_confirm_existing_v1).
 */
const CONFIRM_MEMO_TOOL: ToolSpec = {
  name: CONFIRM_MEMO_TOOL_NAME,
  description:
    "רק אחרי בדיקת כיסוי: אישור שהתזכיר שכבר הוגש נשאר ללא שינוי, באמצעות ה-handle שהתקבל. אינו מאמת דבר; התזכיר עובר את אותה בדיקה. לא לשלב עם קריאות אחרות.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: { handle: { type: "string" } },
    required: ["handle"],
  },
} as ToolSpec;

// Declare only the supported operations. The dispatcher and the tools also
// enforce this restriction independently, including on checkpoint replay.
function localToolSpec(spec: ToolSpec): ToolSpec {
  if (spec.name !== "search" && spec.name !== "fetch") return spec;
  const props = spec.parameters.properties as Record<string, unknown>;
  if (spec.name === "search") return {
    name: spec.name,
    description: "חפש במאגר המקומי בלבד. לבדיקת גוף התוצאה השתמש ב־fetch עם result_id.",
    parameters: { ...spec.parameters, required: ["query", "scope"],
      properties: { query: props.query, scope: { type: "string", enum: ["corpus"] }, limit: props.limit } },
  };
  return {
    name: spec.name,
    description: "קרא תוצאה מהמאגר דרך result_id או קטע ממקור מקומי שכבר נקרא דרך source_id. העבר מזהה אחד בלבד.",
    parameters: { ...spec.parameters, properties: {
      result_id: props.result_id, source_id: props.source_id, query: props.query, locator: props.locator,
      expected_identity: props.expected_identity, find: props.find, want: { type: "string", enum: ["relevant_section"] },
    } },
  };
}

const TOOL_SPECS: ToolSpec[] = [
  {
    name: "search",
    description:
      "גילוי מקורות אפשריים. תוצאות אינן ראיה ואינן ניתנות לציטוט לפני fetch.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string" },
        scope: { type: "string", enum: ["web", "corpus", "official", "academic"] },
        limit: { type: "number" },
        for_authority: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "raw_web_search",
    description:
      "חיפוש אינטרנט רגיל ורחב (תוצאות מדורגות גולמיות, בלי תשובה מנוסחת). השתמש בו כשתוצאות חיפוש גולמיות עשויות לאתר מקורות או מסמכים. domain_filter הוא אופציונלי. אם החיפוש נועד לאסמכתה מסוימת שכבר נפתח לה יעד — העבר for_authority. תוצאות אינן ראיה ואינן ניתנות לציטוט לפני fetch.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
        domain_filter: { type: "array", items: { type: "string" } },
        for_authority: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "lookup_authority",
    description:
      "איתור אסמכתה ישראלית מזוהה בשמה. מחזיר מועמדים לא מאומתים, שכל אחד מהם ניתן להבאה ישירה ב-fetch({result_id}) ללא צורך לחזור על מספר ההליך. אין חובה להביא אף מועמד. אם החלטת שאינך זקוק עוד לאסמכתה זו — קרא שוב עם drop:true.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["case", "statute"] },
        docket: { type: "string" },
        title_hint: { type: "string" },
        statute: { type: "string" },
        section: { type: "string" },
        drop: { type: "boolean" },
        drop_reason: { type: "string" },
      },
      required: ["kind"],
    },
  },
  {
    name: "acquire_authority",
    description:
      "השגה חסומה של גוף אסמכתה שכבר נפתח לה יעד (authority_key מ-lookup_authority). המערכת מנסה בעצמה, לפי סדר קבוע, את המועמדים הקונקרטיים הידועים עד להשגת גוף אמיתי שזהותו אושרה. אינה מרחיבה שום שער קבילות: כל גוף עובר בדיוק את אותן בדיקות כמו fetch. אם יוחזר needs_discovery — חפש נתיב אחר עם for_authority ואז קרא שוב.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { authority_key: { type: "string" } },
      required: ["authority_key"],
    },
  },
  {
    name: "fetch",
    description:
      "הבאת גוף מסמך אמיתי וקריאתו — כאן בלבד נוצרת ראיה. הגוף המלא נשמר בצד השרת ואינו מוחזר לשיחה: מוחזרים תקציר וחלונות טקסט. לקריאה ממוקדת בתוך מסמך שכבר נקרא העבר source_id יחד עם query. להמשך קריאה ב־PDF ציבורי שכבר הושג העבר source_id עם want=later_pages.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        result_id: { type: "string" },
        url: { type: "string" },
        source_id: { type: "string" },
        query: { type: "string" },
        locator: { type: "string" },
        want: { type: "string", enum: ["relevant_section", "later_pages"] },
        expected_identity: {
          type: "object",
          additionalProperties: false,
          properties: {
            docket: { type: "string" },
            statute: { type: "string" },
            section: { type: "string" },
          },
        },
        find: { type: "array", items: { type: "string" } },
        refetch_reason: { type: "string" },
        // Identity of the WORK you are trying to read (not of this URL). It is
        // used only to look for another public copy of the SAME work if this
        // URL fails; whether a candidate really is the same work is decided by
        // deterministic server-side comparison, never by you.
        work_identity: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string" },
            authors: { type: "array", items: { type: "string" } },
            year: { type: "string" },
            doi: { type: "string" },
          },
        },
      },
    },
  },
  MEMO_TOOL,
];

export interface AgentTraceEntry {
  step: number;
  tool: string;
  input: Record<string, unknown>;
  summary: string;
}


export interface AgentContextStats
  extends AcquisitionStats, SameWorkRecoveryStats, CoverageCheckStats, QuoteResolutionStats {
  largest_tool_response_chars: number;
  evidence_context_chars_last_turn: number;
  repeated_tool_calls_prevented: number;
  commit_directives: string[];
  pin_updates?: number;
  d4_read_chars_saved?: number;
  d5_archived_chars?: number;
  d5_catalog_turns?: number;
  d6_local_reads?: number;
  d6_local_reads_new_quote?: number;
  d6_unresolved_reads?: number;
  design_a?: PlanMetrics;
  design_a_compact?: number;
  design_a_pending_charge?: "model" | "tool" | "audit";
  d7_bundled_pins?: number;
  d7_invalid_pins?: number;
  d7_history_chars?: number;
  d7_catalog_chars?: number;
  d7_section_misses?: number;
  d7_repeat_quotes?: number;
  /** ask_user clarification pauses (answer mode). */
  ask_user_calls: number;
  user_clarification_turns: number;
  awaiting_user_duration_ms: number;
  /** Durable quote references (durable_quote_references_v1). Diagnostic only. */
  quotes_available_at_memo: number;
  sources_with_quotes_not_memoed: number;

  /** Latency-efficiency counters (legal_research_v2_latency_efficiency_v1). */
  already_read_actions: number;
  noop_already_read_suppressed: number;
  authority_reacquisitions_prevented: number;
  /** Span-hunting discipline (v2_span_hunting_efficiency_v1). */
  targeted_rereads: number;
  targeted_rereads_new_quote: number;
  targeted_rereads_no_new_quote: number;
  span_hunting_exhaustions: number;
  span_hunting_reads_suppressed: number;
  new_quotes_served: number;
  duplicate_quotes_resurfaced: number;
  /** Authority-binding safety (v2_acquisition_ledger_verified_authority_binding_v1). */
  authority_bindings_created: number;
  authority_bindings_withheld: number;
  context_compactions: number;
  /** Metadata-only counts of opaque reasoning items captured/replayed. */
  reasoning_items_captured: number;
  reasoning_items_forwarded: number;
  reasoning_items_dropped: number;
  reasoning_replay_fallback_turns: number;
  context_chars_saved: number;
  overlapping_search_pairs: number;
  merged_search_pairs: number;
  interrupted_search_pairs: number;
  productive_read_turns: number;
  duplicate_context_chars_saved: number;
  /** Named-authority acquisition (v2_named_authority_acquisition_v1). */
  lookup_candidates_registered: number;
  acquisition_targets_opened: number;
  identity_autofilled_fetches: number;
  identity_conflicts_rejected: number;
  /** Local corpus body acquisition (v2_local_corpus_body_acquisition_v1). */
  direct_search_cache_hits: number;
  alternate_read_attempts: number;
  alternate_read_successes: number;
  local_corpus_acquisitions: number;
  local_corpus_bindings: number;
  /** Broad web search (v2_raw_web_search_v1). */
  raw_web_search_calls: number;
  raw_web_search_results: number;
  raw_web_search_domains: string[];
  raw_web_search_deduped_queries: number;
  raw_web_results_fetched: number;
  raw_web_identity_rejects: number;
  unsafe_urls_blocked: number;
}

export type { SameWorkRecoveryStats };

export function newAgentStats(): AgentContextStats {
  return {
    ...emptyAcquisitionStats(),
    ...emptySameWorkRecoveryStats(),
    ...emptyCoverageCheckStats(),
    ...emptyQuoteResolutionStats(),
    quotes_available_at_memo: 0,
    sources_with_quotes_not_memoed: 0,
    largest_tool_response_chars: 0,
    evidence_context_chars_last_turn: 0,
    repeated_tool_calls_prevented: 0,
    commit_directives: [],

    already_read_actions: 0,
    noop_already_read_suppressed: 0,
    authority_reacquisitions_prevented: 0,
    targeted_rereads: 0,
    targeted_rereads_new_quote: 0,
    targeted_rereads_no_new_quote: 0,
    ask_user_calls: 0,
    user_clarification_turns: 0,
    awaiting_user_duration_ms: 0,
    span_hunting_exhaustions: 0,
    span_hunting_reads_suppressed: 0,
    new_quotes_served: 0,
    duplicate_quotes_resurfaced: 0,
    authority_bindings_created: 0,
    authority_bindings_withheld: 0,
    context_compactions: 0,
    reasoning_items_captured: 0,
    reasoning_items_forwarded: 0,
    reasoning_items_dropped: 0,
    reasoning_replay_fallback_turns: 0,
    context_chars_saved: 0,
    overlapping_search_pairs: 0,
    merged_search_pairs: 0,
    interrupted_search_pairs: 0,
    productive_read_turns: 0,
    duplicate_context_chars_saved: 0,
    lookup_candidates_registered: 0,
    acquisition_targets_opened: 0,
    identity_autofilled_fetches: 0,
    identity_conflicts_rejected: 0,
    direct_search_cache_hits: 0,
    alternate_read_attempts: 0,
    alternate_read_successes: 0,
    local_corpus_acquisitions: 0,
    local_corpus_bindings: 0,
    raw_web_search_calls: 0,
    raw_web_search_results: 0,
    raw_web_search_domains: [],
    raw_web_search_deduped_queries: 0,
    raw_web_results_fetched: 0,
    raw_web_identity_rejects: 0,
    unsafe_urls_blocked: 0,
  };
}

export interface AgentStateJson {
  messages: ChatMessage[];
  policy: StopPolicyJson;
  discovered: Array<[string, SearchResult]>;
  store: EvidenceStoreJson;
  commit: ReturnType<CommitTracker["toJSON"]>;
  ledger: AcquisitionLedgerJson;
  trace: AgentTraceEntry[];
  stats: AgentContextStats;
  memo: ResearchMemo | null;
  /** Pending coverage reflection (absent in older checkpoints). */
  pending_coverage?: PendingCoverage | null;
  /** Accepted model turn with unfinished tool calls; never sent back to the model. */
  pending_tool_turn?: PendingToolTurn | null;
}

export interface AgentRunResult {
  memo: ResearchMemo | null;
  error?: string;
  /** True when the chunk ended on its step/time budget, not on a decision. */
  paused: boolean;
  /** Set when the agent parked the run with ask_user. Never a final answer. */
  awaiting_user?: AskUserRequest;
  trace: AgentTraceEntry[];
  policy: StopPolicy;
  discovered: Map<string, SearchResult>;
  messages: ChatMessage[];
  commit: CommitTracker;
  ledger: AcquisitionLedger;
  stats: AgentContextStats;
  pending_coverage?: PendingCoverage | null;
  pending_tool_turn?: PendingToolTurn | null;
}

// The regular normalizer removes bracketed numbers and clips long text.
// D4 keeps the submitted strings intact. Enforce the same size bounds by
// rejecting an invalid payload instead of silently publishing an excerpt.
function independentMemo(raw: Record<string, unknown>, designA = false): ResearchMemo | null {
  const blocks = raw.answer_blocks;
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > AGENT_ANSWER_LIMITS.MAX_BLOCKS ||
    blocks.some(b => typeof b?.text !== "string" || !b.text.trim() ||
      b.text.length > AGENT_ANSWER_LIMITS.MAX_BLOCK_CHARS)) return null;
  // Reuse metadata normalization without passing prose through citation cleanup.
  const memo = normalizeMemo({ ...raw, answer_blocks: blocks.map(b => ({ ...b, text: "." })) });
  if (!memo?.answer_blocks || memo.answer_blocks.length !== blocks.length) return null;
  memo.answer_blocks.forEach((b, i) => {
    b.text = blocks[i].text;
    if (designA && blocks[i].question_excerpts) b.question_excerpts = blocks[i].question_excerpts;
  });
  return memo;
}

export function normalizeMemo(raw: unknown): ResearchMemo | null {
  const r = raw as Partial<ResearchMemo> | null;
  if (!r || typeof r !== "object") return null;
  const claims: MemoClaim[] = Array.isArray(r.claims)
    ? r.claims
      .filter((c) => c && typeof c.proposition === "string" && c.proposition.trim())
      .map((c, i) => ({
        claim_id: String(c.claim_id ?? `C${i + 1}`),
        proposition: String(c.proposition).trim(),
        importance: c.importance === "supporting" ? "supporting" : "core",
        current_state_claim: c.current_state_claim === true,
        evidence: Array.isArray(c.evidence)
          ? c.evidence
            .filter((e) => e && typeof e.source_id === "string")
            .map((e) => ({
              source_id: String(e.source_id),
              quoted_span: String(e.quoted_span ?? ""),
              // Durable reference to an excerpt already served from this
              // source. Resolved server-side before verification.
              ...(typeof e.quote_id === "string" && e.quote_id.trim()
                ? { quote_id: e.quote_id.trim() }
                : {}),
              locator: typeof e.locator === "string" ? e.locator : undefined,
              reason: String(e.reason ?? ""),
            }))
          : [],
      }))
    : [];
  let research_synthesis;
  try {
    research_synthesis = normalizeResearchSynthesis(
      (r as { research_synthesis?: unknown }).research_synthesis,
    );
  } catch {
    research_synthesis = undefined;
  }
  const drafting_brief = normalizeDraftingBrief(
    (r as { drafting_brief?: unknown }).drafting_brief,
  );
  const answer_blocks = normalizeAnswerBlocks((r as { answer_blocks?: unknown }).answer_blocks);
  return {
    issue_summary: String(r.issue_summary ?? "").trim(),
    claims,
    unresolved_questions: Array.isArray(r.unresolved_questions)
      ? r.unresolved_questions.map((q) => String(q)).filter(Boolean)
      : [],
    research_complete: r.research_complete === true,
    ...(research_synthesis ? { research_synthesis } : {}),
    ...(drafting_brief ? { drafting_brief } : {}),
    ...(answer_blocks ? { answer_blocks } : {}),
  };
}


/** Stored text only: PDF continuation and refetches still require acquisition budget. */
export function isStoredTextRead(
  args: Record<string, unknown>,
  source: EvidenceSource | null | undefined,
): boolean {
  return typeof args.source_id === "string" && !!args.source_id &&
    !args.url && !args.result_id && !args.refetch_reason &&
    args.want !== "later_pages" && args.want !== "pdf_page_range" &&
    source?.fetch_status === "ok" && source.is_actual_document === true &&
    !!source.extracted_text?.trim();
}

function reviewedUnits(intake: Intake): number {
  return (intake.attachment_manifest ?? []).reduce((count, f) => count + (f.reviewed_units?.length ?? 0), 0);
}

/** Deterministic key used for repeated-call detection. */
export function toolCallKey(name: string, args: Record<string, unknown>): string {
  if (name === "search") {
    const q = String(args.query ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    return `search:${args.scope ?? "web"}:${q}`;
  }
  if (name === "raw_web_search") {
    return rawQueryKey({
      query: String(args.query ?? ""),
      domain_filter: Array.isArray(args.domain_filter) ? args.domain_filter.map((d) => String(d)) : undefined,
    });
  }
  if (name === "fetch") {
    // The same law may be read at several locators. Suppressing a
    // different subsection (or a PDF continuation) loses real evidence.
    const expected = args.expected_identity as Record<string, unknown> | undefined;
    return "fetch:" + JSON.stringify([
      args.url, args.result_id, args.source_id, args.query, args.locator, args.want,
      args.find, args.refetch_reason, expected?.statute, expected?.section, expected?.docket,
    ]);
  }
  if (name === "lookup_authority") {
    return `lookup:${JSON.stringify(args)}`.toLowerCase();
  }
  return `${name}:${JSON.stringify(args)}`.slice(0, 300);
}

/** Compact discovery output: snippets are hints, never evidence. */
function compactSearchOutput(out: { results: SearchResult[]; scope: SearchScope; error?: string }) {
  return {
    scope: out.scope,
    error: out.error,
    results: out.results.map((r) => ({
      result_id: r.result_id,
      title: r.title.slice(0, 160),
      url: r.url,
      snippet: r.snippet?.slice(0, 220),
      possible_docket: r.possible_docket,
      local_body_available: r.local_document_id ? true : undefined,
      source_type_hint: r.possible_source_type,
      possible_judgment: primaryCaseScore(r) > 0 || undefined,
    })),
  };
}

/** One line per source already read — the agent's persistent memory of evidence. */
export function evidenceLedgerMessage(store: EvidenceStore): string {
  const rows = store.all().map((s) =>
    `${s.source_id} | ${s.fetch_status === "ok" && s.is_actual_document ? "נקרא" : `לא שמיש (${s.not_document_reason ?? s.fetch_error ?? "?"})`} | ${
      s.title.slice(0, 90)
    } | ${s.text_length} תווים | ${s.url ?? ""}`
  );
  return `מצב הראיות בריצה זו (הגוף המלא שמור בצד השרת; לקריאה ממוקדת: fetch({source_id, query})):\n${
    rows.join("\n") || "(טרם נקראו מסמכים)"
  }`;
}

export async function runResearchAgent(opts: {
  admin: SupabaseClient;
  intake: Intake;
  store: EvidenceStore;
  model: string;
  usage: UsageLedger;
  /** Continue an existing conversation (targeted repair turn / resumed chunk). */
  priorMessages?: ChatMessage[];
  extraUserMessage?: string;
  policy?: StopPolicy;
  discovered?: Map<string, SearchResult>;
  commit?: CommitTracker;
  ledger?: AcquisitionLedger;
  stats?: AgentContextStats;
  trace?: AgentTraceEntry[];
  /** Chunked execution: stop after this many steps in the current invocation. */
  maxStepsThisChunk?: number;
  /** Chunked execution: stop when this wall-clock timestamp is reached. */
  deadlineAt?: number;
  /**
   * Called after every completed step in chunked mode. Persisting each step
   * is what makes a run survive an abrupt worker death (CPU-time kill),
   * which no chunk boundary can anticipate. False means the save failed:
   * pause without dispatching more work; never assume an unsuccessful save.
   */
  checkpoint?: (state: AgentStateJson) => Promise<void | boolean>;
  /**
   * Presentation-only hook: reports what the agent is doing right now so the
   * UI can show a stage. It never influences the loop.
   */
  onActivity?: (kind: "searching" | "reading") => void;
  /** Timing ledger — measurement only. */
  timer?: RunTimer;
  /** Chunk number, recorded on each turn for latency attribution. */
  chunkIndex?: number;
  /** Liveness ping so a long, healthy run is never mistaken for an abandoned one. */
  heartbeat?: () => Promise<void> | void;
  /** A post-delivery correction uses only leftover turns. Reserve the last one for a fresh memo. */
  answerCorrection?: boolean;
  /** False for repair re-entries: a repair turn never parks for the user. */
  allowAskUser?: boolean;
  /** Resumed chunk of the SAME run only; repairs never pass it. */
  pendingCoverage?: PendingCoverage | null;
  /** Resumed chunk of the same run only; execute before another model call. */
  pendingToolTurn?: PendingToolTurn | null;
}): Promise<AgentRunResult> {
  const policy = opts.policy ?? new StopPolicy(opts.intake.budgets);
  const discovered = opts.discovered ?? new Map<string, SearchResult>();
  /**
   * same_work_live_recovery_v1 — at most ONE rediscovery round per identified
   * work. Not a retry loop: a work whose key is already here is never
   * re-recovered, whatever the model asks for.
   */
  const sameWorkRecoveryUsed = new Set<string>();
  const commit = opts.commit ?? new CommitTracker();
  const ledger = opts.ledger ?? new AcquisitionLedger();
  const trace: AgentTraceEntry[] = opts.trace ?? [];
  const stats: AgentContextStats = { ...newAgentStats(), ...(opts.stats ?? {}) };
  const timer = opts.timer ?? new RunTimer();
  const chunkCap = opts.maxStepsThisChunk ?? Number.POSITIVE_INFINITY;
  const deadlineAt = opts.deadlineAt ?? Number.POSITIVE_INFINITY;
  const corpusOnly = corpusOnlyPlan(opts.intake);
  const externalAllowed = permittedTool(opts.intake, "raw_web_search");
  // Atomic attempt reservation; runFetch calls this only for real HTTP work.
  // Base acquisitions keep their original hard cap; optional retries have a
  // separate, serialized allowance and still share the same HTTP deadline.
  const reserveHttpAttempt = () => {
    if (!externalAllowed || Date.now() >= deadlineAt || policy.checkTool("fetch") !== null) return false;
    policy.note("fetch");
    return true;
  };
  const reserveHttpRetry = () => externalAllowed && Date.now() < deadlineAt && policy.reserveFetchRetry();
  // Independent submissions never need a second writer. Keep the selected schema stable.
  const autonomous = autonomousResearch(opts.intake);
  const independent = autonomous && independentAuthor(opts.intake);
  const efficient = independent && efficientD4(opts.intake);
  const d7 = efficient && opts.intake.research_variant === "d7";
  const designA = efficient && opts.intake.research_variant === "design_a";
  if (stats.design_a_pending_charge) throw new Error("design_a_dispatch_uncertain");
  const turnReads = designA || d7 || (efficient && opts.intake.research_variant === "d6");
  const compact = efficient && compactPilot(opts.intake);
  const d5Catalog = d7 ? createD7Catalog(chars => {
    stats.d7_catalog_chars = (stats.d7_catalog_chars ?? 0) + chars;
  }) : compact ? createD5Catalog() : undefined;
  const memoTool = designA ? designASubmissionSpec() : efficient ? d4SubmissionSpec(AGENT_ANSWER_MEMO_TOOL)
    : opts.intake.agent_authored_answer ? AGENT_ANSWER_MEMO_TOOL : MEMO_TOOL;
  const askUserAllowed = !!opts.intake.ask_user_enabled && opts.allowAskUser !== false;
  const baseSpecs: ToolSpec[] = opts.intake.agent_authored_answer
    ? [...TOOL_SPECS.map((t) => (t === MEMO_TOOL ? memoTool : t)), CONFIRM_MEMO_TOOL] as ToolSpec[]
    : [...TOOL_SPECS, CONFIRM_MEMO_TOOL];
  // Native signed thinking binds tool definitions even during repairs. Keep
  // the declaration stable; the per-turn local allowlist enforces repair policy.
  const keepAskDeclaration = opts.intake.agent_direct_provider?.provider === "anthropic" && !!opts.intake.ask_user_enabled;
  const privateInputs = hasPrivateInputs(opts.intake);
  const canDiscover = permittedTool(opts.intake, "search");
  // Keep the agent's scope, ranking and limit even on the first web search.
  const caseLawRequested = !autonomous && wantsCaseLaw(opts.intake);
  const rankCandidates = (results: SearchResult[], query: string) => {
    if (caseLawRequested) rankByCaseRelevance(results, query);
  };
  // Keep specs stable across a run, including repair/resume. The dispatcher
  // enforces the same policy for replayed or undeclared tool calls.
  const toolSpecs: ToolSpec[] = [
    ...(autonomous ? [...baseSpecs.map(autonomySpec), PIN_QUOTES] : baseSpecs),
    ...(designA ? [DESIGN_A_TOOL] : []),
    ...(privateInputs ? DOCUMENT_TOOL_SPECS : []),
    ...(askUserAllowed || keepAskDeclaration ? [ASK_USER_TOOL as ToolSpec] : []),
  ].filter(t => (!independent || t.name !== CONFIRM_MEMO_TOOL_NAME) && permittedTool(opts.intake, t.name))
    .map(t => corpusOnly ? localToolSpec(t) : compact ? d5ToolSpec(t) : t)
    .map(t => turnReads ? d6ToolSpec(t) : t)
    .map(t => d7 ? d7ToolSpec(t) : t);
  const declared = new Set(toolSpecs.map(t => t.name));
  const canAcquire = () => externalAllowed && Date.now() < deadlineAt && policy.checkTool("fetch") === null;
  const boundedFetch: typeof runFetch = (store, results, input, history, options) =>
    runFetch(store, results, input, history, { ...options, deadlineAt, corpusOnly });
  let awaitingUser: AskUserRequest | null = null;

  const replayReasoning = reasoningReplayEnabled();
  const messages: ChatMessage[] = opts.priorMessages
    ? [...opts.priorMessages]
    : [
      {
        role: "system",
        content: researchSystemPrompt(opts.intake) +
          (!independent && opts.intake.agent_authored_answer ? AGENT_AUTHORED_ANSWER_ADDENDUM : "") +
          (!independent && usesAnswerReview(opts.intake) ? EVIDENCE_GUIDANCE : "") +
          (opts.intake.ask_user_enabled ? ASK_USER_GUIDANCE : ""),
      },
      { role: "user", content: buildAgentUserMessage(opts.intake) },
    ];
  if (opts.extraUserMessage) messages.push({ role: "user", content: opts.extraUserMessage });

  let memo: ResearchMemo | null = null;
  let error: string | undefined;
  let paused = false;
  let toolTurn = opts.pendingToolTurn ? { ...opts.pendingToolTurn } : null;
  /** Pre-memo coverage reflection state (agent_owned_coverage_check_v1). */
  let coverageBefore: ResearchMemo | null = null;
  let coverageReadIds = new Set<string>();
  let coverageToolCallsAtCheck = 0;
  const researchToolCallsMade = () =>
    policy.totalSearchCalls + policy.fetch_calls + policy.lookup_calls + policy.raw_search_calls;
  const currentFingerprint = () =>
    coverageFingerprint({
      readable: opts.store.readable(),
      quotes: opts.store.servedQuotes(),
      researchCalls: researchToolCallsMade(),
    });
  // Restore a pending reflection only for the same run; a new user message
  // (clarification) keeps the honest diagnostics but ends confirmability.
  let pending: PendingCoverage | null = !independent && opts.pendingCoverage ? parsePendingCoverage(opts.pendingCoverage) : null;
  if (pending && pending.run_id !== opts.intake.run_id) pending = null;
  if (pending) {
    if (opts.extraUserMessage) pending.confirmable = false;
    coverageBefore = JSON.parse(pending.memo_json) as ResearchMemo;
    coverageReadIds = new Set(pending.read_ids);
    coverageToolCallsAtCheck = pending.research_calls_at_check;
  }
  let stepsThisChunk = 0;

  // A chunk boundary must not drop a stop/read hint that has already
  // been marked issued. Repairs and user replies carry their own directions.
  if (autonomous || opts.extraUserMessage) commit.nextDirective = undefined;

  /**
   * Discovery backend for the one bounded exact-authority recovery round
   * (v2_exact_authority_recovery_v1). Discovery only: the results are ordinary
   * search results with no body, and every candidate they produce still goes
   * through the unchanged fetch / identity / corroboration gates.
   */
  const recoverySearch: RecoverySearchFn = async ({ query, scope, limit }) => {
    if (!externalAllowed || Date.now() >= deadlineAt || checkResearchAction(opts.intake,
      scope === "official" ? "search" : "raw_web_search", { query }, discovered)) return [];
    let results: SearchResult[] = [];
    if (scope === "official") {
      if (policy.checkTool("search") !== null) return [];
      policy.note("search", "official");
      const out = await runSearch(opts.admin, { query, scope: "official", limit });
      results = out.results;
    } else {
      if (policy.checkTool("raw_web_search") !== null) return [];
      policy.note("raw_web_search");
      const out = await runRawWebSearch({ query, limit });
      results = out.results;
      stats.raw_web_search_calls += 1;
      stats.raw_web_search_results += out.results.length;
      for (const r of out.results) {
        if (r.domain && !stats.raw_web_search_domains.includes(r.domain)) {
          stats.raw_web_search_domains.push(r.domain);
        }
      }
    }
    for (const r of results) {
      discovered.set(r.result_id, r);
      registerCandidateProvenance(r.url, scope === "official" ? "search_first" : "retrieved");
    }
    return results;
  };

  const checkpointToolTurn = async () => {
    if (!opts.checkpoint) return true;
    return (await opts.checkpoint(serializeAgentState({
      result: {
        memo, paused: true, trace, policy, discovered, messages, commit, ledger, stats,
        pending_coverage: pending, pending_tool_turn: toolTurn,
      },
      store: opts.store,
    }))) !== false;
  };

  // Single requests cannot reconstruct a missing provider response. Leave a
  // durable marker until the response has been saved. Composite tools have
  // their own journal and can resume the remaining independent work instead.
  const beforeCharge = async (kind: "model" | "tool") => {
    if (!opts.checkpoint) throw new Error("design_a_dispatch_not_saved");
    stats.design_a_pending_charge = kind;
    if (!await checkpointToolTurn()) throw new Error("design_a_dispatch_not_saved");
  };

  while (toolTurn || !policy.stepExhausted()) {
    if (stepsThisChunk >= chunkCap || Date.now() >= deadlineAt) {
      paused = true;
      break;
    }
    stepsThisChunk += 1;
    const submissionOnly = !!opts.answerCorrection && stepsThisChunk >= chunkCap;
    let res: Awaited<ReturnType<typeof chat>>;
    let modelMs: number;
    let contextChars: number;
    if (toolTurn) {
      setRuntimeDiagnosticStep(policy.steps);
      // No compaction, rolling-state insertion, new model call, or extra step
      // while an accepted tool turn is incomplete. IDs are scoped to this turn.
      try {
        res = {
          ok: true, http_status: 200, terminal: false, content: "", finish_reason: "tool_calls",
          tool_calls: pendingToolCalls(messages, toolTurn, opts.intake.run_id, policy.steps, compact, designA),
          prompt_tokens: toolTurn.prompt_tokens, completion_tokens: toolTurn.completion_tokens,
        };
      } catch {
        error = "invalid_pending_tool_turn";
        break;
      }
      modelMs = toolTurn.model_ms;
      contextChars = toolTurn.context_chars;
    } else {
      policy.steps += 1;
      setRuntimeDiagnosticStep(policy.steps);

      // ── Context discipline ────────────────────────────────────────────────
      // Stale tool payloads are replaced by their digests and a single rolling
      // research-state message carries what the next decision needs. The full
      // bodies never left the evidence store in the first place.
      // Opus 5.5 signatures bind the entire prior prefix. Rewriting an old
      // state/tool/text message invalidates them. Pilot stays append-only;
      // request-size overflow fails closed in the native adapter, never truncates.
      const compaction = opts.intake.agent_direct_provider?.provider === "anthropic"
        ? { messages: [...messages], compacted: 0, chars_saved: 0 }
        : compactAgentMessages(dropPriorStateMessages(messages), compact);
      if (compaction.compacted) {
        stats.context_compactions += compaction.compacted;
        stats.context_chars_saved += compaction.chars_saved;
      }
      const memory = d7 ? projectD7History(compaction.messages, opts.store) : undefined;
      const history = memory ?? (compact ? projectD5History(compaction.messages, opts.store) : null);
      if (memory) stats.d7_history_chars = (stats.d7_history_chars ?? 0) + memory.d7Saved;
      if (history) {
        stats.d5_archived_chars = (stats.d5_archived_chars ?? 0) + history.saved - (memory?.d7Saved ?? 0);
        stats.d5_catalog_turns = (stats.d5_catalog_turns ?? 0) + 1;
      }
      const stateMessage = buildResearchStateMessage({
        d5Catalog,
        intake: opts.intake,
        store: opts.store,
        ledger,
        policy,
        directive: commit.nextDirective,
        correctionResearchTurns: opts.answerCorrection ? chunkCap - stepsThisChunk : undefined,
        ...(opts.intake.agent_direct_provider?.provider !== "anthropic" ? {
          visibleMessages: history?.wire ?? compaction.messages,
          onSavings: (chars: number) => {
            stats.context_chars_saved += chars;
            stats.duplicate_context_chars_saved += chars;
          },
        } : {}),
      });
      commit.nextDirective = undefined;
      stats.evidence_context_chars_last_turn = stateMessage.length;
      messages.length = 0;
      messages.push(...compaction.messages, { role: "user", content: stateMessage });

      // Research capacity is reserved: once the research phase closes, the memo
      // tool is the ONLY tool the agent can still call.
      const forceMemo = policy.researchExhausted() || submissionOnly;
      // Native routes replay full valid reasoning/tool history (no blind trimming).
      if (replayReasoning && !opts.intake.agent_direct_provider && opts.intake.agent_transport !== "openai_direct") {
        const { dropped_items } = enforceReplayBudget(messages);
        if (dropped_items) stats.reasoning_items_dropped = (stats.reasoning_items_dropped ?? 0) + dropped_items;
      }
      if (forceMemo && opts.intake.agent_direct_provider?.provider === "anthropic") {
        messages.push({ role: "user", content: pending?.confirmable
          ? `Research is closed. Call ${memoTool.name}, or confirm_existing_memo alone if the existing reflection permits it. Do not call research tools.`
          : `Research is closed. Call ${memoTool.name} now with the complete structured memo. Do not call another tool.` });
      }
      // Replay-budget enforcement can replace assistant messages. Project only
      // tool results onto that final sequence, without mutating the checkpoint.
      const context = history ? messages.map((m, i) => m.role === "tool" ? history.wire[i] : m) : messages;
      const projection = efficient ? compactD4Readings(context, opts.store) : null;
      if (projection?.saved) {
        stats.d4_read_chars_saved = (stats.d4_read_chars_saved ?? 0) + projection.saved;
      }
      const requestMessages = projection?.wire ?? messages;
      contextChars = requestMessages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
      if (designA) await beforeCharge("model");
      const modelStarted = Date.now();
      res = await chat({
        model: opts.model,
        ...(opts.intake.agent_direct_provider ? {
          directProvider: opts.intake.agent_direct_provider,
          allowedToolNames: forceMemo ? (pending?.confirmable ? [memoTool.name, CONFIRM_MEMO_TOOL_NAME] : [memoTool.name])
            : toolSpecs.filter(t => askUserAllowed || t.name !== ASK_USER_TOOL.name).map(t => t.name),
          beforeDirectDispatch: opts.checkpoint ? checkpointToolTurn : undefined,
        } : {}),
        ...(opts.intake.agent_transport === "openai_direct" ? {
          ordinaryTransport: "openai_direct" as const,
          runId: opts.intake.run_id,
          allowedToolNames: forceMemo ? (pending?.confirmable ? [memoTool.name, CONFIRM_MEMO_TOOL_NAME] : [memoTool.name])
            : toolSpecs.filter(t => askUserAllowed || t.name !== ASK_USER_TOOL.name).map(t => t.name),
          beforeDirectDispatch: opts.checkpoint ? checkpointToolTurn : undefined,
        } : {}),
        messages: requestMessages,
        // Same tools array every turn (stable cache prefix); forcing is by toolChoice.
        tools: toolSpecs,
        // A pending confirmable reflection widens the forced choice to memo OR
        // confirm (validated below); it never forces confirmation.
        toolChoice: forceMemo
          ? (pending?.confirmable ? "required" : { name: memoTool.name })
          : "auto",
        usage: opts.usage,
        costStage: "v2_research_agent",
        ...(replayReasoning ? { replayReasoning: true } : {}),
        ...(opts.intake.agent_reasoning_effort !== undefined ? { reasoningEffort: opts.intake.agent_reasoning_effort } : {}),
      });
      if (designA) delete stats.design_a_pending_charge;
      modelMs = Date.now() - modelStarted;
      stats.reasoning_items_forwarded = (stats.reasoning_items_forwarded ?? 0) + (res.reasoning_items_forwarded ?? 0);
      stats.reasoning_items_captured = (stats.reasoning_items_captured ?? 0) + (res.reasoning_items?.length ?? 0);
      if (res.replay_fallback) stats.reasoning_replay_fallback_turns = (stats.reasoning_replay_fallback_turns ?? 0) + 1;
      const reasoningField = {
        ...((res.reasoning_items?.length || opts.intake.agent_direct_provider?.provider === "openai" ||
          opts.intake.agent_transport === "openai_direct")
          ? { reasoning_items: res.reasoning_items ?? [], replay_seq: res.replay_seq } : {}),
        ...(res.native_replay ? { native_replay: res.native_replay } : {}),
      };
      timer.add("agent_model", modelMs);
      await opts.heartbeat?.();
      if (!res.ok) {
        error = `agent_model_error_${res.http_status}: ${res.error ?? ""}`.slice(0, 300);
        // Evaluation failures must not be hidden by a repair retaining its old memo.
        if (opts.intake.agent_direct_provider) {
          opts.usage.direct_provider_failed = true;
          await checkpointToolTurn();
          throw new Error(`direct_provider_experiment_failed:${res.error ?? "model_error"}`);
        }
        if (opts.intake.agent_transport === "openai_direct") {
          // No resend, no gateway fallback. Refund only when proven not sent.
          const definitive = ordinaryFailureIsDefinitive(opts.usage, res);
          // An optional correction refused *before* dispatch may retain the
          // verified answer. Never suppress a ledger, transport or replay error.
          if (opts.answerCorrection && definitive && [
            "ordinary_spend_run_cap", "ordinary_spend_day_cap", "ordinary_attempt_limit",
            "ordinary_request_limit", "ordinary_input_count_limit",
          ].includes(res.error ?? "")) {
            error = "correction_budget_denied";
            break;
          }
          opts.usage.ordinary_direct_failed = true;
          await checkpointToolTurn();
          throw new Error(`ordinary_direct_failed:${definitive ? "definitive" : "uncertain"}:${res.error ?? "model_error"}`);
        }
        if (opts.intake.agent_reasoning_effort === "max") {
          throw new Error(res.error === "reasoning_effort_mismatch"
            ? "max_reasoning_experiment_failed:reasoning_effort_mismatch"
            : `max_reasoning_experiment_failed:http_${res.http_status}`);
        }
        break;
      }
      if (!res.tool_calls.length) {
        // No tool call: nudge once towards the memo, then stop.
        messages.push({ role: "assistant", content: res.content, ...reasoningField });
        messages.push({
          role: "user",
          content: "סיים כעת: קרא ל-submit_research_memo עם התזכיר המובנה.",
        });
        timer.noteTurn({
          turn: policy.steps,
          chunk: opts.chunkIndex ?? 1,
          model_ms: modelMs,
          tool_ms: 0,
          prompt_tokens: res.prompt_tokens,
          completion_tokens: res.completion_tokens,
          cumulative_prompt_tokens: opts.usage.prompt_tokens,
          context_chars: contextChars,
          action: "no_tool_nudge",
          added_evidence: false,
          no_op: true,
        });
        if (trace.some((t) => t.tool === "no_tool_nudge")) {
          error = "agent_did_not_submit_memo";
          break;
        }
        trace.push({ step: policy.steps, tool: "no_tool_nudge", input: {}, summary: "no tool call" });
        if (opts.intake.agent_direct_provider && !await checkpointToolTurn()) { paused = true; break; }
        continue;
      }

      // Validate IDs before any early branch can append ambiguous results.
      if (new Set(res.tool_calls.map((c) => c.id)).size !== res.tool_calls.length) {
        error = "invalid_pending_tool_turn";
        break;
      }
      if (
        forceMemo &&
        !forcedTurnCallsValid(res.tool_calls, memoTool.name, !!pending?.confirmable)
      ) {
        error = "agent_forced_memo_violation";
        break;
      }

      messages.push({
        role: "assistant",
        content: res.content ?? "",
        tool_calls: res.tool_calls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: c.arguments },
        })),
        ...reasoningField,
      });

      // A confirmation must be the sole call of its turn: refuse every call of a
      // mixed/duplicate turn before any sibling side effect runs.
      if (res.tool_calls.length > 1 && res.tool_calls.some((c) => c.name === CONFIRM_MEMO_TOOL_NAME)) {
        stats.memo_coverage_confirm_rejected = (stats.memo_coverage_confirm_rejected ?? 0) + 1;
        for (const call of res.tool_calls) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify({ error: "confirm_must_be_sole_call", executed: false }),
          });
        }
        trace.push({ step: policy.steps, tool: CONFIRM_MEMO_TOOL_NAME, input: {}, summary: "rejected_mixed" });
        if (opts.intake.agent_direct_provider && !await checkpointToolTurn()) { paused = true; break; }
        continue;
      }

      toolTurn = {
        run_id: opts.intake.run_id, step: policy.steps, assistant_index: messages.length - 1,
        readable_before: opts.store.readable().length,
        quotes_before: opts.store.quoteRevision,
        units_before: reviewedUnits(opts.intake),
        model_ms: modelMs, context_chars: contextChars,
        prompt_tokens: res.prompt_tokens, completion_tokens: res.completion_tokens,
        tool_ms: 0, turn_action: "", turn_no_op: false,
      };
      // Duplicate call IDs within one turn cannot be acknowledged unambiguously.
      // Reject before any side effect; IDs reused in a later turn remain valid.
      try { pendingToolCalls(messages, toolTurn, opts.intake.run_id, policy.steps); }
      catch { error = "invalid_pending_tool_turn"; break; }
      if (!await checkpointToolTurn()) { paused = true; break; }
    }

    const batch = messages[toolTurn.assistant_index].tool_calls ?? [];
    const hasDocReads = batch.some(c => DOCUMENT_TOOL_SPECS.some(t => t.name === c.function.name));
    // Never mark a range read when compaction would remove its text before
    // the next model turn. No memo may depend on a sibling's unread output.
    const invalidDocumentBatch = hasDocReads && (batch.length > CONTEXT.KEEP_RECENT_TOOL_MESSAGES ||
      batch.some(c => c.function.name === memoTool.name || c.function.name === ASK_USER_TOOL.name));
    if (toolTurn.parallel_search && invalidDocumentBatch) { error = "invalid_pending_tool_turn"; break; }
    const readableBefore = toolTurn.readable_before;
    let toolMs = toolTurn.tool_ms;
    let turnAction = toolTurn.turn_action;
    let turnNoOp = toolTurn.turn_no_op;

    // Compact pilots may overlap adjacent searches within a larger turn. Never skip
    // across another tool. Settle and save both results in request order
    // before considering the next pair against the updated budget/cache.
    let nextSearch: SearchToolOutput | undefined;
    for (const [index, call] of res.tool_calls.entries()) {
      if (paused) break;
      let paired = nextSearch;
      nextSearch = undefined;
      const next = res.tool_calls[index + 1];
      if (!paired && (batch.length === 2 || compact) && !invalidDocumentBatch && !awaitingUser &&
          call.name === "search" && next?.name === "search") {
        const interrupted = !!toolTurn.parallel_search;
        const pair = await parallelSearchPair({
          calls: [call, next], turn: toolTurn, intake: opts.intake, admin: opts.admin,
          policy, discovered, declared, caseLawRequested, deadlineAt, save: checkpointToolTurn,
          onStart: () => opts.onActivity?.("searching"),
        });
        if (pair.pause) { paused = true; break; }
        if (pair.outputs) {
          paired = pair.outputs.get(call.id);
          nextSearch = pair.outputs.get(next.id);
          if (!paired || !nextSearch) throw new Error("invalid_pending_tool_turn");
          toolMs += pair.ms;
          timer.add("search", pair.ms);
          if (interrupted) stats.interrupted_search_pairs++;
          else if (paired.reused || nextSearch.reused) stats.merged_search_pairs++;
          else stats.overlapping_search_pairs++;
        }
      }
      const pairFirst = !!nextSearch;
      // A model call (or preceding sibling) can consume the remaining chunk.
      // Keep the original call unanswered in the checkpoint, not a fake source
      // failure. The next chunk executes it before asking the model anything.
      if (!paired && Date.now() >= deadlineAt && !awaitingUser) {
        paused = true;
        await checkpointToolTurn();
        break;
      }
      const messageCountBeforeCall = messages.length;
      try {
        let args = parseJsonLoose<Record<string, unknown>>(call.arguments) ?? {};
        turnAction = turnAction || call.name;
        // Every tool call needs a result message; once the run is parked for
        // the user, sibling calls of the same turn are skipped, not executed.
        if (awaitingUser) {
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ skipped: "awaiting_user" }) });
          continue;
        }
        if (invalidDocumentBatch) {
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({
            executed: false, error: "invalid_document_batch",
            advice: "עד ארבע קריאות בתור מסמך. הגש תזכיר או שאלה בנפרד.",
          }) });
          continue;
        }
        const bundle = d7 ? splitD7Pins(call.name, args) : undefined;
        if (bundle) args = bundle.args;
        const turnRead = turnReads && call.name === "fetch" && args.same_turn_result !== undefined;
        if (turnRead) {
          const local = resolveTurnRead(args, messages, toolTurn.assistant_index, discovered, opts.store);
          if (!local) {
            stats.d6_unresolved_reads = (stats.d6_unresolved_reads ?? 0) + 1;
            trace.push({ step: policy.steps, tool: "fetch", input: {}, summary: "unresolved_turn_read" });
            messages.push({ role: "tool", tool_call_id: call.id,
              content: JSON.stringify({ error: "unresolved_turn_read", executed: false }) });
            continue;
          }
          args = local;
        }
        const localQuery = privateCorpusQuery(opts.intake, call.name, args, discovered);
        if (localQuery) args.query = localQuery;
        const blockedByPlan = !declared.has(call.name) ? "tool_outside_plan" :
          checkResearchAction(opts.intake, call.name, args, discovered, opts.store);
        if (blockedByPlan) {
          // Don't persist untrusted document/query text in diagnostic traces.
          trace.push({ step: policy.steps, tool: call.name, input: {}, summary: blockedByPlan });
          messages.push({
            role: "tool", tool_call_id: call.id,
            content: JSON.stringify({
              error: blockedByPlan, executed: false,
              advice: corpusOnly
                ? 'חפש רק באמצעות search({scope:"corpus",query}). קרא רק עם result_id מתוצאת המאגר או source_id של מקור מקומי שנקרא. אין גישה לאינטרנט.'
                : !canDiscover
                ? "השתמש במסמכים בלבד. אם חסר מקור ציין זאת במפורש."
                : "השתמש במונחי דין כלליים בלבד כגון הפרת חוזה, תנאי מקפח או הודעה מוקדמת, ללא פרטי צדדים. לקריאה השתמש במזהה תוצאה, בלי כתובת או סינון דומיין.",
            }),
          });
          continue;
        }
        if (DOCUMENT_TOOL_SPECS.some(t => t.name === call.name)) {
          opts.onActivity?.("reading");
          const started = Date.now();
          const output = runDocumentTool(call.name, args, opts.intake, opts.store);
          // The reader bounds excerpts itself. Slicing JSON would both corrupt
          // the output and mark text as covered without delivering it.
          const content = JSON.stringify(output);
          toolMs += Date.now() - started;
          stats.largest_tool_response_chars = Math.max(stats.largest_tool_response_chars, content.length);
          const summary = "error" in output ? "document_read_error" : "document_read";
          const source_id = typeof args.source_id === "string" && /^S\d+$/.test(args.source_id) ? args.source_id : undefined;
          trace.push({ step: policy.steps, tool: call.name, input: { source_id }, summary });
          messages.push({ role: "tool", tool_call_id: call.id, content,
            digest: JSON.stringify({ tool: call.name, source_id, summary }) });
          await opts.heartbeat?.();
          continue;
        }
        if (call.name === "ask_user") {
          const ask = askUserAllowed ? parseAskUserArgs(args) : null;
          if (!ask) {
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({ error: askUserAllowed ? "question_required" : "ask_user_unavailable" }),
            });
            continue;
          }
          stats.ask_user_calls = (stats.ask_user_calls ?? 0) + 1;
          awaitingUser = ask;
          trace.push({ step: policy.steps, tool: "ask_user", input: ask as unknown as Record<string, unknown>, summary: "awaiting_user" });
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify({ status: "awaiting_user", note: "תשובת המשתמש תגיע בהודעה הבאה." }),
          });
          continue;
        }
        if (call.name === CONFIRM_MEMO_TOOL_NAME) {
          const chk = checkConfirm({
            pending,
            args: parseJsonLoose<unknown>(call.arguments),
            run_id: opts.intake.run_id,
            fingerprint: currentFingerprint(),
          });
          if (chk.ok === false) {
            if (chk.invalidate && pending) pending.confirmable = false;
            stats.memo_coverage_confirm_rejected = (stats.memo_coverage_confirm_rejected ?? 0) + 1;
            trace.push({ step: policy.steps, tool: CONFIRM_MEMO_TOOL_NAME, input: {}, summary: `rejected_${chk.reason}` });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({
                error: chk.reason,
                advice: "הגש את התזכיר המלא ב-submit_research_memo.",
              }),
            });
            continue;
          }
          // Same accepted-memo path as a full resubmission; verification and
          // every downstream gate run unchanged on this exact candidate.
          stats.memo_coverage_confirmed_existing = (stats.memo_coverage_confirmed_existing ?? 0) + 1;
          if (coverageBefore) {
            noteCoverageOutcome(stats, {
              before: coverageBefore,
              after: chk.memo,
              readAtCheck: coverageReadIds,
              researchCallsAfterCheck: researchToolCallsMade() - coverageToolCallsAtCheck,
            });
            coverageBefore = null;
          }
          pending = null;
          memo = chk.memo;
          trace.push({
            step: policy.steps,
            tool: CONFIRM_MEMO_TOOL_NAME,
            input: {},
            summary: `claims=${memo.claims.length}`,
          });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ received: true }) });
          break;
        }
        if (call.name === MEMO_TOOL.name) {
          // Any full submission supersedes a held candidate.
          if (pending) pending.confirmable = false;
          // Durable quote references are resolved against the evidence store
          // BEFORE anything else looks at the memo: a quote_id becomes the exact
          // stored text, an unknown or foreign id is refused, and verification
          // then runs on ordinary verbatim spans, unchanged.
          const expanded = designA ? expandDesignASubmission(args, opts.store, opts.intake.question) : args;
          const resolved = resolveMemoQuoteRefs(!expanded ? null :
            independent ? independentMemo(expanded, designA) : normalizeMemo(expanded), opts.store);
          const candidateMemo = resolved.memo;
          stats.quote_ids_referenced_in_memo += resolved.stats.quote_ids_referenced_in_memo;
          stats.memo_evidence_resolved_from_quote_id +=
            resolved.stats.memo_evidence_resolved_from_quote_id;
          stats.invalid_quote_id += resolved.stats.invalid_quote_id;
          stats.quote_source_mismatch += resolved.stats.quote_source_mismatch;
          stats.memo_evidence_dropped_unresolvable +=
            resolved.stats.memo_evidence_dropped_unresolvable;
          if (designA) {
            if (!candidateMemo || resolved.stats.invalid_quote_id || resolved.stats.quote_source_mismatch ||
                resolved.stats.memo_evidence_dropped_unresolvable) {
              trace.push({ step: policy.steps, tool: call.name, input: {}, summary: "invalid_evidence_binding" });
              messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({
                error: "invalid_evidence_binding", received: false,
                advice: "בדוק את מזהי הקטעים והטענות, ציטוטי השאלה והקישורים. ביישום או בריבוי כללים נדרשת טענה נפרדת לכל כלל.",
              }) });
              continue;
            }
            stats.design_a_compact = Array.isArray(args.answer_blocks)
              ? args.answer_blocks.filter(b => b.bindings?.length === 1 && b.bindings[0].proposition === undefined).length : 0;
          }
          stats.quotes_available_at_memo = opts.store.servedQuotes().length;
          {
            const memoed = memoedSourceIds(candidateMemo);
            stats.sources_with_quotes_not_memoed = new Set(
              opts.store.servedQuotes().map((q) => q.source_id).filter((id) => !memoed.has(id)),
            ).size;
          }

          // One bounded pre-memo acquisition check per run: a CORE claim names
          // an authority that was opened, never acquired, and still has an
          // untried concrete path. If that attempt produces new evidence, the
          // memo is handed back ONCE so it can take the new body into account.
          const gateKey = !autonomous && !ledger.memoGateUsed() && candidateMemo?.claims.length
            ? pickMemoAcquisitionTarget(ledger, candidateMemo.claims)
            : null;
          if (gateKey && !submissionOnly && canAcquire()) {
            ledger.markMemoGateUsed();
            stats.authority_memo_gate_used += 1;
            const acq = await runAcquireAuthority(gateKey, {
              store: opts.store,
              discovered,
              ledger,
              admin: opts.admin,
              canFetch: canAcquire,
              fetchImpl: boundedFetch,
              noteFetch: () => policy.note("fetch"),
              stats,
              recoverySearch,
              maxAttempts: 1,
            });
            if (acq.status === "acquired") {
              trace.push({
                step: policy.steps,
                tool: "memo_acquisition_gate",
                input: { authority_key: gateKey },
                summary: `acquired ${acq.source_id}`,
              });
              messages.push({
                role: "tool",
                tool_call_id: call.id,
                content: JSON.stringify({
                  memo_not_accepted_yet: true,
                  acquired_authority: gateKey,
                  source_id: acq.source_id,
                  exact_source_text: acq.exact_source_text,
                  instruction:
                    `לפני קבלת התזכיר הושג גוף אמיתי עבור ${gateKey} (${acq.source_id}). קרא ממנו ממוקד ב-fetch({source_id, query}) אם צריך, עדכן את הטענות והראיות בהתאם, והגש את התזכיר שוב. זו בדיקה חד-פעמית.`,
                }),
                digest: JSON.stringify({ tool: "memo_acquisition_gate", summary: `acquired ${gateKey}` }),
              });
              continue;
            }
          }
          // One bounded pre-memo coverage reflection per run
          // (agent_owned_coverage_check_v1). No quota, no forced source use:
          // the agent alone decides whether a requested dimension is missing.
          if (
            !independent && !opts.answerCorrection && shouldRunCoverageCheck({
              memo: candidateMemo,
              readable: opts.store.readable(),
              alreadyUsed: stats.memo_coverage_check_triggered > 0,
              submissionCapacityLeft: !policy.stepExhausted(),
            })
          ) {
            const readable = opts.store.readable();
            const unused = unusedReadSources(candidateMemo, readable);
            runtimeDiagnostic("coverage_reflection", { readable_count: readable.length, unused_count: unused.length });
            stats.memo_coverage_check_triggered += 1;
            stats.memo_coverage_unused_read_sources = unused.length;
            coverageBefore = candidateMemo;
            coverageReadIds = new Set(readable.map((s) => s.source_id));
            coverageToolCallsAtCheck = researchToolCallsMade();
            pending = createPendingCoverage({
              run_id: opts.intake.run_id,
              memo: candidateMemo!,
              read_ids: [...coverageReadIds],
              research_calls_at_check: coverageToolCallsAtCheck,
              fingerprint: currentFingerprint(),
            });
            trace.push({
              step: policy.steps,
              tool: "memo_coverage_check",
              input: {},
              summary: `unused_read_sources=${unused.length}`,
            });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({
                memo_not_accepted_yet: true,
                judgment_review: judgmentReminder(opts.store, candidateMemo, !policy.researchExhausted()),
                coverage_reflection: buildCoverageReflection({
                  question: opts.intake.question,
                  researchBudgetLeft: !policy.researchExhausted(),
                }),
                // Availability only — never a quota and never a conclusion.
                available_unused_sources: buildUnusedSourceSummary(
                  unused.map((s) => ({
                    source_id: s.source_id,
                    title: s.bibliographic?.title ?? s.title,
                    quote_count: opts.store.servedQuotes(s.source_id).length,
                  })),
                ),
                confirm_existing_memo: {
                  handle: pending.handle,
                  note:
                    "אם לאחר הבדיקה התזכיר נשאר ללא שינוי, אפשר לקרוא ל-confirm_existing_memo עם handle זה (לבד, ללא קריאות אחרות) במקום להגישו שוב. אפשר גם להגיש תזכיר מתוקן או להמשיך במחקר; כל שינוי במחקר מבטל את ה-handle.",
                },
              }),
              // The handle survives compaction so a confirmation stays possible.
              digest: JSON.stringify({ tool: "memo_coverage_check", confirm_existing_memo: { handle: pending.handle } }),
            });

            continue;
          }
          let acceptedMemo = candidateMemo;
          if (coverageBefore) {
            /**
             * The reflection must never cost the run an answer it already had.
             * If the resubmitted memo carries no claims at all while the
             * pre-check memo did, the pre-check memo stands. This is a safety
             * fallback, not a quota: any non-empty resubmission is accepted as
             * the agent wrote it, including one with fewer claims.
             */
            if (!acceptedMemo?.claims.length && coverageBefore.claims.length) {
              acceptedMemo = {
                ...coverageBefore,
                // Retain useful claims, but never erase gaps admitted during the check.
                research_complete: coverageBefore.research_complete && acceptedMemo?.research_complete === true,
                unresolved_questions: [...new Set([
                  ...coverageBefore.unresolved_questions,
                  ...(acceptedMemo?.unresolved_questions ?? []),
                ])],
              };
              stats.memo_coverage_reverted_to_pre_check += 1;
            }
            noteCoverageOutcome(stats, {
              before: coverageBefore,
              after: acceptedMemo,
              readAtCheck: coverageReadIds,
              researchCallsAfterCheck: researchToolCallsMade() - coverageToolCallsAtCheck,
            });
            coverageBefore = null;
          }
          pending = null;
          memo = acceptedMemo;
          trace.push({
            step: policy.steps,
            tool: "submit_research_memo",
            input: {},
            summary: `claims=${memo?.claims.length ?? 0}`,
          });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ received: true }) });
          break;
        }


        const scope = typeof args.scope === "string" ? args.scope as SearchScope : undefined;
        const policyBlock = paired ? null : policy.checkTool(call.name, scope);
        // A targeted excerpt is local work. Only the fetch-count ceiling is
        // waived; research/step limits, repetition and HTTP reservations remain.
        const cachedRead = call.name === "fetch" &&
          isStoredTextRead(args, opts.store.get(String(args.source_id ?? "")));
        const blocked = cachedRead && policyBlock?.startsWith("budget_exhausted:fetch ")
          ? null : policyBlock;
        if (blocked) {
          trace.push({ step: policy.steps, tool: call.name, input: privateInputs ? {} : args, summary: blocked });
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(autonomous ? { error: blocked, executed: false } :
              { error: blocked, advice: "סיים והגש תזכיר עם מה שכבר אומת." }),
            digest: JSON.stringify({ error: blocked }),
          });
          continue;
        }

        if (designA && call.name === DESIGN_A_TOOL.name) {
          toolTurn.tool_ms = toolMs;
          toolTurn.turn_action = turnAction;
          const metrics = stats.design_a ??= newPlanMetrics();
          const searchMs = metrics.search_ms;
          const readMs = metrics.read_ms;
          const payload = await executePlan({
            intake: opts.intake, call, turn: toolTurn, policy, store: opts.store, ledger, discovered,
            admin: opts.admin, deadlineAt, save: checkpointToolTurn, active: kind => opts.onActivity?.(kind),
            metrics,
          });
          timer.add("search", metrics.search_ms - searchMs);
          timer.add("fetch", metrics.read_ms - readMs);
          toolMs = toolTurn.tool_ms;
          if (!payload) { paused = true; break; }
          const content = JSON.stringify(payload);
          const summary = Array.isArray(payload.branches) ? `branches=${payload.branches.length}` : "invalid_or_disallowed_plan";
          stats.largest_tool_response_chars = Math.max(stats.largest_tool_response_chars, content.length);
          trace.push({ step: policy.steps, tool: call.name, input: {}, summary });
          messages.push({ role: "tool", tool_call_id: call.id, content,
            digest: JSON.stringify({ tool: call.name, summary }) });
          await opts.heartbeat?.();
          continue;
        }

        if (autonomous && call.name === PIN_QUOTES.name) {
          const ok = Object.keys(args).length === 1 && opts.store.pinQuotes(args.quote_ids);
          const ids = opts.store.pinnedQuoteIds();
          if (ok) stats.pin_updates = (stats.pin_updates ?? 0) + 1;
          const summary = ok ? `pinned=${ids.length}` : "invalid_quote_selection";
          trace.push({ step: policy.steps, tool: call.name, input: {}, summary });
          messages.push({ role: "tool", tool_call_id: call.id,
            content: JSON.stringify({ ok, pinned: ids, ...(!ok ? { error: summary } : {}) }) });
          continue;
        }
        // No local effects for a denied call or an unresolved same-turn handle.
        // The selection is independent of whether the requested research succeeds.
        const kept = bundle?.selection === undefined ? undefined
          : applyD7Pins(opts.store, bundle.selection, toolTurn.quotes_before);
        const callKey = toolCallKey(call.name, args);
        let repeatWarning: string | null = null;
        let repeatCount = commit.repeatCount(callKey);
        const noteToolRepetition = (newContent = false) => {
          repeatWarning = commit.noteToolKey(callKey, newContent);
          if (repeatWarning) stats.repeated_tool_calls_prevented += 1;
          repeatCount = commit.repeatCount(callKey);
        };
        if (call.name !== "fetch" && call.name !== "search") noteToolRepetition();

        if (designA && !paired && (["search", "raw_web_search", "lookup_authority", "acquire_authority"].includes(call.name) ||
            (call.name === "fetch" && args.recover_same_work === true))) {
          await beforeCharge("tool");
        }
        let payload: Record<string, unknown>;
        let summary = "";
        const toolStarted = Date.now();
        if (call.name === "search") {
          if (!paired) opts.onActivity?.("searching");
          const { requested, prioritizeCases, input, israeliCaseDiscovery } =
            agentSearchRequest(opts.intake, args, caseLawRequested, policy.search_calls.web);
          const out = paired ?? await runSearch(opts.admin, input, {
            corpusOnly, known: discovered, israeliCaseDiscovery,
          });
          if (out.reused) stats.direct_search_cache_hits++;
          else if (!paired) policy.note("search", scope ?? "web");
          if (prioritizeCases) rankCandidates(out.results, String(args.query ?? ""));
          out.results = out.results.slice(0, requested);
          // The same words can yield fresh candidates when the first
          // court-only pass is followed by a wider search.
          const priorCandidates = [...discovered.values()];
          noteToolRepetition(out.results.some(r =>
            (r.local_document_id || r.url) && !priorCandidates.some(prev =>
              r.local_document_id ? prev.local_document_id === r.local_document_id : prev.url === r.url)));
          for (const r of out.results) {
            discovered.set(r.result_id, r);
            // Provenance only — the relay gate still decides eligibility.
            registerCandidateProvenance(r.url, scope === "official" ? "search_first" : "retrieved");
          }
          const att = attachDiscoveryResults(ledger, out.results, {
            forAuthority: typeof args.for_authority === "string" ? args.for_authority : undefined,
            stats,
          });
          payload = compactSearchOutput(out) as unknown as Record<string, unknown>;
          if (localQuery) payload.local_terms_only = true;
          if (prioritizeCases && out.results.length) {
            payload.read_guidance = "ודא התאמה לסוגיה ולא רק לסוג המקור. פתח פסק דין רלוונטי עם result_id, ואם הראשון אינו עונה על הצורך נסה מועמד שונה לפני סיום.";
          }
          if (out.reused) payload.deduped_query = true;
          if (att.attached) payload.attached_to_targets = att.targets;
          if (att.unknown_target) payload.unknown_authority_key = att.unknown_target;

          summary = `scope=${out.scope} results=${out.results.length}${out.error ? ` error=${out.error}` : ""}`;
          if (!paired) timer.add("search", Date.now() - toolStarted);
        } else if (call.name === "raw_web_search") {
          opts.onActivity?.("searching");
          const rawInput = {
            query: String(args.query ?? ""),
            limit: typeof args.limit === "number" ? args.limit : undefined,
            domain_filter: Array.isArray(args.domain_filter)
              ? args.domain_filter.map((d) => String(d))
              : undefined,
          };
          const key = rawQueryKey(rawInput);
          // Per-run dedupe: an identical raw query is answered from the
          // candidates it already produced, and costs no budget.
          const prior = [...discovered.values()].filter((r) => r.query_key === key);
          if (prior.length) {
            stats.raw_web_search_deduped_queries += 1;
            payload = {
              deduped_query: true,
              results: prior.map((r) => ({
                result_id: r.result_id,
                title: r.title.slice(0, 160),
                url: r.url,
                snippet: r.snippet?.slice(0, 220),
                domain: r.domain,
              })),
              instruction:
                "שאילתה זהה כבר בוצעה בריצה זו. אלה אותן תוצאות — בחר מהן מועמד ל-fetch או נסח שאילתה שונה מהותית.",
            };
            summary = `raw_web_search_deduped results=${prior.length}`;
            timer.add("search", Date.now() - toolStarted);
          } else {
            policy.note("raw_web_search");
            const out = await runRawWebSearch(rawInput);
            rankCandidates(out.results, rawInput.query);
            for (const r of out.results) {
              discovered.set(r.result_id, r);
              registerCandidateProvenance(r.url, "retrieved");
              if (r.domain && !stats.raw_web_search_domains.includes(r.domain)) {
                stats.raw_web_search_domains.push(r.domain);
              }
            }
            stats.raw_web_search_calls += 1;
            stats.raw_web_search_results += out.results.length;
            const attRaw = attachDiscoveryResults(ledger, out.results, {
              forAuthority: typeof args.for_authority === "string" ? args.for_authority : undefined,
              stats,
            });
            payload = {
              error: out.error,
              results: out.results.map((r) => ({
                result_id: r.result_id,
                title: r.title.slice(0, 160),
                url: r.url,
                snippet: r.snippet?.slice(0, 220),
                domain: r.domain,
                date: r.published_date,
                possible_docket: r.possible_docket,
              })),
              attached_to_targets: attRaw.attached ? attRaw.targets : undefined,
              unknown_authority_key: attRaw.unknown_target,
              note:
                "תוצאות חיפוש גולמיות בלבד. אינן ראיה: יש להביא את גוף המסמך ב-fetch לפני כל שימוש.",
            };

            summary = `raw_web results=${out.results.length}${out.error ? ` error=${out.error}` : ""}`;
            timer.add("search", Date.now() - toolStarted);
          }
        } else if (call.name === "lookup_authority") {
          opts.onActivity?.("searching");
          const lookupInput = {
            kind: args.kind === "statute" ? "statute" as const : "case" as const,
            docket: typeof args.docket === "string" ? args.docket : undefined,
            title_hint: typeof args.title_hint === "string" ? args.title_hint : undefined,
            statute: typeof args.statute === "string" ? args.statute : undefined,
            section: typeof args.section === "string" ? args.section : undefined,
          };
          // The agent may explicitly drop a target it no longer wants. Nothing
          // else in the system can force it back onto the target list.
          if (args.drop === true) {
            const key = authorityKeyOf(
              lookupInput.kind === "case"
                ? { docket: lookupInput.docket }
                : { statute: lookupInput.statute, section: lookupInput.section },
            );
            if (key) ledger.abandonTarget(key, String(args.drop_reason ?? "agent_dropped_target"));
            payload = { dropped: key ?? null, note: "היעד הוסר מרשימת יעדי ההשגה." };
            summary = `dropped_target=${key ?? "none"}`;
            timer.add("lookup", Date.now() - toolStarted);
            if (!independent && repeatWarning) payload.repetition_warning = repeatWarning;
            trace.push({ step: policy.steps, tool: call.name, input: privateInputs ? {} : args, summary });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify(payload),
              digest: JSON.stringify({ tool: call.name, summary }),
            });
            continue;
          }
          policy.note("lookup_authority");
          const out = await runLookupAuthority(opts.admin, lookupInput);
          // Lookup candidates become first-class discovered results: fetchable
          // by result_id, carrying the authority they were found FOR.
          for (const c of out.candidates) {
            if (!c.result_id || (!c.url && !c.local_document_id)) continue;
            discovered.set(c.result_id, {
              result_id: c.result_id,
              title: c.label,
              url: c.url,
              snippet: c.note,
              origin: c.origin,
              possible_docket: c.docket,
              authority_key: c.authority_key,
              expected_identity: c.expected_identity,
              candidate_kind: c.candidate_kind,
              local_document_id: c.local_document_id,
              local_match_basis: c.local_match_basis,
            });
            // Provenance for the relay gate — registration never widens the
            // allowlist and cannot make a guessed URL relay-eligible.
            registerCandidateProvenance(c.url, "retrieved");
            stats.lookup_candidates_registered += 1;
          }
          if (out.authority_key) {
            const before = ledger.target(out.authority_key);
            ledger.openTarget(out.authority_key, {
              label: out.candidates[0]?.label,
              reopen: true,
              // The identity of the target is fixed here, server-side, from the
              // lookup input — never from anything the model says later.
              expected_identity: out.candidates.find((c) => c.expected_identity)?.expected_identity ??
                (lookupInput.kind === "case"
                  ? { docket: lookupInput.docket }
                  : { statute: lookupInput.statute, section: lookupInput.section }),
              candidates: out.candidates
                .filter((c) => c.url || c.local_document_id)
                .map((c) => ({
                  result_id: c.result_id,
                  url: c.url,
                  label: c.label,
                  candidate_kind: c.candidate_kind,
                  local_document_id: c.local_document_id,
                  origin: c.local_document_id
                    ? "local_corpus" as const
                    : c.candidate_kind === "discovery_entry"
                    ? "official_search_entry" as const
                    : "derived" as const,
                  attach_basis: "lookup_authority",
                })),
            });
            if (!before) {
              stats.acquisition_targets_opened += 1;
              stats.authority_targets_opened += 1;
            }
          }
          payload = out as unknown as Record<string, unknown>;
          summary = `candidates=${out.candidates.length} registry=${out.registry_hint ?? "none"} target=${
            out.authority_key ?? "none"
          }`;
          timer.add("lookup", Date.now() - toolStarted);
        } else if (call.name === "acquire_authority") {
          opts.onActivity?.("reading");
          const acq = await runAcquireAuthority(String(args.authority_key ?? ""), {
            store: opts.store,
            discovered,
            ledger,
            admin: opts.admin,
            canFetch: canAcquire,
            fetchImpl: boundedFetch,
            noteFetch: () => policy.note("fetch"),
            stats,
            recoverySearch,
          });
          timer.add("fetch", Date.now() - toolStarted);
          payload = acq as unknown as Record<string, unknown>;
          summary = `acquire ${acq.authority_key} → ${acq.status}${acq.source_id ? ` ${acq.source_id}` : ""}`;
          turnNoOp = acq.status !== "acquired";
        } else if (call.name === "fetch") {

          opts.onActivity?.("reading");
          const fetchTurn: PendingToolTurn = toolTurn;
          const previousAttempt = fetchTurn.public_fetch;
          let out = await runFetch(
            opts.store,
            discovered,
            {
              result_id: typeof args.result_id === "string" ? args.result_id : undefined,
              url: typeof args.url === "string" ? args.url : undefined,
              source_id: typeof args.source_id === "string" ? args.source_id : undefined,
              query: typeof args.query === "string" ? args.query : undefined,
              locator: typeof args.locator === "string" ? args.locator : undefined,
              want: typeof args.want === "string" ? args.want : undefined,
              expected_identity: (args.expected_identity ?? undefined) as
                | { docket?: string; statute?: string; section?: string }
                | undefined,
              find: Array.isArray(args.find) ? args.find.map((f) => String(f)) : undefined,
              refetch_reason: typeof args.refetch_reason === "string" ? args.refetch_reason : undefined,
            },
            ledger,
            {
              admin: opts.admin, deadlineAt, reserveHttpAttempt, reserveHttpRetry, corpusOnly,
              beforePublicFetch: opts.checkpoint
                ? () => beginPublicFetch(fetchTurn, call.id, checkpointToolTurn)
                : undefined,
            },
          );
          timer.add("fetch", Date.now() - toolStarted);
          if (out.error === "fetch_checkpoint_failed") {
            paused = true;
            break;
          }
          // The deadline can also expire inside asynchronous preflight, before
          // HTTP starts. Preserve the unanswered call in this race as well.
          if (out.http_attempts === 0 && (out.error === "fetch_deadline_exhausted" ||
            (out.error === "fetch_budget_exhausted" && Date.now() >= deadlineAt))) {
            // No network activity occurred. An ordinary handoff is not a crashed read.
            if (previousAttempt) fetchTurn.public_fetch = previousAttempt;
            else delete fetchTurn.public_fetch;
            paused = true;
            await checkpointToolTurn();
            break;
          }
          // A continuation can return another page even with identical arguments.
          const extended = (out.pdf_chars_added ?? 0) > 0;
          if (extended) fetchTurn.extended_text = true;
          noteToolRepetition(extended || (out.new_quote_count ?? 0) > 0);
          if (out.acquisition_transport === "local_corpus" && !out.already_read) {
            stats.local_corpus_acquisitions += 1;
            if (out.authority_binding_created) stats.local_corpus_bindings += 1;
          }
          // A cached / targeted read costs no fetch budget.
          if (!out.already_read && !out.fetch_budget_accounted) policy.note("fetch");
          stats.landing_document_candidates += out.landing_document_candidates ?? 0;
          stats.landing_document_attempted += out.landing_document_attempted ?? 0;

          // At most one replacement per failed read, exclusively from
          // existing server-issued results. Do not derive outbound queries
          // from private material, and do not restart the research agent.
          let alternateRead: { reason: string; recovered: boolean; result_id: string } | undefined;
          if (!autonomous && !out.ok && !out.already_read && !out.deduped && canAcquire() && !args.source_id &&
            (out.failure_class === "http_404_not_found" || out.error === "http_404")) {
            const alternate = selectReadAlternative({
              intake: opts.intake, discovered,
              failedResultId: typeof args.result_id === "string" ? args.result_id : undefined,
              failedUrl: typeof args.url === "string" ? args.url : undefined,
              expected: args.expected_identity as SearchResult["expected_identity"],
              attemptedUrls: opts.store.all().map(s => s.url),
            });
            if (alternate) {
              const started = Date.now();
              const retry = await runFetch(opts.store, discovered, {
                result_id: alternate.result_id, expected_identity: alternate.expected_identity,
              }, ledger, {
                admin: opts.admin, deadlineAt, reserveHttpAttempt, reserveHttpRetry, corpusOnly,
                beforePublicFetch: opts.checkpoint
                  ? () => beginPublicFetch(fetchTurn, call.id, checkpointToolTurn)
                  : undefined,
              });
              timer.add("fetch", Date.now() - started);
              if (retry.error === "fetch_checkpoint_failed") { paused = true; break; }
              if (!retry.already_read && !retry.fetch_budget_accounted) policy.note("fetch");
              if (retry.acquisition_transport === "local_corpus" && !retry.already_read) {
                stats.local_corpus_acquisitions++;
                if (retry.authority_binding_created) stats.local_corpus_bindings++;
              }
              const recovered = retry.ok && retry.is_actual_document === true &&
                !retry.alternative_copy_worth_trying && !retry.authority_binding_withheld;
              alternateRead = { reason: alternate.reason, recovered, result_id: alternate.result_id };
              stats.alternate_read_attempts++;
              if (recovered) {
                stats.alternate_read_successes++;
                out = retry;
              }
            }
          }
          // ── Same-work live recovery (same_work_live_recovery_v1) ───────────
          // One failed URL is not one failed source. Equivalence is decided by
          // deterministic code (isSameWork), never by the model, and a recovered
          // body goes through the ordinary fetch / document / identity /
          // verification gates with no added trust.
          // A body that arrived but is not a usable document is just as much an
          // acquisition failure as a refused request, so both are covered.
          if (
            // Secondary enrichment may use model-authored search hints.
            // Never expose this network path to an uploaded document.
            (!autonomous || args.recover_same_work === true) &&
            !alternateRead && !privateInputs && canAcquire() &&
            out.alternative_copy_worth_trying && !out.already_read &&
            typeof args.source_id !== "string"
          ) {
            let cand = typeof args.result_id === "string" ? discovered.get(args.result_id) : undefined;
            const failedUrl = (typeof args.url === "string" ? args.url : undefined) ?? cand?.url;
            // The agent may fetch a bare URL. Recover the discovery record for
            // that URL so the work still has a title / date to identify it by.
            if (!cand && failedUrl) {
              const wanted = normalizeUrlKey(failedUrl);
              for (const r of discovered.values()) {
                if (r.url && normalizeUrlKey(r.url) === wanted) { cand = r; break; }
              }
            }
            // Trusted identity of the FAILED ORIGINAL: discovery metadata + DOI in
            // the URL + sanitized landing-page bibliographic metadata already in
            // the EvidenceStore (identity only — that page stays non-evidence).
            const failedEntry = out.source_id ? opts.store.get(out.source_id) : null;
            const trustedBuild = buildTrustedWorkIdentity({
              discovery: {
                title: cand?.title ?? failedEntry?.title,
                snippet: cand?.snippet,
                url: failedUrl,
                published_date: cand?.published_date,
              },
              stored_bibliographic: failedEntry?.bibliographic,
            });
            const discoveryIdentity = trustedBuild.identity;
            for (const [list, vals] of [
              [stats.same_work_original_fields_before, trustedBuild.fields_before],
              [stats.same_work_original_fields_after, trustedBuild.fields_after],
              [stats.same_work_original_field_provenance, Object.entries(trustedBuild.provenance).map(([f, b]) => `${f}:${b}`)],
            ] as const) for (const v of vals) if (!(list as string[]).includes(v)) (list as string[]).push(v);
            // decorated_title_normalization_v1 — diagnostic only.
            if (trustedBuild.author_from_title) stats.same_work_original_author_from_title += 1;
            if (
              trustedBuild.raw_title && trustedBuild.normalized_title &&
              trustedBuild.raw_title !== trustedBuild.normalized_title
            ) {
              if (stats.same_work_original_title_raw.length < 20) {
                stats.same_work_original_title_raw.push(trustedBuild.raw_title.slice(0, 200));
                stats.same_work_original_title_normalized.push(trustedBuild.normalized_title.slice(0, 200));
              }
            }
            // TRUST BOUNDARY (same_work_trust_boundary_v1).
            // A work identity the agent states is a SEARCH HINT only: it may help
            // name the work in the rediscovery query, and it is structurally
            // excluded from equivalence. Proof comes exclusively from
            // deterministic discovery metadata plus candidate-side enrichment.
            const claimed = (args.work_identity ?? {}) as {
              title?: unknown;
              authors?: unknown;
              year?: unknown;
              doi?: unknown;
            };
            const searchHint = {
              title: typeof claimed.title === "string" ? claimed.title : undefined,
              authors: Array.isArray(claimed.authors)
                ? claimed.authors.map((a) => String(a)).slice(0, 6)
                : undefined,
              year: typeof claimed.year === "string" ? claimed.year : undefined,
              doi: typeof claimed.doi === "string" ? claimed.doi : undefined,
            };
            // Deterministic only — never an agent assertion.
            const trustedIdentity = discoveryIdentity;
            const key = workKey(queryIdentity(trustedIdentity, searchHint));
            if (!key) stats.same_work_recovery_skipped_no_identity += 1;
            if (key && !sameWorkRecoveryUsed.has(key) && policy.checkTool("fetch") === null) {
              sameWorkRecoveryUsed.add(key);
              let lastRetry: typeof out | undefined;
              const rec = await recoverSameWork({
                failed_source_identity: trustedIdentity,
                search_hint: searchHint,
                failure_class: out.failure_class,
                already_attempted_urls: failedUrl ? [failedUrl] : [],
                search: async (query, limit) => {
                  if (Date.now() >= deadlineAt ||
                    checkResearchAction(opts.intake, "search", { query }, discovered)) return [];
                  const register = (rs: typeof discovered extends Map<string, infer R> ? R[] : never) => {
                    for (const r of rs) {
                      discovered.set(r.result_id, r);
                      registerCandidateProvenance(r.url, "retrieved");
                    }
                    return rs;
                  };
                  if (policy.checkTool("raw_web_search") === null) {
                    policy.note("raw_web_search");
                    const s = await runRawWebSearch({ query, limit });
                    stats.raw_web_search_calls += 1;
                    stats.raw_web_search_results += s.results.length;
                    if (s.results.length) return register(s.results);
                  }
                  // Raw web search can be unavailable or return nothing. The
                  // ordinary discovery tool is the same kind of discovery: it
                  // still cannot bind anything, and equivalence is still decided
                  // deterministically below.
                  if (Date.now() >= deadlineAt || policy.checkTool("search") !== null) return [];
                  policy.note("search", "web");
                  const w = await runSearch(opts.admin, { query, scope: "web", limit });
                  return register(w.results);
                },
                // Identity only — never evidence, never cited.
                enrichment: liveEnrichmentDeps(),
                // Each equivalence-proven copy goes through the ORDINARY fetch
                // path — document check, extraction, EvidenceStore, verification
                // — with no added trust. Fetch budget is still enforced.
                acquire: async (candidate) => {
                  if (policy.checkTool("fetch") !== null) return { ok: false, failure_class: "fetch_budget_exhausted" };
                  const retry = await runFetch(
                    opts.store,
                    discovered,
                    {
                      result_id: candidate.result_id,
                      query: typeof args.query === "string" ? args.query : undefined,
                      locator: typeof args.locator === "string" ? args.locator : undefined,
                      want: typeof args.want === "string" ? args.want : undefined,
                      find: Array.isArray(args.find) ? args.find.map((f) => String(f)) : undefined,
                    },
                    ledger,
                    { admin: opts.admin, deadlineAt, reserveHttpAttempt, reserveHttpRetry, corpusOnly },
                  );
                  if (!retry.already_read && !retry.fetch_budget_accounted) policy.note("fetch");
                  lastRetry = retry;
                  const ok = retry.ok && retry.is_actual_document === true && !retry.alternative_copy_worth_trying;
                  return { ok, failure_class: ok ? undefined : (retry.failure_class ?? retry.error ?? "unusable_body") };
                },
              });
              noteSameWorkRecovery(stats, rec.telemetry);
              if (rec.recovered && lastRetry) {
                out = {
                  ...lastRetry,
                  same_work_recovered: true,
                  same_work_recovery_basis: rec.telemetry.basis,
                  same_work_recovered_host: rec.telemetry.recovered_host,
                  same_work_candidate_fetch_attempts: rec.telemetry.candidate_fetch_attempts,
                  same_work_candidate_fetch_failures: rec.telemetry.candidate_fetch_failures,
                };
              } else {
                out = {
                  ...out,
                  same_work_recovery_failed_reason: rec.reason,
                  same_work_candidate_fetch_attempts: rec.telemetry.candidate_fetch_attempts,
                  same_work_candidate_fetch_failures: rec.telemetry.candidate_fetch_failures,
                };
              }
            }
          }
          if (out.already_read) stats.already_read_actions += 1;
          // Span-hunting discipline (v2_span_hunting_efficiency_v1): a targeted
          // re-read is productive only when it adds a NEW quotable excerpt.
          if (out.already_read && typeof args.source_id === "string") {
            if (turnRead) {
              stats.d6_local_reads = (stats.d6_local_reads ?? 0) + 1;
              if (out.new_quote_count) stats.d6_local_reads_new_quote = (stats.d6_local_reads_new_quote ?? 0) + 1;
            }
            if (d7) {
              if (out.section_found === false) stats.d7_section_misses = (stats.d7_section_misses ?? 0) + 1;
              if (out.ok && !out.new_quote_count && out.served_quote_count) {
                stats.d7_repeat_quotes = (stats.d7_repeat_quotes ?? 0) + 1;
              }
            }
            stats.targeted_rereads += 1;
            const newQuotes = out.new_quote_count ?? 0;
            if (newQuotes > 0) stats.targeted_rereads_new_quote += 1;
            else stats.targeted_rereads_no_new_quote += 1;
            stats.new_quotes_served += newQuotes;
            stats.duplicate_quotes_resurfaced += Math.max(0, (out.served_quote_count ?? 0) - newQuotes);
            if (out.span_hunting_newly_exhausted) stats.span_hunting_exhaustions += 1;
            if (out.span_hunting_suppressed) {
              stats.span_hunting_reads_suppressed += 1;
              turnNoOp = true;
            }
          }
          if (out.authority_reuse) stats.authority_reacquisitions_prevented += 1;
          if (out.authority_binding_created) stats.authority_bindings_created += 1;
          if (out.authority_binding_withheld) stats.authority_bindings_withheld += 1;
          if (out.expected_identity_source === "candidate" || out.expected_identity_source === "merged") {
            stats.identity_autofilled_fetches += 1;
          }
          if (out.expected_identity_conflict) stats.identity_conflicts_rejected += 1;
          {
            const cand = typeof args.result_id === "string" ? discovered.get(args.result_id) : undefined;
            if (cand?.origin === "perplexity:raw_web") {
              if (!out.already_read && out.http_attempts !== 0) stats.raw_web_results_fetched += 1;
              if (out.authority_binding_withheld || out.error === "unsafe_url_blocked") {
                stats.raw_web_identity_rejects += 1;
              }
            }
            if (out.error === "unsafe_url_blocked") stats.unsafe_urls_blocked += 1;
          }
          payload = out as unknown as Record<string, unknown>;
          summary = out.span_hunting_suppressed
            ? `span_hunt_suppressed ${out.source_id}`
            : out.ok && out.already_read
            ? `already_read ${out.source_id}`
            : out.ok
            ? `${out.source_id} chars=${out.text_length} document=${out.is_actual_document}`
            : `failed: ${out.error ?? (out.section_found === false ? "section_not_found" : "unavailable")}`;

          if (alternateRead) {
            payload = { ...payload, initial_error: "http_404", alternate_read: alternateRead };
            summary = "http_404 → " + alternateRead.reason + (alternateRead.recovered ? " recovered " : " failed ") + summary;
          }

          // Compact successful repeats only. A cached failure must never be
          // presented as a source with readable evidence.
          if (out.ok && out.already_read && repeatCount >= 2 && !out.new_quote_count &&
              out.no_new_evidence === true && out.section_found === undefined &&
              !out.authority_binding_withheld && !alternateRead) {
            stats.noop_already_read_suppressed += 1;
            turnNoOp = true;
            payload = minimalAlreadyReadPayload(out.source_id, repeatCount, opts.store);
            summary = `already_read_noop ${out.source_id} x${repeatCount}`;
          }

          // Re-reading a source that yields nothing more, while an authority the
          // agent opened still has an untried concrete path, is exactly where
          // runs used to stall. Deterministic pointer only — nothing is forced.
          const sourceSpent = (out.already_read && !out.new_quote_count) || out.dead_path ||
            (out.source_id ? ledger.readState(out.source_id)?.exhausted === true : false) ||
            (typeof args.locator === "string" && ledger.knownMissingLocator(out.source_id ?? "", args.locator));
          if (!independent && sourceSpent) {
            const workable = ledger.workableTargets()[0];
            if (workable) {
              payload.untried_acquisition_path = {
                authority_key: workable.authority_key,
                untried_candidates: ledger.concreteUntried(workable.authority_key).length,
                instruction:
                  `נותר נתיב השגה שלא נוסה עבור ${workable.authority_key}. אפשר לקרוא ל-acquire_authority({authority_key:"${workable.authority_key}"}).`,
              };
            }
          }

        } else {
          payload = { error: `unknown_tool:${call.name}` };
          summary = `unknown_tool:${call.name}`;
        }
        toolMs += Date.now() - toolStarted;

        if (independent) delete payload.instruction;
        else if (repeatWarning) payload.repetition_warning = repeatWarning;
        trace.push({ step: policy.steps, tool: call.name, input: privateInputs ? {} : args, summary });
        let content = JSON.stringify(payload).slice(0, 12_000);
        if (kept !== undefined) {
          if (kept) {
            stats.pin_updates = (stats.pin_updates ?? 0) + 1;
            stats.d7_bundled_pins = (stats.d7_bundled_pins ?? 0) + 1;
          } else stats.d7_invalid_pins = (stats.d7_invalid_pins ?? 0) + 1;
          // Never truncate a quote or a search result to make room for a receipt.
          // The next state also lists the current pins, including after resume.
          const withReceipt = JSON.stringify({ ...payload, pins_updated: kept });
          if (withReceipt.length <= 12_000) content = withReceipt;
        }
        stats.largest_tool_response_chars = Math.max(stats.largest_tool_response_chars, content.length);
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content,
          // Preserve locator failures even for a batch larger than the
          // recent-message window. Missing text does not prove absence.
          digest: JSON.stringify(call.name === "fetch" && typeof payload.section_found === "boolean"
            ? { tool: call.name, source_id: payload.source_id, section_found: payload.section_found,
              section_requested: payload.section_requested, section_coverage: payload.section_coverage }
            : { tool: call.name, summary }).slice(0, CONTEXT.DIGEST_CHARS),
        });
        if (!paired) await opts.heartbeat?.();
      } finally {
        if (toolTurn) {
          toolTurn.tool_ms = toolMs;
          toolTurn.turn_action = turnAction;
          toolTurn.turn_no_op = turnNoOp;
        }
        // Clear the marker only with the corresponding result. A worker lost
        // before this save can repeat the external read at most once.
        if (toolTurn && messages.length > messageCountBeforeCall) {
          delete toolTurn.public_fetch;
          if (designA) delete stats.design_a_pending_charge;
        }
        if (!pairFirst && !memo && !awaitingUser && messages.length > messageCountBeforeCall) {
          if (paired && toolTurn) delete toolTurn.parallel_search;
          if (!await checkpointToolTurn()) paused = true;
          if (paired && !paused) await opts.heartbeat?.();
        }
      }
    }
    if (paused) break;
    // Finalization/clarification ends the turn. Acknowledge unexecuted siblings
    // so a later repair/clarification never sends orphan tool calls upstream.
    if (memo || awaitingUser) {
      for (const call of pendingToolCalls(messages, toolTurn, opts.intake.run_id, policy.steps)) {
        messages.push({ role: "tool", tool_call_id: call.id,
          content: JSON.stringify({ skipped: memo ? "memo_accepted" : "awaiting_user" }) });
      }
    }
    const addedSource = opts.store.readable().length > readableBefore;
    const addedEvidence = addedSource || toolTurn.extended_text === true ||
      (toolTurn.quotes_before != null && opts.store.quoteRevision > toolTurn.quotes_before) ||
      (toolTurn.units_before != null && reviewedUnits(opts.intake) > toolTurn.units_before);
    if (addedEvidence && !addedSource) stats.productive_read_turns++;
    toolTurn = null;
    timer.noteTurn({
      turn: policy.steps,
      chunk: opts.chunkIndex ?? 1,
      model_ms: modelMs,
      tool_ms: toolMs,
      prompt_tokens: res.prompt_tokens,
      completion_tokens: res.completion_tokens,
      cumulative_prompt_tokens: opts.usage.prompt_tokens,
      context_chars: contextChars,
      action: turnAction || "unknown",
      added_evidence: addedEvidence,
      no_op: !addedEvidence && (turnNoOp || turnAction === "fetch"),
    });

    if (memo) break;
    if (awaitingUser) break;

    if (replayReasoning && !opts.intake.agent_direct_provider && opts.intake.agent_transport !== "openai_direct") {
      const { dropped_items } = enforceReplayBudget(messages);
      if (dropped_items) stats.reasoning_items_dropped = (stats.reasoning_items_dropped ?? 0) + dropped_items;
    }

    // ── Deterministic commit discipline ──────────────────────────────────
    const readable = opts.store.readable();
    commit.noteRound(addedEvidence);
    // In autonomous runs, the rolling state carries resources and evidence, not an early
    // stop instruction. The hard tool and submission checks above still apply.
    const directive = autonomous ? null : commit.directive({
      readable_count: readable.length,
      obligations_total: opts.intake.docket_obligations.length + opts.intake.statute_obligations.length,
      obligations_satisfied: obligationsSatisfied(opts.intake, readable),
      stale_streak: commit.stale_streak,
      research_steps_left: policy.researchStepsLeft,
      // A new excerpt from a known source is progress, but it does not
      // resolve an unread candidate. Plan for the next worker's time slice.
      pending_read: externalAllowed && policy.checkTool("fetch") === null && !addedSource && [...discovered.values()].some(r =>
        (r.url ? !opts.store.findByUrl(r.url) : !!r.local_document_id) &&
        (!caseLawRequested || primaryCaseScore(r) > 0)),
      unresolved_targets: ledger.unresolvedTargets().map((t) => ({
        authority_key: t.authority_key,
        untried: t.untried.length,
      })),
    });
    if (directive) {
      stats.commit_directives.push(`step${policy.steps}:${directive.kind}`);
      // Carried into the next turn's single rolling-state message rather than
      // appended as yet another permanent user message.
      commit.nextDirective = directive.text;
    }
    // Save the finished round (including commit state) before another model
    // request. False is a persistence failure, not permission to keep working.
    if (!await checkpointToolTurn()) { paused = true; break; }
  }

  if (!memo && !error && !paused && !awaitingUser) error = "agent_step_budget_exhausted_without_memo";
  if (opts.intake.agent_direct_provider && error) {
    opts.usage.direct_provider_failed = true;
    await checkpointToolTurn();
    throw new Error(`direct_provider_experiment_failed:${error}`);
  }
  return {
    memo, error, paused, trace, policy, discovered, messages, commit, ledger, stats,
    pending_coverage: memo ? null : pending,
    pending_tool_turn: toolTurn,
    ...(awaitingUser ? { awaiting_user: awaitingUser } : {}),
  };
}

/** Serialize everything a later invocation needs to resume this run. */
/** Forced-memo turn: every returned call must be the memo tool, else reject all. */
export function forcedMemoCallsValid(calls: { name: string }[], memoName: string): boolean {
  return calls.every((c) => c.name === memoName);
}

/** Forced turn: memo-only, or (pending reflection only) one sole confirmation. */
export function forcedTurnCallsValid(
  calls: { name: string }[],
  memoName: string,
  allowConfirm: boolean,
): boolean {
  if (allowConfirm && calls.length === 1 && calls[0].name === CONFIRM_MEMO_TOOL_NAME) return true;
  return forcedMemoCallsValid(calls, memoName);
}

export function serializeAgentState(input: {
  result: AgentRunResult;
  store: EvidenceStore;
}): AgentStateJson {
  return {
    messages: input.result.messages,
    policy: input.result.policy.toJSON(),
    discovered: [...input.result.discovered.entries()],
    store: input.store.toJSON(),
    commit: input.result.commit.toJSON(),
    ledger: input.result.ledger.toJSON(),
    trace: input.result.trace,
    stats: { ...input.result.stats },
    memo: input.result.memo,
    ...(input.result.pending_coverage ? { pending_coverage: input.result.pending_coverage } : {}),
    ...(input.result.pending_tool_turn ? { pending_tool_turn: input.result.pending_tool_turn } : {}),
  };
}

export function deserializeAgentState(intake: Intake, json: AgentStateJson) {
  // Fresh isolate after a chunk pause: continue the id sequence instead of
  // restarting it on top of already-issued candidate ids.
  seedResultIds((json.discovered ?? []).map(([id]) => id));
  return {
    messages: json.messages,
    policy: StopPolicy.fromJSON(intake.budgets, json.policy),
    discovered: new Map(json.discovered),
    store: EvidenceStore.fromJSON(json.store),
    commit: CommitTracker.fromJSON(json.commit),
    ledger: AcquisitionLedger.fromJSON(json.ledger),
    trace: json.trace ?? [],
    stats: json.stats,
    memo: json.memo,
    pending_coverage: parsePendingCoverage(json.pending_coverage),
    pending_tool_turn: json.pending_tool_turn ?? null,
  };
}

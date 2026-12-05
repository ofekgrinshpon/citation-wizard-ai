import { parseUkSupremeLocator } from "../../supabase/functions/_shared/citationPure/ukSupremeLocator.ts";
import { needsNeutralDocketLookup } from "../../supabase/functions/_shared/pastedCitation";
import { telemetryBody, reportZeroWork, type CostTelemetry } from "@/lib/costTelemetry";
import {
  normalizeAbbreviations,
  SOURCE_TYPE_LABELS,
  type SourceType,
} from "@/data/abbreviations";
import { resolveSourceType } from "@/lib/sourceTypeClassifier";
import {
  buildEnginePromptHint,
  validateAIResponse,
  validateHebrewArticleResponse,
  getMissingFieldsSummary,
} from "@/lib/citationValidation";
import {
  findVerifiedSourceMatch,
  classifyVerifiedSource,
  getVerifiedCategoryLabel,
  type VerifiedSourceMatch,
} from "@/lib/verifiedSources";
import { validateCitationInput } from "@/lib/citationInputValidation";
import { extractCitationFromResponse } from "@/lib/citationUtils";
import { invokeFunction, retryCitationFunction } from "@/lib/functionError";
import type { CitationRetryDescriptor } from "@/lib/citationRequestIdentity";
import { accountForReferralVerifiedSource } from "@/lib/referralVerifiedSource";
import { accountForLocalCitation, type CitationTrialQuotaError, TRIAL_SOURCE_LIMIT } from "@/lib/citationTrialQuota";
import { handleRefundResponse } from "@/lib/refundResponse";
import { renderForeignCitation, renderForeignDetection } from "@/data/bluebook";
import { citationTextOnly } from "@/lib/citationSegments";
import { detectForeignSource } from "@/data/bluebook/extract";
import {
  isForeignSourceType,
  toForeignIdentity,
  toSourceType,
  type ForeignFields,
  type ForeignJurisdiction,
  type ForeignSourceKind,
} from "@/data/bluebook/types";
import type { ForeignDetection } from "@/data/bluebook/extract";
import { parseForeignArticleInput } from "../../supabase/functions/_shared/foreignArticle";
import { extractWorkIdentifiers } from "../../supabase/functions/_shared/workIdentifiers";
import { buildForeignArticleRequest, renderForeignArticleCache, renderForeignArticleLookup } from "@/lib/foreignArticleAdapter";
import { prepareForeignStatute, renderForeignStatuteLookup, renderStatuteLocal } from "@/lib/foreignStatuteAdapter";
import { renderUsUnreportedLocal } from "@/lib/usUnreportedLocal";
import { renderUnpublishedLocal } from "@/lib/unpublishedWorkLocal";
import { renderPeriodicalLocal } from "@/lib/periodicalLocal";
import { renderBookLocal } from "@/lib/bookLocal";
import { citationManualChoice } from "@/lib/pastedCitationAdapter";
import { planCapabilityGate, planCitationEvidence, planLocalCitation, planTypedRequest, resolveCitationResponse, foreignFreeformSourceType, needsBoundBookLookup, RUNNER_HOST, WORD_HOST } from "@/lib/citationPlanner";
import type { ForeignCaseChoice } from "@/lib/foreignCaseChoice";
import { parseResultOptions, type RetryChoice } from "@/lib/resultOptions";
import type { CitationManualChoice, PastedCitationContract } from "../../supabase/functions/_shared/pastedCitation";
import { citationDiagnosticBody, observeCitationDiagnostic, type CitationDiagnosticActivation } from "@/lib/citationDiagnostic";

export { extractForeignCaseName, planForeignLookup } from "@/lib/citationPlanner";

/** Pinpoint references (סעיף / עמ' / פסקה …) are not master sources. */
export const PINPOINT_RE =
  /(?:סעיף|ס['׳]|פסקה|פס['׳]|עמ['׳]|לפסק\s+דינ[וה]\s+של|בעמ['׳]|שם,|פיסקה|השופט[ת]?\s|הנשיא[ה]?\s)/;

export class CitationRunError extends Error {
  code: string;
  userMessage: string;
  isInvalidInput: boolean;
  localPreflightRejection: boolean;
  isInsufficientCredits: boolean;
  /** Existing request identity for read-only status navigation. */
  requestId?: string;
  /** Explicit, server-confirmed failure recovery. Never used by generic retries. */
  citationRetry?: CitationRunRetry;
  recovery?: CitationRunRecovery;
  constructor(opts: {
    code: string;
    userMessage: string;
    isInvalidInput?: boolean;
    localPreflightRejection?: boolean;
    isInsufficientCredits?: boolean;
    requestId?: string;
    citationRetry?: CitationRunRetry;
    recovery?: CitationRunRecovery;
  }) {
    super(opts.code);
    this.name = "CitationRunError";
    this.code = opts.code;
    this.userMessage = opts.userMessage;
    this.isInvalidInput = !!opts.isInvalidInput;
    this.localPreflightRejection = opts.localPreflightRejection === true;
    this.isInsufficientCredits = !!opts.isInsufficientCredits;
    this.requestId = opts.requestId;
    this.citationRetry = opts.citationRetry;
    this.recovery = opts.recovery;
  }
}

/** In-memory only: includes the original prepared render context, never browser storage. */
export interface CitationRunRecovery {
  readonly retry: (isResultCurrent?: () => boolean) => Promise<RunCitationResult>;
}

export interface CitationRunRetry extends CitationRunRecovery {
  readonly descriptor: CitationRetryDescriptor;
}

export interface RunCitationOptions {
  manualChoice?: CitationManualChoice | null;
  rawInput: string;
  /** Prevent dispatch/delivery after row edits, navigation or account changes. */
  isResultCurrent?: () => boolean;
  /** Manual source-type override from the UI. Skips the classifier. */
  overrideType?: SourceType;
  projectId?: string | null;
  /**
   * Look up the verified-source store before calling the engine. A direct
   * match is returned as-is (no engine call, no credit charge).
   */
  useVerifiedStore?: boolean;
  /** Current invited account, only when its source-quota status says reward pending. */
  referralAccountId?: string;
  /** Cost-telemetry attribution (never billing). */
  telemetry?: CostTelemetry;
  /** Temporary admin-only observer activation, prepared by the diagnostic readiness check. */
  diagnostic?: CitationDiagnosticActivation;
  /** Word review only: return a record-bound foreign case choice (in memory) instead of a text list. */
  recordChoices?: boolean;
  /** Word review: `rawInput` is an option the user chose from an earlier result list. */
  resultSelection?: boolean;
}

export interface RunCitationResult {
  /** Present only with `recordChoices`: options built from the lookup's own records. */
  foreignChoice?: ForeignCaseChoice;
  bookEditionChoice?: import("@/lib/citationPlanner").BookEditionChoice;
  hebrewBookChoice?: import("@/lib/citationPlanner").HebrewBookChoice;
  /** Word review: options without records; choosing one sends one new check. */
  retryChoice?: RetryChoice;
  completion?: import("@/lib/citationCompletion").CompletionAcceptance;
  pastedCitation?: PastedCitationContract;
  /** Full engine reply (may include explanation / warning lines). */
  reply: string;
  /** The citation line only. */
  citation: string;
  sourceType: SourceType;
  sourceLabel: string;
  /** True when the answer came from the verified-source store. */
  fromVerifiedStore: boolean;
  status: "valid" | "warning" | "verified";
  warningMsg?: string;
  /** Carried so later verify-source calls keep attribution. */
  telemetry?: CostTelemetry;
}

const MIN_CITATION_LENGTH = 10;

function isFragment(citation: string): boolean {
  return (
    !citation ||
    citation.trim().length < MIN_CITATION_LENGTH ||
    /^\d+\.?$/.test(citation.trim())
  );
}

function isDirectVerifiedMatch(match: VerifiedSourceMatch, normalized: string): boolean {
  const name = normalizeAbbreviations(match.source_name).toLowerCase();
  const q = normalized.toLowerCase();
  return name.includes(q) || name === q || q.includes(name);
}

/**
 * The single citation pipeline shared by the citation wizard (אזכור אחיד)
 * and the batch footnote builder (הערות שוליים).
 *
 * input validation → verified-source match (direct hit / pinpoint hint)
 * → engine hint by source type → citation-chat (with requestId + projectId)
 * → refund handling → source-type re-classification → rule validation.
 */
export async function runCitation(opts: RunCitationOptions): Promise<RunCitationResult> {
  if (opts.isResultCurrent && !opts.isResultCurrent()) {
    throw new CitationRunError({ code: "CITATION_INPUT_CHANGED", userMessage: "הקלט או החשבון השתנו. לא נשלחה בקשה לעיבוד." });
  }
  const rawInput = opts.rawInput.trim();
  const chargeLocal = async (verifiedSourceId?: string) => {
    const id = crypto.randomUUID();
    try {
      if (verifiedSourceId && opts.referralAccountId && opts.isResultCurrent) {
        const canonical = await accountForReferralVerifiedSource(id, verifiedSourceId, opts.referralAccountId, opts.isResultCurrent);
        if (canonical !== null) return canonical;
      }
      await accountForLocalCitation(id, rawInput, opts.isResultCurrent);
      return null;
    } catch (error) {
      const quota = error as CitationTrialQuotaError;
      throw new CitationRunError({ code: quota.code || "TRIAL_QUOTA_UNAVAILABLE",
        userMessage: quota.message, isInsufficientCredits: quota.code === TRIAL_SOURCE_LIMIT });
    }
  };

  // Batch B: evidence and manual conflicts are planned before any cache/classifier.
  const evidence = planCitationEvidence(opts.rawInput, opts.manualChoice ?? citationManualChoice(opts.overrideType));
  const { pasted } = evidence;
  const freeformBypassesPreserve = !(opts.overrideType || opts.manualChoice) && foreignFreeformSourceType(opts.rawInput) !== null;
  if (evidence.preserve && !freeformBypassesPreserve) {
    const sourceType = opts.overrideType ?? pasted.detection?.sourceType ?? "foreign";
    return { ...evidence.preserve, sourceType, sourceLabel: SOURCE_TYPE_LABELS[sourceType],
      telemetry: opts.telemetry, fromVerifiedStore: false, status: "warning" };
  }

  // AU/CA routes are terminal before normalization, classifier or verified-store access.
  if (pasted.country && pasted.local && !freeformBypassesPreserve) {
    const sourceType: SourceType = pasted.country.family === "case" ? "foreign_case_other" : "foreign";
    const local = planLocalCitation({ evidence, sourceType, input: opts.rawInput, isPinpoint: false, manual: !!opts.manualChoice || !!opts.overrideType }, RUNNER_HOST);
    if ("resolution" in local) {
      if (local.origin !== "preserve") await chargeLocal();
      return { ...local.resolution, sourceType, sourceLabel: SOURCE_TYPE_LABELS[sourceType], fromVerifiedStore: false, status: "warning", telemetry: opts.telemetry };
    }
  }

  const inputCheck = validateCitationInput(rawInput);
  if (!inputCheck.valid) {
    throw new CitationRunError({
      code: "INVALID_INPUT",
      userMessage:
        inputCheck.messageHe || "לא זוהה טקסט משפטי ברור לאזכור.",
      isInvalidInput: true,
      localPreflightRejection: true,
    });
  }

  const normalized = normalizeAbbreviations(rawInput);
  const isPinpoint = PINPOINT_RE.test(rawInput);

  let sourceType: SourceType;
  const freeformType = opts.overrideType || opts.manualChoice ? null : foreignFreeformSourceType(normalized);
  if (needsNeutralDocketLookup(pasted.contract)) {
    sourceType = "unknown";
  } else if (freeformType) {
    sourceType = freeformType;
  } else if (opts.overrideType) {
    sourceType = opts.overrideType;
  } else if (pasted.countryLookup) {
    // Bounded AU/CA completion: the template family decides; no classifier.
    sourceType = pasted.countryLookup.kind === "case" ? "foreign_case_other" : "foreign";
  } else if (pasted.contract.sourceKind === "case" && pasted.contract.route === "foreign") {
    sourceType = pasted.detection?.sourceType ?? (pasted.contract.jurisdiction === "US" ? "foreign_case_us" : "foreign_case_other");
  } else {
    const resolved = await resolveSourceType(normalized, opts.telemetry);
    sourceType = resolved.sourceType;
  }
  const sourceLabel = SOURCE_TYPE_LABELS[sourceType];
  const isHebrewArticle = sourceType === "article";
  const suppliedArticle = sourceType === "foreign_journal_article" ? parseForeignArticleInput(normalized) : null;

  let prompt = normalized;
  if (sourceType !== "unknown") {
    prompt = `[סיווג אוטומטי: ${sourceLabel}]\n${buildEnginePromptHint(sourceType)}${normalized}`;
  }
  // Same routing marker as the chat's option buttons; never part of the bound raw input.
  if (opts.resultSelection) prompt = prompt.slice(0, prompt.length - normalized.length) + `[בחירת תוצאה] ${normalized}`;

  // D1: the disabled-capability decision precedes any verified-store access.
  const planInput = { evidence, sourceType, input: normalized, isPinpoint, manual: !!opts.overrideType };
  const gate = planCapabilityGate(planInput);
  if (gate) {
    if (gate.origin !== "preserve") await chargeLocal();
    reportZeroWork(opts.telemetry, "local_foreign_formatter", "deterministic");
    observeCitationDiagnostic(opts.diagnostic, rawInput, "deterministic");
    return { sourceType, sourceLabel, ...gate.resolution, telemetry: opts.telemetry, fromVerifiedStore: false };
  }

  // 1) Verified-source store first — a direct hit costs no credit.
  let verifiedMatch: VerifiedSourceMatch | null = null;
  // AU/CA completion requests never read the verified store (pasted safety precedes cache).
  if (opts.useVerifiedStore !== false && !needsNeutralDocketLookup(pasted.contract) && !pasted.countryLookup && !parseUkSupremeLocator(pasted.contract.rawInput) && !needsBoundBookLookup(sourceType, normalized) && sourceType !== "primary_legislation") {
    try {
      verifiedMatch = await findVerifiedSourceMatch(normalized);
    } catch {
      verifiedMatch = null;
    }
  }
  if (opts.isResultCurrent && !opts.isResultCurrent()) throw new CitationRunError({ code: "CITATION_INPUT_CHANGED", userMessage: "הקלט או החשבון השתנו. התוצאה לא נשמרה." });

  const cachedArticle = verifiedMatch && suppliedArticle
    ? renderForeignArticleCache(normalized, verifiedMatch.full_citation) : null;
  if (verifiedMatch && !isHebrewArticle && !isPinpoint && isDirectVerifiedMatch(verifiedMatch, normalized) &&
      (!suppliedArticle || cachedArticle)) {
    // Verified identity is always kept. Formatting may be deterministically
    // re-rendered when the stored citation carries enough structured fields;
    // otherwise the stored text is preserved as-is (never guessed).
    // Stored citations are marked text: detect from their plain reading.
    const reRendered = renderForeignCitation(citationTextOnly(verifiedMatch.full_citation));
    const citation = cachedArticle?.citation ?? (
      reRendered && reRendered.missing.length === 0 && !reRendered.unrepresented?.length
        ? reRendered.citation
        : verifiedMatch.full_citation);
    const cacheRender = cachedArticle ?? reRendered;
    const cacheWarnings = [...(cacheRender?.warnings ?? [])];
    if (cacheRender?.missing.length) cacheWarnings.push(`חסרים פרטים: ${getMissingFieldsSummary(sourceType, cacheRender.missing)}`);
    // Attest only an unchanged complete canonical record; do not replace an
    // adapted or warning-bearing output, and never send the pasted text for a referral.
    const serverCitation = await chargeLocal(citation === verifiedMatch.full_citation && cacheWarnings.length === 0
      ? verifiedMatch.id : undefined);
    const deliveredCitation = serverCitation ?? citation;
    // Classifier cost (if any) stays attached to the same telemetryRequestId.
    reportZeroWork(opts.telemetry, "client_verified_store", "cache_hit");
    observeCitationDiagnostic(opts.diagnostic, rawInput, "cache_hit");
    return {
      telemetry: opts.telemetry,
      reply: cacheWarnings.length ? `${deliveredCitation}\n⚠️ ${cacheWarnings.join(" ")}` : deliveredCitation,
      citation: deliveredCitation,
      sourceType,
      sourceLabel: verifiedMatch.source_type || sourceLabel,
      fromVerifiedStore: true,
      status: cacheWarnings.length ? "warning" : "verified",
      warningMsg: cacheWarnings[0],
    };
  }

  // Batch B: shared pure planner — terminal local outcomes, then the bound typed request.
  const local = planLocalCitation(planInput, RUNNER_HOST);
  if ("resolution" in local) {
    if (local.origin === "unreported_local" && opts.isResultCurrent && !opts.isResultCurrent()) {
      throw new CitationRunError({ code: "CITATION_INPUT_CHANGED", userMessage: "הקלט או החשבון השתנו. התוצאה לא נשמרה." });
    }
    if (local.origin !== "preserve") await chargeLocal();
    reportZeroWork(opts.telemetry, "local_foreign_formatter", "deterministic");
    if (local.origin !== "pasted_local") observeCitationDiagnostic(opts.diagnostic, rawInput, "deterministic");
    return { sourceType, sourceLabel, ...local.resolution, telemetry: opts.telemetry, fromVerifiedStore: false };
  }
  const plan = planTypedRequest({ ...planInput, statutePrep: "statutePrep" in local ? local.statutePrep : null, canonicalRaw: opts.rawInput }, RUNNER_HOST);
  const foreignLookupRequest = plan.foreignLookup;

  // 2) Pinpoint + known master source → feed the verified details as a hint.
  if (verifiedMatch && !isHebrewArticle && isPinpoint) {
    const category = getVerifiedCategoryLabel(
      classifyVerifiedSource({
        rawInput: verifiedMatch.source_name,
        fullCitation: verifiedMatch.full_citation,
        sourceType: verifiedMatch.source_type,
      })
    );
    prompt = `${prompt}\n\n══ מקור מאומת (${category}) ══\nהשתמש בפרטים הבאים מהמקור המאומת כדי להשלים את האזכור:\nשם: ${verifiedMatch.source_name}\nאזכור מלא: ${verifiedMatch.full_citation}\n══════════════════════════════════`;
  }

  observeCitationDiagnostic(opts.diagnostic, rawInput, "client_route", { articleRoute: foreignLookupRequest?.kind === "journal_article" });
  // Keep the exact prepared request and render context for a user-confirmed
  // successor. Retrying never repeats classification, verified-store search,
  // or the deterministic routing decisions above.
  const preparedBody = {
    rawInput: opts.rawInput,
    pastedCitation: pasted.contract,
    messages: [{ role: "user", content: (pasted.contract.manualChoice ? `[סיווג שיפוט ידני: ${JSON.stringify(pasted.contract.manualChoice)}]\n` : "") + prompt }],
    requestId: crypto.randomUUID(),
    ...telemetryBody(opts.telemetry),
    ...(foreignLookupRequest ? { foreignLookup: foreignLookupRequest } : {}),
    ...citationDiagnosticBody(opts.diagnostic, rawInput),
  };
  return invokePrepared();

  async function invokePrepared(
    retryDescriptor?: CitationRetryDescriptor,
    isResultCurrent = opts.isResultCurrent,
  ): Promise<RunCitationResult> {
    if (isResultCurrent && !isResultCurrent()) {
      throw new CitationRunError({ code: "CITATION_INPUT_CHANGED", userMessage: "הקלט או החשבון השתנו. לא נשלח ניסיון חדש." });
    }
    const { data, errorInfo } = retryDescriptor
      ? await retryCitationFunction<{ content?: string } & Record<string, unknown>>(
        retryDescriptor, { isCitationResultCurrent: isResultCurrent })
      : await invokeFunction<{ content?: string } & Record<string, unknown>>(
        "citation-chat", preparedBody,
        { projectId: opts.projectId ?? null, isCitationResultCurrent: isResultCurrent });

    if (isResultCurrent && !isResultCurrent()) {
      throw new CitationRunError({ code: "CITATION_INPUT_CHANGED", userMessage: "הקלט או החשבון השתנו. התוצאה הקודמת לא הוחלה." });
    }
    observeCitationDiagnostic(opts.diagnostic, rawInput, errorInfo ? "client_error" : "response", {
      server: errorInfo ? errorInfo.body?.citationDiagnostic : data?.citationDiagnostic,
      httpStatus: errorInfo?.status ?? (data ? 200 : null),
    });
    if (errorInfo) {
      throw new CitationRunError({
        code: errorInfo.code || `HTTP_${errorInfo.status ?? "ERR"}`,
        userMessage: errorInfo.message,
        isInvalidInput: errorInfo.isInvalidInput,
        isInsufficientCredits: errorInfo.isInsufficientCredits,
        requestId: errorInfo.isInvalidInput || errorInfo.code === TRIAL_SOURCE_LIMIT ? undefined : errorInfo.requestId ?? undefined,
        recovery: errorInfo.code === TRIAL_SOURCE_LIMIT ? undefined : Object.freeze({ retry: (isCurrent?: () => boolean) => invokePrepared(undefined, isCurrent) }),
        citationRetry: errorInfo.citationRetry ? Object.freeze({
          descriptor: errorInfo.citationRetry,
          retry: (isCurrent?: () => boolean) => invokePrepared(errorInfo.citationRetry, isCurrent),
        }) : undefined,
      });
    }

    handleRefundResponse(data);
    return renderPreparedResponse(data);
  }

  function renderPreparedResponse(data: ({ content?: string } & Record<string, unknown>) | null): RunCitationResult {
    const resolved = resolveCitationResponse(plan, data, opts.recordChoices ? WORD_HOST : RUNNER_HOST);
    const rejectUnusableResponse = (code: string, userMessage: string): never => {
      // A transport-successful response is not proof of usable citation output.
      // Rechecking this unchanged row only re-renders the retained response; it
      // must not silently become another paid engine call or a failed-parent retry.
      throw new CitationRunError({ code, userMessage, recovery: Object.freeze({
        retry: async (isCurrent?: () => boolean) => {
          if (isCurrent && !isCurrent()) throw new CitationRunError({
            code: "CITATION_INPUT_CHANGED", userMessage: "הקלט או החשבון השתנו. התוצאה הקודמת לא הוחלה.",
          });
          return renderPreparedResponse(data);
        },
      }) });
    };

    if (resolved.kind === "reject") {
      rejectUnusableResponse("EMPTY_RESPONSE", "השרת החזיר תשובה ללא אזכור שניתן להציג. לא תופעל בקשה נוספת והחזר שימוש לא אושר.");
    }
    if (resolved.kind === "terminal") {
      return { sourceType, sourceLabel, ...resolved.resolution, telemetry: opts.telemetry, fromVerifiedStore: false };
    }
    // Declared legacy handoff: generic content handling below (unchanged).
    const reply = (data?.content as string) || "";
    if (!reply.trim()) {
      rejectUnusableResponse("EMPTY_RESPONSE",
        "השרת החזיר תשובה ללא אזכור שניתן להציג. לא תופעל בקשה נוספת עבור קלט זה והחזר שימוש לא אושר. שמרו את פרטי הבקשה לבירור.");
    }

    // 4) Re-classify from the answer (database → published when פ"ד appears).
    let effectiveSourceType = sourceType;
    if (effectiveSourceType === "case_law_database" && /פ["״]ד\s+[א-ת]+/.test(reply)) {
      effectiveSourceType = "case_law_published";
    }

    // Several results to choose from (e.g. a party-name search): Word shows buttons.
    const options = opts.recordChoices ? parseResultOptions(reply) : null;
    if (options) return {
      telemetry: opts.telemetry, reply, citation: "", sourceType, sourceLabel, fromVerifiedStore: false,
      status: "warning", warningMsg: "נמצאו כמה פסקי דין אפשריים. בחרו את פסק הדין הנכון.",
      retryChoice: { kind: "israeli", options },
    };
    const citation = extractCitationFromResponse(reply) || reply.trim();
    if (isFragment(citation)) {
      rejectUnusableResponse("FRAGMENT_RESPONSE",
        "התוצאה שהתקבלה אינה אזכור שלם. לא תופעל בקשה נוספת עבור קלט זה והחזר שימוש לא אושר. שמרו את פרטי הבקשה לבירור.");
    }

    // 5) Rule validation — append a concrete missing-field warning.
    const validation = effectiveSourceType === "article"
      ? validateHebrewArticleResponse(reply, opts.rawInput, data?.hebrewArticleValidation)
      : validateAIResponse(reply, effectiveSourceType);
    let finalReply = reply;
    let warningMsg: string | undefined;
    if (!validation.isComplete && validation.missingFields.length > 0) {
      const summary = getMissingFieldsSummary(
        validation.effectiveSourceType ?? effectiveSourceType,
        validation.missingFields
      );
      if (summary) {
        warningMsg = summary;
        if (!/⚠️/.test(reply)) finalReply = `${reply}\n⚠️ ${summary}`;
      }
    }

    const hasMarker = /\[חסר:/.test(finalReply) || /⚠️/.test(finalReply);

    return {
      telemetry: opts.telemetry,
      reply: finalReply,
      citation,
      sourceType: effectiveSourceType,
      sourceLabel: SOURCE_TYPE_LABELS[effectiveSourceType],
      fromVerifiedStore: false,
      status: hasMarker ? "warning" : "valid",
      warningMsg: hasMarker ? warningMsg || "חסרים פרטים – ראה סימון בתוצאה" : undefined,
    };
  }

}

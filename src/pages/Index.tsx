import { GrowthChoice } from "@/components/GrowthChoice";
import { parseUkSupremeLocator } from "../../supabase/functions/_shared/citationPure/ukSupremeLocator.ts";
import { CITATION_EXAMPLES } from "@/data/citationExamples";
import { useCitationGrowth, type CitationSubmission } from "@/lib/growthCitation";
import { needsNeutralDocketLookup } from "../../supabase/functions/_shared/pastedCitation";
import { useState, useRef, useEffect } from "react";
import { applyOverride, chatClassificationKey, planGeneration, reconcileRecord, type GenerationPlan } from "@/lib/foreignClassification";
import { quickOverride, type QuickCountryId } from "@/lib/foreignQuickPick";
import { COUNTRY_OTHER_WARNING, countryQuestionCurrent } from "@/lib/countryQuestion";
import { escapeCitationLiteral } from "@/lib/citationSegments";
import { isForeignSourceType } from "@/data/bluebook/types";
import { clearItemsWithPrefix, loadRecord, recordGeneration, saveRecord } from "@/lib/foreignClassificationStore";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { DEFAULT_APP_MODE, effectiveAppMode, isLegalAssistantLink, visibleAppModes, type AppMode } from "@/lib/appModes";
import { CitationRequestStatusLink } from "@/components/CitationRequestStatusLink";
import { QuickCitationReview } from "@/components/QuickCitationReview";
import { useQuickCitation } from "@/hooks/useQuickCitation";
import { splitQuickInput } from "../../supabase/functions/_shared/quickSplit";
import { MessageBubble } from "@/components/MessageBubble";
import { LoadingDots } from "@/components/LoadingDots";
import { BibliographyGenerator } from "@/components/BibliographyGenerator";
import { LegalQAChat } from "@/components/LegalQAChat";
import { BillTypeSelector, type BillPublicationType } from "@/components/BillTypeSelector";
import { TreatyTypeSelector, type TreatySigningType } from "@/components/TreatyTypeSelector";

import { PublicationIntegrityCard } from "@/components/PublicationIntegrityCard";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useOffice } from "@/hooks/useOffice";
import { useSubscription } from "@/hooks/useSubscription";
import { useCredits } from "@/hooks/useCredits";
import { accountForReferralVerifiedSource } from "@/lib/referralVerifiedSource";
import { useCitationSourceQuota } from "@/hooks/useCitationSourceQuota";
import { accountForLocalCitation, trialQuotaReachedMessage, trialQuotaUnavailableMessage, TRIAL_SOURCE_LIMIT } from "@/lib/citationTrialQuota";
import { useProjects } from "@/hooks/useProjects";
import { useActivityLog } from "@/hooks/useActivityLog";
import { normalizeAbbreviations, detectSourceType, SOURCE_TYPE_LABELS, type SourceType, RULE_REFERENCES } from "@/data/abbreviations";
import { validateAIResponse, validateHebrewArticleResponse, buildEnginePromptHint, getEngineRuleReference, getMissingFieldsSummary, UNVERIFIED_ARTICLE_SUGGESTION_LABEL } from "@/lib/citationValidation";
import { resolveSourceType } from "@/lib/sourceTypeClassifier";
import { isForeignTreatyText } from "@/lib/foreignTreaty";
import { newTelemetryBatch, sourceTelemetry, telemetryBody, reportZeroWork, type CostTelemetry } from "@/lib/costTelemetry";
import { VerifiedAutocomplete } from "@/components/VerifiedAutocomplete";
import { toast } from "sonner";
import {
  classifyVerifiedSource,
  ensureVerifiedSources,
  findVerifiedSourceMatch,
  findSimilarVerifiedSource,
  getVerifiedCategoryLabel,
  type VerifiedSourceMatch,
} from "@/lib/verifiedSources";
import { VerifiedSuggestionCard } from "@/components/VerifiedSuggestionCard";
import { AppSidebar } from "@/components/AppSidebar";
import { WordFootnotePane } from "@/components/FootnotesSection";
import { CitationHistorySidebar } from "@/components/CitationHistorySidebar";
import { QAHistorySidebar } from "@/components/QAHistorySidebar";
import { ResearchConversationSidebar } from "@/components/research-chat/ResearchConversationSidebar";
import { ReLexLogo } from "@/components/ReLexLogo";

interface Message {
  role: "user" | "assistant";
  content: string;
  completion?: import("@/lib/citationCompletion").CompletionAcceptance;
  pastedCitation?: import("../../supabase/functions/_shared/pastedCitation").PastedCitationContract;
  /** In memory only: record-bound foreign case choice for this reply. */
  bookEditionChoice?: import("@/lib/citationPlanner").BookEditionChoice;
  bookEditionChoiceAccountId?: string;
  hebrewBookChoice?: import("@/lib/citationPlanner").CitationResolution["hebrewBookChoice"];
  hebrewBookChoiceAccountId?: string;
  foreignChoice?: import("@/lib/foreignCaseChoice").ForeignCaseChoice;
  /** In memory only: "which country?" asked instead of guessing, bound to this reply's input. */
  countryQuestion?: import("@/lib/countryQuestion").CountryQuestion;
}

import { applyYearPreferences, isLegislationInput, extractLawNameFromInput, extractCitationFromResponse, isJournalCoverBylineStub, type YearPreferences } from "@/lib/citationUtils";
import { invokeFunction, retryCitationFunction, citationRetryDisclosure, type CitationRetryDescriptor } from "@/lib/functionError";

interface IndexCitationRetry {
  descriptor: CitationRetryDescriptor;
  run: () => Promise<string>;
  isCurrent: () => boolean;
}

import { validateCitationInput } from "@/lib/citationInputValidation";
import { handleRefundResponse } from "@/lib/refundResponse";
import { saveCitationHistoryRecord } from "@/lib/citationHistorySave";
import { getCitationResultType, getGroundedJournalType } from "@/lib/citationResultType";
import { articleRequestFields, compatibleArticleCache, renderForeignArticleLookup, type ForeignArticleLookupResponse } from "@/lib/foreignArticleAdapter";
import { prepareForeignStatute, renderForeignStatuteLookup, renderStatuteLocal } from "@/lib/foreignStatuteAdapter";
import { renderUsUnreportedLocal } from "@/lib/usUnreportedLocal";
import { renderUnpublishedLocal } from "@/lib/unpublishedWorkLocal";
import { renderPeriodicalLocal } from "@/lib/periodicalLocal";
import { renderBookLocal } from "@/lib/bookLocal";
import { citationManualChoice, preparePastedCitation } from "@/lib/pastedCitationAdapter";
import { planCitationEvidence, planLocalCitation, planTypedRequest, resolveCitationResponse, selectForeignCaseChoice, selectBookEditionChoice, selectHebrewBookChoice, needsBoundBookLookup, foreignFreeformSourceType, CHAT_HOST } from "@/lib/citationPlanner";
import { useCitationCheckoutReady, useCitationPasses } from "@/hooks/useCitationPasses";
import { CitationPackPrompt } from "@/components/CitationPackPrompt";
import { CitationPassPurchaseOptions } from "@/components/CitationPassAccount";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { activeCitationPackBadges, activePassSummary, sidebarCitationPassLabel } from "@/lib/citationPassHeader";
import type { CitationManualChoice } from "../../supabase/functions/_shared/pastedCitation";

interface PendingVerification {
  lawName: string;
  rawInput: string;
  fullCitation: string;
  sourceType: string | null;
  reply: string;
  telemetry?: CostTelemetry;
}

/**
 * If current input is a fragment (number, short correction), trace back to find the original source name.
 */
function buildFullRawInput(currentInput: string, previousMessages: Message[]): string {
  const trimmed = currentInput.trim();
  const isFragment = /^\d+\.?$/.test(trimmed) || trimmed.length < 5;

  if (!isFragment || previousMessages.length === 0) return currentInput;

  for (let i = previousMessages.length - 1; i >= 0; i--) {
    const msg = previousMessages[i];
    if (msg.role === "user" && msg.content.trim().length >= 5 && !/^\d+\.?$/.test(msg.content.trim())) {
      return msg.content;
    }
  }

  return currentInput;
}



const LS_KEY_INPUT_PREFIX = "legal_app_free_text_content";
const LS_KEY_MESSAGES_PREFIX = "legal_app_free_text_messages";

function getProjectKey(prefix: string, projectId: string | undefined) {
  return projectId ? `${prefix}_${projectId}` : prefix;
}

const Index = () => {
  const { currentProject } = useProjects();
  const projectId = currentProject?.id;

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  // Telemetry is carried immutably per action — never a shared latest-submission ref.
  const [loading, setLoading] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState<string | null>(null);
  const [requestedMode, setMode] = useState<AppMode>(DEFAULT_APP_MODE);
  const [pendingVerification, setPendingVerification] = useState<PendingVerification | null>(null);
  // Track detected source type per assistant message index
  const [messageSourceTypes, setMessageSourceTypes] = useState<Record<number, SourceType>>({});
  // Track original user input per assistant message index (for re-classification)
  const [messageRawInputs, setMessageRawInputs] = useState<Record<number, string>>({});
  /** Raw input of an assistant reply; falls back to the preceding user message after reload. */
  const rawInputFor = (i: number): string =>
    messageRawInputs[i] || (messages[i - 1]?.role === "user" ? messages[i - 1].content : "");
  const restoredSourceType = (i: number): SourceType | undefined => {
    const raw = rawInputFor(i);
    if (!raw) return undefined;
    const t = isForeignTreatyText(raw) ? "foreign" : detectSourceType(normalizeAbbreviations(raw));
    // Only foreign results are restored (the picker); Hebrew rows keep prior behaviour.
    return isForeignSourceType(t) ? t : undefined;
  };
  // "Did you mean?" suggestion state
  const [pendingSuggestion, setPendingSuggestion] = useState<{
    suggestion: VerifiedSourceMatch;
    rawInput: string;
    normalized: string;
    sourceType: SourceType;
    sourceLabel: string;
    telemetry?: CostTelemetry;
    submission?: CitationSubmission;
  } | null>(null);
  // Pending bill type selection — when a bill is detected but user didn't specify הכנסת/הממשלה
  const [pendingBillType, setPendingBillType] = useState<{
    rawText: string;
    normalized: string;
    sourceType: SourceType;
    sourceLabel: string;
    newMessages: Message[];
    telemetry?: CostTelemetry;
    submission?: CitationSubmission;
  } | null>(null);
  // Pending treaty type selection — multilateral or bilateral
  const [pendingTreatyType, setPendingTreatyType] = useState<{
    rawText: string;
    normalized: string;
    sourceType: SourceType;
    sourceLabel: string;
    newMessages: Message[];
    telemetry?: CostTelemetry;
    submission?: CitationSubmission;
  } | null>(null);
  const [citationRefreshKey, setCitationRefreshKey] = useState(0);
  const [qaRefreshKey, setQaRefreshKey] = useState(0);
  const [qaExternalResult, setQaExternalResult] = useState<
    | { question: string; result: any; taskMode: "research" | "case_summary" | "academic_writing" }
    | { question: string; sourcesPayload: any; taskMode: "legal_source_search" }
    | { question: string; v1Payload: { answer: string; footnotes: any[] }; taskMode: "research" }
    | null
  >(null);
  const [qaExternalJob, setQaExternalJob] = useState<
    { id: string; mode: "answer" | "sources"; at: number } | null
  >(null);
  const [academicResumeSignal, setAcademicResumeSignal] = useState<number>(0);
  const [academicResumeFallback, setAcademicResumeFallback] = useState<{ question: string; result: any } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Clear any pinned history result when the active project changes, so a
  // historical result from project A does not bleed into project B.
  const lastProjectIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (lastProjectIdRef.current === undefined) {
      lastProjectIdRef.current = projectId ?? null;
      return;
    }
    if (lastProjectIdRef.current !== (projectId ?? null)) {
      lastProjectIdRef.current = projectId ?? null;
      setQaExternalResult(null);
    }
  }, [projectId]);
  const chatEndRef = useRef<HTMLDivElement>(null);
  
  
  const { user, isAdmin, isAdminResolved, loading: authLoading, signOut } = useAuth();
  // The legal assistant is admin-only for now; everyone else is held on the citation tabs.
  const mode = effectiveAppMode(requestedMode, !!isAdmin);
  const { conversationId } = useParams<{ conversationId?: string }>();
  const location = useLocation();
  const legalAssistantLink = isLegalAssistantLink(conversationId, location.search);
  useEffect(() => {
    if (!legalAssistantLink || !isAdminResolved) return;
    if (isAdmin) setMode("legalqa");
    else if (conversationId) navigate("/app", { replace: true });
  }, [legalAssistantLink, conversationId, isAdmin, isAdminResolved]); // eslint-disable-line react-hooks/exhaustive-deps
  const [citationRetry, setCitationRetry] = useState<IndexCitationRetry | null>(null);
  const [citationStatus, setCitationStatus] = useState<{ requestId: string; isCurrent: () => boolean } | null>(null);
  const citationRetryRef = useRef<IndexCitationRetry | null>(null);
  const citationRetryBusy = useRef<object | null>(null);
  const citationRevision = useRef(0);
  const citationScope = useRef({ accountId: user?.id, projectId, mode });
  citationScope.current = { accountId: user?.id, projectId, mode };
  useEffect(() => {
    setMessages(prev => prev.map(m => m.bookEditionChoice || m.hebrewBookChoice ? { ...m, bookEditionChoice: undefined, bookEditionChoiceAccountId: undefined, hebrewBookChoice: undefined, hebrewBookChoiceAccountId: undefined } : m));
  }, [user?.id, projectId, mode]);

  const clearCitationRetry = () => {
    citationRevision.current += 1;
    citationRetryRef.current = null;
    setCitationRetry(null);
    setCitationStatus(null);
  };
  useEffect(() => {
    citationRevision.current += 1;
    citationRetryRef.current = null;
    setCitationRetry(null);
    setCitationStatus(null);
    citationRetryBusy.current = null;
    setLoading(false);
    setLoadingMessage(null);
    return () => { citationRevision.current += 1; citationRetryRef.current = null; };
  }, [user?.id, projectId, mode]);
  const { isOfficeAddin } = useOffice();
  const navigate = useNavigate();
  const subscription = useSubscription();
  const checkoutReady = useCitationCheckoutReady(user?.id);
  const [packsOpen, setPacksOpen] = useState(false);
  const packTrigger = useRef<HTMLElement | null>(null);
  const packPromptRef = useRef<HTMLDivElement>(null);
  const canChoosePack = !!user && checkoutReady === true && !isOfficeAddin;
  useEffect(() => { setPacksOpen(false); }, [user?.id, canChoosePack]);
  const showPacks = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!canChoosePack) return;
    packTrigger.current = event.currentTarget;
    setPacksOpen(true);
  };
  const paidPasses = useCitationPasses(user?.id);
  const { sourceQuota: meteredSourceQuota, quotaError: meteredQuotaError, referralPending, refreshQuota, freeRemaining } = useCitationSourceQuota(user?.id);
  const sourceQuota = isAdmin ? undefined : meteredSourceQuota;
  const quotaError = !isAdmin && meteredQuotaError;
  const growth = useCitationGrowth(
    !authLoading && !isAdmin && !isOfficeAddin && mode === "freetext" ? user?.id : undefined,
    projectId,
    !quotaError && (sourceQuota ? !sourceQuota.loading : !subscription.loading),
    messages[messages.length - 1],
  );
  const paidPass = paidPasses.resolved && !paidPasses.error ? activePassSummary(paidPasses.passes, Date.now(), freeRemaining) : null;
  const paidPassPending = !!user && !paidPasses.resolved;
  // Only a settled, unexpired pass replaces this label. A pending checkout
  // (including its background refresh) must leave the free balance visible.
  const trialRemaining = user && isAdminResolved && !isAdmin && !paidPass &&
    paidPasses.resolved && !paidPasses.error &&
    !quotaError && sourceQuota && !sourceQuota.loading && sourceQuota.remaining > 0
    ? sourceQuota.remaining : null;
  const sidebarPassLabel = !user || isOfficeAddin ? null
    : paidPassPending ? "בודקים חבילות…"
    : paidPasses.error ? "סטטוס החבילות לא זמין"
    : sidebarCitationPassLabel(paidPasses.passes);
  const sidebarPackBadges = user && !isOfficeAddin && paidPasses.resolved && !paidPasses.error ? activeCitationPackBadges(paidPasses.passes) : [];
  const quick = useQuickCitation({
    userId: user?.id, projectId, active: mode === "freetext" && !isOfficeAddin,
    onDraft: setInput,
    onSettled: () => {
      setCitationRefreshKey(k => k + 1);
      void refreshQuota();
      void paidPasses.refresh?.();
      void subscription.refresh?.();
    },
  });
  const quotaBlocksNew = !!sourceQuota && (sourceQuota.loading || sourceQuota.remaining <= 0);
  // Detached references can be saved even after the last paid unit is used.
  const freeReviewParts = quick.enabled && quotaBlocksNew && !sourceQuota?.loading
    ? splitQuickInput(input.trim()) : [];
  const quotaBlocksSend = quotaBlocksNew &&
    (!freeReviewParts.length || freeReviewParts.some(part => part.kind === "source"));
  const showTrialPackPrompt = canChoosePack && !paidPass && !quotaError &&
    !!sourceQuota && !sourceQuota.loading && sourceQuota.remaining === 0;
  useEffect(() => {
    if (showTrialPackPrompt && mode === "freetext" && !loading && messages[messages.length - 1]?.role === "assistant") {
      chatEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
    }
  }, [showTrialPackPrompt, mode, loading, messages]);
  const revealTrialPackPrompt = () => {
    const prompt = showTrialPackPrompt ? packPromptRef.current : null;
    if (!prompt) return false;
    prompt.scrollIntoView?.({ block: "nearest" });
    prompt.focus({ preventScroll: true });
    return true;
  };
  const { billingPeriodEndsAt, planMeta } = useCredits();

  const { log: logActivity } = useActivityLog();

  // Require authentication — redirect unauthenticated users to login (preserve ?addin=1)
  useEffect(() => {
    if (!authLoading && !user) {
      const params = new URLSearchParams(window.location.search);
      const addin = params.get("addin");
      const target = addin
        ? `/auth?mode=login&addin=${addin}`
        : "/auth?mode=login";
      navigate(target, { replace: true });
    }
  }, [user, authLoading, navigate]);

  // Load project-specific state when project changes
  useEffect(() => {
    try {
      const savedMessages = localStorage.getItem(getProjectKey(LS_KEY_MESSAGES_PREFIX, projectId));
      setMessages(savedMessages ? JSON.parse(savedMessages).map(({ role, content }: Message) => ({ role, content })) : []);
    } catch { setMessages([]); }
    setInput(localStorage.getItem(getProjectKey(LS_KEY_INPUT_PREFIX, projectId)) || "");
    setPendingVerification(null);
    setPendingSuggestion(null);
    setPendingBillType(null);
    setPendingTreatyType(null);
    setMessageSourceTypes({});
    setMessageRawInputs({});
  }, [projectId]);

  // Persist input to localStorage on every change
  useEffect(() => {
    localStorage.setItem(getProjectKey(LS_KEY_INPUT_PREFIX, projectId), input);
  }, [input, projectId]);

  // Persist messages to localStorage
  useEffect(() => {
    localStorage.setItem(getProjectKey(LS_KEY_MESSAGES_PREFIX, projectId), JSON.stringify(messages.map(({ role, content }) => ({ role, content }))));
  }, [messages, projectId]);

  useEffect(() => {
    if (messages.length === 0 && !loading && quick.review?.raw === undefined) return;
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading, quick.review?.raw, quick.review?.combined]);

  // Show loading spinner while auth is hydrating (prevents white screen in Word add-in)
  if (authLoading) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="w-9 h-9 border-[3px] border-muted border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  const accountLocal = async (rawInput: string, requestId = crypto.randomUUID(), guard?: () => boolean, verifiedSourceId?: string) => {
    const revision = citationRevision.current;
    const valid = () => citationRevision.current === revision &&
      citationScope.current.accountId === user?.id &&
      citationScope.current.projectId === projectId && citationScope.current.mode === mode &&
      (!guard || guard());
    try {
      if (referralPending && sourceQuota && !sourceQuota.loading && user?.id && verifiedSourceId) {
        const verified = await accountForReferralVerifiedSource(requestId, verifiedSourceId, user.id, valid);
        if (verified !== null) return verified;
      }
      await accountForLocalCitation(requestId, rawInput, valid);
      return null;
    } catch (error) {
      if (!valid()) throw Object.assign(new Error("CITATION_RETRY_STALE"), { handled: true });
      toast.error(error instanceof Error ? error.message : trialQuotaUnavailableMessage);
      throw Object.assign(error instanceof Error ? error : new Error(trialQuotaUnavailableMessage), { handled: true });
    }
  };

  const callAPI = async (userMessage: string, history: Message[], telemetry?: CostTelemetry, article?: { sourceType: SourceType; rawInput: string; manual?: boolean; manualChoice?: CitationManualChoice | null }, onSuccess?: (reply: string, isCurrent: () => boolean, historyRequestId?: string, typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution, groundedSourceType?: "article") => Promise<void> | void, submission?: CitationSubmission) => {
    if (quotaBlocksNew) {
      const message = sourceQuota?.loading ? trialQuotaUnavailableMessage : trialQuotaReachedMessage;
      if (!revealTrialPackPrompt()) toast.error(message);
      throw Object.assign(new Error(message), { handled: true });
    }
    // Bind to the render that started the outer handler, not whichever account
    // happens to be current after asynchronous classification/cache work.
    const scope = { accountId: user?.id, projectId, mode };
    if (citationScope.current.accountId !== scope.accountId || citationScope.current.projectId !== scope.projectId || citationScope.current.mode !== scope.mode) {
      throw Object.assign(new Error("CITATION_RETRY_STALE"), { handled: true });
    }
    clearCitationRetry();
    const revision = citationRevision.current;
    const isCurrent = () => citationRevision.current === revision &&
      citationScope.current.accountId === scope.accountId && citationScope.current.projectId === scope.projectId && citationScope.current.mode === scope.mode;
    const requestId = crypto.randomUUID();
    // Batch B: shared pure planner (same contract as runCitation; chat capabilities declared).
    // The selection tag is a routing marker only; it never belongs in the bound raw citation.
    const canonicalRaw = (article?.rawInput ?? userMessage).replace(/^\s*\[בחירת תוצאה\]\s*/, "");
    const evidence = planCitationEvidence(canonicalRaw,
      article?.manualChoice ?? (article?.manual ? citationManualChoice(article.sourceType) : null));
    const { pasted } = evidence;
    const planInput = { evidence, sourceType: article?.sourceType ?? null, input: article?.rawInput ?? canonicalRaw, isPinpoint: false, manual: !!article?.manual };
    const freeformBypassesPreserve = !article?.manual && !article?.manualChoice && foreignFreeformSourceType(canonicalRaw) !== null;
    const local = evidence.preserve && !freeformBypassesPreserve ? { origin: "preserve" as const, resolution: evidence.preserve } : planLocalCitation(planInput, CHAT_HOST);
    if ("resolution" in local) {
      if (local.origin !== "preserve") await accountLocal(canonicalRaw, requestId, isCurrent);
      if (local.origin !== "preserve") reportZeroWork(telemetry, "local_foreign_formatter", "deterministic");
      if (local.origin !== "statute_local" && !isCurrent()) throw Object.assign(new Error("CITATION_RETRY_STALE"), { handled: true });
      await onSuccess?.(local.resolution.reply, isCurrent, undefined, true, local.resolution);
      if (!isCurrent()) throw Object.assign(new Error("CITATION_RETRY_STALE"), { handled: true });
      return local.resolution.reply;
    }
    const plan = planTypedRequest({ ...planInput, statutePrep: local.statutePrep, canonicalRaw }, CHAT_HOST);
    const statuteRequest = plan.statutePrep?.request ?? null;
    const caseRequest = plan.caseRequest;
    let completed = false;
    const execute = async (retry?: CitationRetryDescriptor): Promise<string> => {
      const { data, errorInfo } = retry
        ? await retryCitationFunction<{ content?: string } & Record<string, unknown>>(retry, { isCitationResultCurrent: isCurrent })
        : await invokeFunction<{ content?: string } & Record<string, unknown>>(
        "citation-chat",
        {
          messages: [
            ...history.map((m) => ({ role: m.role, content: m.content })),
            { role: "user", content: (pasted.contract.manualChoice ? `[סיווג שיפוט ידני: ${JSON.stringify(pasted.contract.manualChoice)}]\n` : "") + userMessage },
          ],
          requestId,
          ...telemetryBody(telemetry),
          ...plan.extraBody,
          rawInput: canonicalRaw,
          pastedCitation: pasted.contract,
          ...(plan.foreignLookup ? { foreignLookup: plan.foreignLookup } : {}),
        },
        { projectId, isCitationResultCurrent: isCurrent },
      );

      if (!isCurrent()) throw Object.assign(new Error("CITATION_RETRY_STALE"), { handled: true });
      if (errorInfo) {
        if (errorInfo.requestId && !errorInfo.isInvalidInput && errorInfo.code !== TRIAL_SOURCE_LIMIT) {
          setCitationStatus({ requestId: errorInfo.requestId, isCurrent });
        }
        if (errorInfo.citationRetry && onSuccess) {
          const descriptor = errorInfo.citationRetry;
          const offer = { descriptor, run: () => execute(descriptor), isCurrent };
          citationRetryRef.current = offer;
          setCitationRetry(offer);
        }
        toast.error(errorInfo.message, {
          description: errorInfo.isInvalidInput ? "לא נוצל שימוש מהמכסה." : undefined,
        });
        const err = new Error(errorInfo.code || `HTTP_${errorInfo.status ?? "ERR"}`) as Error & {
          isInvalidInput?: boolean;
          handled?: boolean;
          userMessage?: string;
        };
        err.isInvalidInput = errorInfo.isInvalidInput;
        err.handled = true;
        err.userMessage = errorInfo.message;
        throw err;
      }

      // Server signaled it auto-refunded the credit (e.g. AI returned a refusal).
      if (handleRefundResponse(data)) submission?.refunded();

      const resolved = resolveCitationResponse(plan, data ?? null, CHAT_HOST);
      // Terminal typed outcomes never fall through; legacy handoff keeps generic content.
      let reply = resolved.kind === "terminal" ? resolved.resolution.reply : ((data?.content as string) || "אירעה שגיאה בעיבוד הבקשה.");
      if (resolved.kind !== "terminal" && article?.sourceType === "article" && typeof data?.content === "string") {
        const validation = validateHebrewArticleResponse(data.content, canonicalRaw, data.hebrewArticleValidation);
        const summary = getMissingFieldsSummary(validation.effectiveSourceType ?? "article", validation.missingFields);
        if (summary && !/⚠️/.test(reply)) reply += `\n⚠️ ${summary}`;
        const suggestion = typeof data?.hebrewArticleSuggestion === "string" ? data.hebrewArticleSuggestion.trim() : "";
        if (suggestion && validation.missingFields.length) reply += `\n${UNVERIFIED_ARTICLE_SUGGESTION_LABEL}\n${suggestion}`;
      }
      const safety = resolved.kind === "terminal" && resolved.origin === "safety";
      if (!completed) {
        completed = true;
        const historyRequestId = typeof data?.requestId === "string" &&
          ["available", "unconfirmed"].includes(String(data.recoveryAvailability)) ? data.requestId : undefined;
        const groundedSourceType = !article?.manual && resolved.kind === "legacy"
          ? getGroundedJournalType(article?.sourceType, pasted.contract.rawInput, data)
          : undefined;
        await onSuccess?.(reply, isCurrent, historyRequestId, plan.kind === "typed" || !!statuteRequest || !!safety || !!caseRequest,
          resolved.kind === "terminal" ? resolved.resolution : undefined, groundedSourceType);
      }
      if (!isCurrent()) throw Object.assign(new Error("CITATION_RETRY_STALE"), { handled: true });
      return reply;
    };
    return execute();
  };

  const startCitationRetry = async (offer: IndexCitationRetry) => {
    if (citationRetryBusy.current || citationRetryRef.current !== offer || !offer.isCurrent() || quotaBlocksNew) return;
    const ticket = {};
    citationRetryBusy.current = ticket;
    citationRetryRef.current = null;
    setCitationRetry(null);
    setCitationStatus(null);
    setPendingBillType(null);
    setPendingTreatyType(null);
    setPendingSuggestion(null);
    setLoading(true);
    try { await offer.run(); }
    catch (error) {
      if (!(error as { handled?: boolean })?.handled) toast.error("לא ניתן היה להשלים את הבקשה.");
    } finally {
      if (citationRetryBusy.current === ticket) citationRetryBusy.current = null;
      if (offer.isCurrent()) {
        setLoading(false);
        setLoadingMessage(null);
      }
    }
  };


  const saveVerifiedSource = async (
    rawInput: string,
    fullCitation: string,
    sourceType: string | null,
    yearPrefs?: YearPreferences,
    telemetry?: CostTelemetry,
    isCurrent: () => boolean = () => true,
  ) => {
    try {
      if (!isCurrent()) return;
      const result = await ensureVerifiedSources(
        [{
          rawInput,
          fullCitation,
          sourceType,
          verifiedBy: user?.id,
          autoVerified: true,
          yearPreferences: yearPrefs,
          telemetry,
        }],
      );
      if (!isCurrent()) return;
      if (result.invalid > 0) {
        toast.warning("המקור נשמר לבדיקת אדמין – אימות AI זיהה חוסר עקביות");
      } else if (result.skipped > 0) {
        // Already exists
      } else if (result.added > 0) {
        toast.success("המקור אומת ונשמר בהצלחה");
      }
    } catch { /* silent */ }
  };

  const handleIntegrityConfirm = async (prefs: YearPreferences) => {
    if (!pendingVerification) return;
    const { rawInput, fullCitation, sourceType, reply, telemetry } = pendingVerification;
    const adjustedCitation = applyYearPreferences(fullCitation, prefs);
    await saveVerifiedSource(rawInput, adjustedCitation, sourceType, prefs, telemetry);

    // Update the displayed message to reflect the adjusted citation
    const adjustedReply = applyYearPreferences(reply, prefs);
    setMessages((prev) => {
      const updated = [...prev];
      // Find the last assistant message and update it
      for (let i = updated.length - 1; i >= 0; i--) {
        if (updated[i].role === "assistant") {
          updated[i] = { ...updated[i], content: adjustedReply };
          break;
        }
      }
      return updated;
    });

    setPendingVerification(null);
  };

  const handleIntegrityCancel = async () => {
    if (!pendingVerification) return;
    // Save with defaults (both years present)
    const { rawInput, fullCitation, sourceType, telemetry } = pendingVerification;
    await saveVerifiedSource(rawInput, fullCitation, sourceType, { hasHebrewYear: true, hasGregorianYear: true }, telemetry);
    setPendingVerification(null);
  };

  const handleBillTypeSelect = async (billType: BillPublicationType) => {
    if (!pendingBillType) return;
    const { rawText, normalized, sourceType, sourceLabel, newMessages, telemetry, submission } = pendingBillType;
    setPendingBillType(null);
    setLoading(true);

    let citationStale = false;
    try {
      // Inject bill type info into the prompt
      const billTypeHint = billType
        ? `\n[סוג חוברת: ה"ח ${billType}]`
        : '\n[סוג חוברת: ה"ח (ללא ציון סוג)]';

      let prompt = normalized;
      if (sourceType !== "unknown") {
        const engineHint = buildEnginePromptHint(sourceType);
        prompt = `[סיווג אוטומטי: ${sourceLabel}]${billTypeHint}\n${engineHint}${normalized}`;
      }

      const fullRawInput = buildFullRawInput(rawText, messages);
      const verifiedMatch = await findVerifiedSourceMatch(normalized);

      if (verifiedMatch) {
        const normalizedSourceName = normalizeAbbreviations(verifiedMatch.source_name).toLowerCase();
        const isDirectVerifiedMatch = normalizedSourceName.includes(normalized) ||
          normalizedSourceName === normalized ||
          normalized.includes(normalizedSourceName);

        if (isDirectVerifiedMatch) {
          const verifiedCategory = getVerifiedCategoryLabel(
            classifyVerifiedSource({
              rawInput: verifiedMatch.source_name,
              fullCitation: verifiedMatch.full_citation,
              sourceType: verifiedMatch.source_type,
            })
          );
          const verifiedReply = (await accountLocal(rawText, undefined, undefined, verifiedMatch.id)) ?? verifiedMatch.full_citation;
          const assistant: Message = { role: "assistant", content: `✓ מקור מאומת\n🏷️ ${verifiedCategory}\n${verifiedReply}` };
          submission?.result(assistant);
          setMessages([...newMessages, assistant]);
          if (!isAdmin && !sourceQuota) await subscription.incrementCount();
          setLoading(false);
          return;
        }
      }

      const onCitationSuccess = async (reply: string, isCurrent: () => boolean, historyRequestId?: string, typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution) => {
        const assistantIndex = newMessages.length;

        const validation = validateAIResponse(reply, sourceType as SourceType);
        let finalReply = reply;
        if (!validation.isComplete && validation.missingFields.length > 0) {
          const summary = getMissingFieldsSummary(validation.effectiveSourceType ?? (sourceType as SourceType), validation.missingFields);
          if (summary && !/⚠️/.test(reply)) {
            finalReply = `${reply}\n⚠️ ${summary}`;
          }
        }

        const assistant: Message = { role: "assistant", content: finalReply, completion: resolution?.completion, pastedCitation: resolution?.pastedCitation, foreignChoice: resolution?.foreignChoice, bookEditionChoice: resolution?.bookEditionChoice, bookEditionChoiceAccountId: user?.id, hebrewBookChoice: resolution?.hebrewBookChoice, hebrewBookChoiceAccountId: user?.id, countryQuestion: resolution?.countryQuestion };
        submission?.result(assistant, resolution?.status);
        setMessages([...newMessages, assistant]);
        setMessageSourceTypes((prev) => ({ ...prev, [assistantIndex]: sourceType as SourceType }));
        setMessageRawInputs((prev) => ({ ...prev, [assistantIndex]: rawText }));
        // Credit already charged server-side by citation-chat (no frontend double-charge).

        const extractedCitation = extractCitationFromResponse(reply);
        if (!resolution?.bookEditionChoice && !resolution?.hebrewBookChoice) saveCitationHistoryRecord({
          raw_input: fullRawInput,
          formatted_output: extractedCitation || reply,
          source_type: sourceType !== "unknown" ? sourceLabel : null,
          user_id: user?.id || null,
          project_id: currentProject?.id || null,
        }, historyRequestId, isCurrent).then(() => { if (isCurrent()) setCitationRefreshKey(k => k + 1); }).catch(() => { if (isCurrent()) toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה. אפשר להעתיק אותו ולבדוק את מצב הבקשה במסך השחזור."); });

        // A list of options is not a citation: never verify it, and never hold the chat busy while the user chooses.
        const isVerifiedClean = !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice && !resolution?.foreignChoice && !/\[חסר:/.test(reply) && !/⚠️/.test(reply);
        const isFragment = !extractedCitation || extractedCitation.length < 10;
        if (isVerifiedClean && !isFragment) {
          await saveVerifiedSource(fullRawInput, extractedCitation, sourceType !== "unknown" ? sourceLabel : null, undefined, telemetry, isCurrent);
        }
      };
      await callAPI(prompt, messages, telemetry, { sourceType, rawInput: normalized }, onCitationSuccess, submission);
    } catch (err) {
      if ((err as { message?: string })?.message === "CITATION_RETRY_STALE") { citationStale = true; return; }
      submission?.error();

      // Keep the same pending choice/history for a manual retry. An error
      // bubble in model history would silently create a different request.
      setPendingBillType({ rawText, normalized, sourceType, sourceLabel, newMessages, telemetry, submission });
    } finally {
      if (!citationStale) {
        setLoading(false);
      }
    }
  };

  const handleTreatyTypeSelect = async (treatyType: TreatySigningType) => {
    if (!pendingTreatyType) return;
    const { rawText, normalized, sourceType, sourceLabel, newMessages, telemetry, submission } = pendingTreatyType;
    setPendingTreatyType(null);
    setLoading(true);

    let citationStale = false;
    try {
      const treatyHint = treatyType === "multilateral"
        ? '\n[סוג אמנה: רב-צדדית – "נפתחה לחתימה ב-{שנה}"]'
        : '\n[סוג אמנה: דו-צדדית – "נחתמה ב-{שנה}"]';

      let prompt = normalized;
      if (sourceType !== "unknown") {
        const engineHint = buildEnginePromptHint(sourceType);
        prompt = `[סיווג אוטומטי: ${sourceLabel}]${treatyHint}\n${engineHint}${normalized}`;
      }

      const fullRawInput = buildFullRawInput(rawText, messages);
      const onCitationSuccess = async (reply: string, isCurrent: () => boolean, historyRequestId?: string, typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution) => {
        const assistantIndex = newMessages.length;

        const validation = validateAIResponse(reply, sourceType as SourceType);
        let finalReply = reply;
        if (!validation.isComplete && validation.missingFields.length > 0) {
          const summary = getMissingFieldsSummary(validation.effectiveSourceType ?? (sourceType as SourceType), validation.missingFields);
          if (summary && !/⚠️/.test(reply)) {
            finalReply = `${reply}\n⚠️ ${summary}`;
          }
        }

        const assistant: Message = { role: "assistant", content: finalReply, completion: resolution?.completion, pastedCitation: resolution?.pastedCitation, foreignChoice: resolution?.foreignChoice, bookEditionChoice: resolution?.bookEditionChoice, bookEditionChoiceAccountId: user?.id, hebrewBookChoice: resolution?.hebrewBookChoice, hebrewBookChoiceAccountId: user?.id, countryQuestion: resolution?.countryQuestion };
        submission?.result(assistant, resolution?.status);
        setMessages([...newMessages, assistant]);
        setMessageSourceTypes((prev) => ({ ...prev, [assistantIndex]: sourceType as SourceType }));
        setMessageRawInputs((prev) => ({ ...prev, [assistantIndex]: rawText }));
        // Credit already charged server-side by citation-chat (no frontend double-charge).

        const extractedCitation = extractCitationFromResponse(reply);
        if (!resolution?.bookEditionChoice && !resolution?.hebrewBookChoice) saveCitationHistoryRecord({
          raw_input: fullRawInput,
          formatted_output: extractedCitation || reply,
          source_type: sourceType !== "unknown" ? sourceLabel : null,
          user_id: user?.id || null,
          project_id: currentProject?.id || null,
        }, historyRequestId, isCurrent).then(() => { if (isCurrent()) setCitationRefreshKey(k => k + 1); }).catch(() => { if (isCurrent()) toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה. אפשר להעתיק אותו ולבדוק את מצב הבקשה במסך השחזור."); });

        // A list of options is not a citation: never verify it, and never hold the chat busy while the user chooses.
        const isVerifiedClean = !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice && !resolution?.foreignChoice && !/\[חסר:/.test(reply) && !/⚠️/.test(reply);
        const isFragment = !extractedCitation || extractedCitation.length < 10;
        if (isVerifiedClean && !isFragment) {
          await saveVerifiedSource(fullRawInput, extractedCitation, sourceType !== "unknown" ? sourceLabel : null, undefined, telemetry, isCurrent);
        }
      };
      await callAPI(prompt, messages, telemetry, { sourceType, rawInput: normalized }, onCitationSuccess, submission);
    } catch (err) {
      if ((err as { message?: string })?.message === "CITATION_RETRY_STALE") { citationStale = true; return; }
      submission?.error();

      setPendingTreatyType({ rawText, normalized, sourceType, sourceLabel, newMessages, telemetry, submission });
    } finally {
      if (!citationStale) {
        setLoading(false);
      }
    }
  };

  const handleSuggestionAccept = async () => {
    if (!pendingSuggestion || loading || quotaBlocksNew) return;
    const { suggestion, rawInput, telemetry, submission } = pendingSuggestion;
    setLoading(true);
    let serverCitation: string | null;
    try { serverCitation = await accountLocal(rawInput, undefined, undefined, suggestion.id); }
    catch { submission?.error(); return; }
    finally { setLoading(false); }
    reportZeroWork(telemetry, "client_verified_store");
    const verifiedReply = serverCitation ?? suggestion.full_citation;
    const verifiedCategory = getVerifiedCategoryLabel(
      classifyVerifiedSource({
        rawInput: suggestion.source_name,
        fullCitation: suggestion.full_citation,
        sourceType: suggestion.source_type,
      })
    );

    const assistant: Message = { role: "assistant", content: `✓ מקור מאומת\n🏷️ ${verifiedCategory}\n${verifiedReply}` };
    submission?.result(assistant);
    setMessages((prev) => [...prev, assistant]);
    if (!isAdmin && !sourceQuota) void subscription.incrementCount();
    supabase.from("citation_history").insert([{
      raw_input: rawInput,
      formatted_output: verifiedReply,
      source_type: suggestion.source_type || null,
      is_verified: true,
      user_id: user?.id || null,
      project_id: currentProject?.id || null,
    }]).then(() => { setCitationRefreshKey(k => k + 1); });
    setPendingSuggestion(null);
  };

  const handleSuggestionReject = async () => {
    if (!pendingSuggestion) return;
    const { rawInput, normalized, sourceType, sourceLabel, telemetry, submission } = pendingSuggestion;
    setPendingSuggestion(null);
    setLoading(true);
    let citationStale = false;
    try {
      let prompt = normalized;
      if (sourceType !== "unknown") {
        const engineHint = buildEnginePromptHint(sourceType as SourceType);
        prompt = `[סיווג אוטומטי: ${sourceLabel}]\n${engineHint}${normalized}`;
      }
      const onCitationSuccess = async (reply: string, isCurrent: () => boolean, historyRequestId?: string, _typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution, groundedSourceType?: "article") => {
        const assistantIndex = messages.length;
        const extractedCitation = extractCitationFromResponse(reply);
        const bylineOnly = isJournalCoverBylineStub(rawInput, extractedCitation);
        const { type: effectiveSourceType, label: effectiveSourceLabel } = getCitationResultType(groundedSourceType ?? (resolution?.sourceType === "book" ? "book" : sourceType), extractedCitation);
        const assistant: Message = { role: "assistant", content: bylineOnly ? "⚠️ לא נוצר אזכור מלא למאמר. נסו שוב עם שם המחבר וכותרת המאמר." : reply, completion: resolution?.completion, pastedCitation: resolution?.pastedCitation, foreignChoice: resolution?.foreignChoice, bookEditionChoice: resolution?.bookEditionChoice, bookEditionChoiceAccountId: user?.id, hebrewBookChoice: resolution?.hebrewBookChoice, hebrewBookChoiceAccountId: user?.id, countryQuestion: resolution?.countryQuestion };
        submission?.result(assistant, resolution?.status);
        setMessages((prev) => [...prev, assistant]);
        setMessageSourceTypes((prev) => ({ ...prev, [assistantIndex]: effectiveSourceType }));
        setMessageRawInputs((prev) => ({ ...prev, [assistantIndex]: rawInput }));
        // Credit already charged server-side by citation-chat (no frontend double-charge).

        if (!bylineOnly && !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice) saveCitationHistoryRecord({
          raw_input: rawInput,
          formatted_output: extractedCitation || reply,
          source_type: effectiveSourceLabel,
          user_id: user?.id || null,
          project_id: currentProject?.id || null,
        }, historyRequestId, isCurrent).then(() => { if (isCurrent()) setCitationRefreshKey(k => k + 1); }).catch(() => { if (isCurrent()) toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה. אפשר להעתיק אותו ולבדוק את מצב הבקשה במסך השחזור."); });

        // A list of options is not a citation: never verify it, and never hold the chat busy while the user chooses.
        const isVerifiedClean = !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice && !resolution?.foreignChoice && !/\[חסר:/.test(reply) && !/⚠️/.test(reply);
        const isFragment = bylineOnly || !extractedCitation || extractedCitation.length < 10 || /^\d+\.?$/.test(extractedCitation.trim());
        if (isVerifiedClean && !isFragment) {
          await saveVerifiedSource(rawInput, extractedCitation, effectiveSourceLabel, undefined, telemetry, isCurrent);
        }
      };
      await callAPI(prompt, messages, telemetry, { sourceType, rawInput: normalized }, onCitationSuccess, submission);
    } catch (err) {
      if ((err as { message?: string })?.message === "CITATION_RETRY_STALE") { citationStale = true; return; }
      submission?.error();

      setPendingSuggestion(pendingSuggestion);
    } finally {
      if (!citationStale) {
        setLoading(false);
      }
    }
  };

  const handleSend = async (submission?: CitationSubmission) => {
    const rawText = input.trim();
    if (!rawText || loading) return;
    if (quotaBlocksNew) {
      if (!revealTrialPackPrompt()) toast.error(sourceQuota?.loading ? trialQuotaUnavailableMessage : trialQuotaReachedMessage);
      return;
    }

    // Pre-validate: prevent charging credits for gibberish / empty / non-legal input.
    const validation = validateCitationInput(rawText);
    if (!validation.valid) {
      submission?.error();
      toast.error(validation.messageHe || "לא ניתן לעבד את הבקשה כי לא זוהה טקסט משפטי ברור לאזכור.", {
        description: "לא נוצל שימוש מהמכסה.",
      });
      return;
    }

    const PINPOINT_RE = /(?:סעיף|ס['׳']|פסקה|פס['׳']|עמ['׳']|לפסק\s+דינ[וה]\s+של|בעמ['׳']|שם,|פיסקה|השופט[ת]?\s|הנשיא[ה]?\s)/;
    if (!isAdmin && !sourceQuota && !subscription.loading && subscription.isLimitReached) {
      submission?.error();
      return;
    }

    // Step 1: Normalize abbreviations (sync)
    const normalized = normalizeAbbreviations(rawText);

    // Show normalization info to user if text was changed
    if (normalized !== rawText) {
      toast.info("קיצורים תוקנו אוטומטית לפורמט תקני", { duration: 3000 });
    }

    // Optimistically render the user bubble + loading state IMMEDIATELY,
    // before the async LLM classifier call, so the UI feels responsive.
    setInput("");
    const newMessages: Message[] = [
      ...messages,
      { role: "user", content: rawText.replace(/\[בחירת תוצאה\]\s*/g, '') },
    ];
    setMessages(newMessages);
    setLoadingMessage("🔎 מזהה סוג מקור...");
    setLoading(true);

    // Step 2: Detect source type — hybrid regex + Gemini classifier
    // One telemetry action per wizard submission (attribution only).
    const tel = sourceTelemetry(newTelemetryBatch("uniform_citation"));
    const pasted = preparePastedCitation(rawText.replace(/^\s*\[בחירת תוצאה\]\s*/, ""));
    const freeformType = foreignFreeformSourceType(rawText);
    const resolved = needsNeutralDocketLookup(pasted.contract)
      ? { sourceType: "unknown" as SourceType, source: "regex" as const }
      : freeformType
      ? { sourceType: freeformType, source: "regex" as const }
      : pasted.local || pasted.contract.sourceKind === "case" && pasted.contract.route === "foreign"
      ? { sourceType: pasted.country ? (pasted.country.family === "case" ? "foreign_case_other" : "foreign") : pasted.detection?.sourceType ?? (pasted.contract.jurisdiction === "US" ? "foreign_case_us" : "foreign_case_other") as SourceType, source: "regex" as const }
      : await resolveSourceType(normalized, tel);
    const sourceType = resolved.sourceType;
    const sourceLabel = SOURCE_TYPE_LABELS[sourceType];
    if (resolved.source === "llm" && resolved.llm) {
      console.log(`[classifier] LLM override → ${sourceType} (${resolved.llm.confidence}): ${resolved.llm.reason}`);
    }

    // Build enhanced prompt with classification info + engine hints
    let prompt = normalized;
    if (sourceType !== "unknown") {
      const engineHint = buildEnginePromptHint(sourceType);
      prompt = `[סיווג אוטומטי: ${sourceLabel}]\n${engineHint}${normalized}`;
    }

    // Check if this is a bill and user didn't specify הכנסת or הממשלה
    const isBillSource = sourceType === "bill" || (sourceType === "basic_law" && /הצעת/.test(rawText));
    const hasExplicitBillType = /הכנסת|הממשלה/.test(rawText);
    if (isBillSource && !hasExplicitBillType) {
      setLoading(false);
      setLoadingMessage(null);
      submission?.partial();
      setPendingBillType({ rawText, normalized, sourceType: sourceType as SourceType, sourceLabel, newMessages, telemetry: tel, submission });
      return;
    }

    // Check if this is a treaty and user didn't specify type
    const isTreatySource = sourceType === "treaty";
    const hasExplicitTreatyType = /נפתחה לחתימה|נחתמה ב|רב[- ]?צדדית|דו[- ]?צדדית/.test(rawText);
    if (isTreatySource && !hasExplicitTreatyType) {
      setLoading(false);
      setLoadingMessage(null);
      submission?.partial();
      setPendingTreatyType({ rawText, normalized, sourceType: sourceType as SourceType, sourceLabel, newMessages, telemetry: tel, submission });
      return;
    }

    // Update loading message based on query type (loading was already turned on optimistically)
    const isCaseLawQuery = sourceType === "case_law_published" || sourceType === "case_law_database";
    if (isCaseLawQuery) {
      setLoadingMessage("🔍 מחפש פרטי פסק דין...");
    } else {
      setLoadingMessage(null);
    }

    let citationStale = false;
    try {
      const fullRawInput = buildFullRawInput(rawText, messages);
      const isPinpoint = PINPOINT_RE.test(rawText);
      const verifiedMatch = pasted.local || needsNeutralDocketLookup(pasted.contract) || !!parseUkSupremeLocator(pasted.contract.rawInput) || needsBoundBookLookup(sourceType, normalized) || sourceType === "primary_legislation" ? null : compatibleArticleCache(sourceType, normalized, await findVerifiedSourceMatch(normalized));

      // Short-circuit only for direct/canonical verified matches — aliases go through suggestion UI
      if (verifiedMatch && !isPinpoint) {
        const normalizedSourceName = normalizeAbbreviations(verifiedMatch.source_name).toLowerCase();
        const comparableInput = sourceType === "foreign_journal_article" ? normalized.toLowerCase() : normalized;
        const isDirectVerifiedMatch = normalizedSourceName.includes(comparableInput) ||
          normalizedSourceName === comparableInput ||
          comparableInput.includes(normalizedSourceName);

        if (isDirectVerifiedMatch) {
          const verifiedCategory = getVerifiedCategoryLabel(
            classifyVerifiedSource({
              rawInput: verifiedMatch.source_name,
              fullCitation: verifiedMatch.full_citation,
              sourceType: verifiedMatch.source_type,
            })
          );
          const verifiedReply = (await accountLocal(rawText, undefined, undefined, verifiedMatch.id)) ?? verifiedMatch.full_citation;
          const assistant: Message = { role: "assistant", content: `✓ מקור מאומת\n🏷️ ${verifiedCategory}\n${verifiedReply}` };
          submission?.result(assistant);
          setMessages([...newMessages, assistant]);
          reportZeroWork(tel, "client_verified_store");
          if (!isAdmin && !sourceQuota) await subscription.incrementCount();

          supabase.from("citation_history").insert([{
            raw_input: fullRawInput,
            formatted_output: verifiedReply,
            source_type: verifiedMatch.source_type || (sourceType !== "unknown" ? sourceLabel : null),
            is_verified: true,
            user_id: user?.id || null,
            project_id: currentProject?.id || null,
          }]).then(() => { setCitationRefreshKey(k => k + 1); });
          return;
        }
      }

      // Check for similar (fuzzy) verified source match
      if (!isPinpoint && !pasted.local) {
        const similarMatch = needsNeutralDocketLookup(pasted.contract) || needsBoundBookLookup(sourceType, normalized) || sourceType === "primary_legislation" ? null : compatibleArticleCache(sourceType, normalized, verifiedMatch ?? await findSimilarVerifiedSource(normalized));
        if (similarMatch) {
          submission?.partial();
          setPendingSuggestion({
            submission,
            suggestion: similarMatch,
            rawInput: rawText,
            normalized,
            sourceType: sourceType as SourceType,
            sourceLabel,
            telemetry: tel,
          });
          setLoading(false);
          return;
        }
      }

      // If pinpoint + verified match found, inject verified source as hint into prompt
      if (isPinpoint && verifiedMatch) {
        const verifiedCategory = getVerifiedCategoryLabel(
          classifyVerifiedSource({
            rawInput: verifiedMatch.source_name,
            fullCitation: verifiedMatch.full_citation,
            sourceType: verifiedMatch.source_type,
          })
        );
        prompt = `${prompt}\n\n══ מקור מאומת (${verifiedCategory}) ══\nהשתמש בפרטים הבאים מהמקור המאומת כדי להשלים את האזכור:\nשם: ${verifiedMatch.source_name}\nאזכור מלא: ${verifiedMatch.full_citation}\n══════════════════════════════════`;
      }

      const onCitationSuccess = async (reply: string, isCurrent: () => boolean, historyRequestId?: string, typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution, groundedSourceType?: "article") => {
        const assistantIndex = newMessages.length;

        // Display, history and verification use the same result classification.
        const extractedCitation = extractCitationFromResponse(reply);
        const bylineOnly = isJournalCoverBylineStub(rawText, extractedCitation);
        const { type: effectiveSourceType, label: effectiveSourceLabel } = getCitationResultType(groundedSourceType ?? (resolution?.sourceType === "book" ? "book" : sourceType), extractedCitation);

        // Post-response validation using the citation engine
        let finalReply = reply;
        // The article adapter already validates structured fields. Re-parsing its
        // display markers as generic model text would report false missing fields.
        if (effectiveSourceType !== "foreign_journal_article" && effectiveSourceType !== "article" && !typed && !resolution?.hebrewBookChoice) {
          const validation = validateAIResponse(reply, effectiveSourceType);
          if (!validation.isComplete && validation.missingFields.length > 0) {
            const summary = getMissingFieldsSummary(validation.effectiveSourceType ?? effectiveSourceType, validation.missingFields);
            if (summary && !/⚠️/.test(reply)) {
              finalReply = `${reply}\n⚠️ ${summary}`;
            }
          }
        }

        const assistant: Message = { role: "assistant", content: bylineOnly ? "⚠️ לא נוצר אזכור מלא למאמר. נסו שוב עם שם המחבר וכותרת המאמר." : finalReply, completion: resolution?.completion, pastedCitation: resolution?.pastedCitation, foreignChoice: resolution?.foreignChoice, bookEditionChoice: resolution?.bookEditionChoice, bookEditionChoiceAccountId: user?.id, hebrewBookChoice: resolution?.hebrewBookChoice, hebrewBookChoiceAccountId: user?.id, countryQuestion: resolution?.countryQuestion };
        submission?.result(assistant, resolution?.status);
        setMessages([...newMessages, assistant]);
        setMessageSourceTypes((prev) => ({ ...prev, [assistantIndex]: effectiveSourceType }));
        setMessageRawInputs((prev) => ({ ...prev, [assistantIndex]: rawText }));
        // Credit already charged server-side by citation-chat (no frontend double-charge).

        // Save only the extracted citation when the response includes display wrappers.
        const citationPayload = {
          raw_input: fullRawInput,
          formatted_output: extractedCitation || reply,
          source_type: effectiveSourceLabel,
          user_id: user?.id || null,
          project_id: currentProject?.id || null,
        };

        if (!bylineOnly && !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice) saveCitationHistoryRecord(citationPayload, historyRequestId, isCurrent).then(() => { if (isCurrent()) setCitationRefreshKey(k => k + 1); }).catch(() => { if (isCurrent()) toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה. אפשר להעתיק אותו ולבדוק את מצב הבקשה במסך השחזור."); });
        if (!bylineOnly) logActivity("יצירת אזכור", { source_type: effectiveSourceLabel ?? sourceLabel, raw_input: fullRawInput.slice(0, 100) });

        // Only verify if we have a real, complete citation (not a fragment, not missing data)
        // A list of options is not a citation: never verify it, and never hold the chat busy while the user chooses.
        const isVerifiedClean = !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice && !resolution?.foreignChoice && !/\[חסר:/.test(reply) && !/⚠️/.test(reply);
        const isFragment = bylineOnly || !extractedCitation || extractedCitation.length < 10 || /^\d+\.?$/.test(extractedCitation.trim());
        // Don't save pinpoint references to verified sources — they are specific references, not master records

        if (isVerifiedClean && !isFragment && !isPinpoint) {
          const isLegislation = isLegislationInput(fullRawInput) || isLegislationInput(extractedCitation);

          if (isLegislation) {
            const lawName = extractLawNameFromInput(fullRawInput) || extractLawNameFromInput(extractedCitation);
            // Split into words for better matching (same as autocomplete)
            const words = lawName.split(/[\s\-:]+/).filter(w => w.length >= 2);
            const orConditions = words.map(w => `source_name.ilike.%${w}%`).join(',');

            const { data: existingSources } = await supabase
              .from("verified_sources")
              .select("metadata, verification_status")
              .or(orConditions)
              .limit(1);
            if (!isCurrent()) return;

            const existing = existingSources?.[0];
            const existingMeta = existing?.metadata as Record<string, unknown> | null;

            if (existing?.verification_status === "verified") {
              // Source is already verified — use stored preferences silently, skip the card
              const prefs: YearPreferences = {
                hasHebrewYear: (existingMeta?.hasHebrewYear as boolean) ?? true,
                hasGregorianYear: (existingMeta?.hasGregorianYear as boolean) ?? true,
              };
              const adjustedCitation = applyYearPreferences(extractedCitation, prefs);
              await saveVerifiedSource(fullRawInput, adjustedCitation, citationPayload.source_type, prefs, tel, isCurrent);
            } else if (existingMeta && ("hasHebrewYear" in existingMeta)) {
              // Has year preferences but not fully verified — still use silently
              const prefs: YearPreferences = {
                hasHebrewYear: existingMeta.hasHebrewYear as boolean ?? true,
                hasGregorianYear: existingMeta.hasGregorianYear as boolean ?? true,
              };
              const adjustedCitation = applyYearPreferences(extractedCitation, prefs);
              await saveVerifiedSource(fullRawInput, adjustedCitation, citationPayload.source_type, prefs, tel, isCurrent);
            } else {
              // New law — show the Publication Integrity Card
              setPendingVerification({
                lawName,
                rawInput: fullRawInput,
                fullCitation: extractedCitation,
                sourceType: citationPayload.source_type,
                reply,
                telemetry: tel,
              });
            }
          } else {
            // Non-legislation: verify directly
            await saveVerifiedSource(fullRawInput, extractedCitation, citationPayload.source_type, undefined, tel, isCurrent);
          }
        }
      };
      await callAPI(prompt, messages, tel, { sourceType, rawInput: rawText }, onCitationSuccess, submission);
    } catch (err) {
      if ((err as { message?: string })?.message === "CITATION_RETRY_STALE") { citationStale = true; return; }
      submission?.error();

      const e = err as Error & { isInvalidInput?: boolean; handled?: boolean; userMessage?: string; message?: string };
      // Restore the submitted input and exact pre-request history. The shared
      // invocation boundary can then recover the same ID on a manual retry.
      // This rollback makes no assertion about whether paid work happened.
      setMessages(messages);
      setInput(rawText);
      if (!e?.handled) toast.error(e?.userMessage || "תוצאת הבקשה אינה ידועה. יש לברר את הבקשה לפני פתיחת בקשה חדשה לאותו מקור.");

    } finally {
      if (!citationStale) {
        setLoading(false);
        setLoadingMessage(null);
      }
    }
  };

  // Review the whole paste before entering the existing single-source path.
  // Keyboard and pointer submission must use the same quota decision.
  const submitCitation = () => {
    if (!loading && !quotaBlocksSend && quick.show(input.trim())) {
      clearCitationRetry();
      return;
    }
    void handleSend(!loading && !quotaBlocksSend && input.trim() ? growth?.start(input.trim()) : undefined);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitCitation();
    }
  };

  const MODE_LABELS: Record<AppMode, { label: string; icon: string }> = {
    legalqa: { label: "העוזר המשפטי", icon: "⚖️" },
    freetext: { label: "אזכור מהיר", icon: "✨" },
    batch: { label: "הערות שוליים", icon: "📑" },
    bibliography: { label: "ביבליוגרפיה", icon: "📚" },
  };
  const MODES = visibleAppModes(!!isAdmin).map((id) => ({ id, ...MODE_LABELS[id] }));

  

  // Explicit regeneration of one reply with a chosen source type (picker, Israeli list or country question).
  const regenerateMessageAs = async (i: number, newType: SourceType, plan?: GenerationPlan) => {
    const rawInput = rawInputFor(i);
    if (!rawInput || quick.show(rawInput)) return;
    setMessageSourceTypes((prev) => ({ ...prev, [i]: newType }));
    setLoading(true);
    let citationStale = false;
    try {
      const newLabel = SOURCE_TYPE_LABELS[newType];
      const engineHint = buildEnginePromptHint(newType);
      // IMPORTANT: include [סיווג אוטומטי: ...] so the backend routes to the right Perplexity branch
      const reclassifiedPrompt = `[סיווג אוטומטי: ${newLabel}]\n[תיקון סיווג: המשתמש ציין שמדובר ב${newLabel}]\n${engineHint}[כלל רלוונטי: ${getEngineRuleReference(newType)}]\n${rawInput}`;
      const onCitationSuccess = async (reply: string, isCurrent: () => boolean, historyRequestId?: string, _typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution) => {
        setMessages((prev) => {
          const updated = [...prev];
          updated[i] = { role: "assistant", content: reply, completion: resolution?.completion, pastedCitation: resolution?.pastedCitation, foreignChoice: resolution?.foreignChoice, bookEditionChoice: resolution?.bookEditionChoice, bookEditionChoiceAccountId: user?.id, hebrewBookChoice: resolution?.hebrewBookChoice, hebrewBookChoiceAccountId: user?.id, countryQuestion: resolution?.countryQuestion };
          return updated;
        });
        // Only this explicit, successful generation may vouch for the choice.
        if (plan && isCurrent()) {
          recordGeneration(user?.id, plan);
          if (plan.warning) toast.message(plan.warning);
        }
      };
      await callAPI(reclassifiedPrompt, messages.slice(0, i), sourceTelemetry(newTelemetryBatch("uniform_citation")), { sourceType: newType, rawInput, manual: true, manualChoice: plan?.manualChoice }, onCitationSuccess);
    } catch (err) {
      if ((err as { message?: string })?.message === "CITATION_RETRY_STALE") { citationStale = true; return; }

      toast.error("שגיאה בעיבוד מחדש");
    } finally {
      if (!citationStale) {
        setLoading(false);
      }
    }
  };

  const nonChatQuotaNotices = <>
    {showTrialPackPrompt && (mode === "batch" || mode === "bibliography") && (
      <div ref={packPromptRef} tabIndex={-1}><CitationPackPrompt onChoose={showPacks} /></div>
    )}
    {(!showTrialPackPrompt || mode === "legalqa") && sourceQuota && (quotaError || (!sourceQuota.loading && sourceQuota.remaining === 0)) && (
      <div role="status" dir="rtl" className="my-3 rounded-lg border border-border bg-muted/50 p-3 text-sm">
        {quotaError ? trialQuotaUnavailableMessage : trialQuotaReachedMessage}{" "}
        {quotaError
          ? <button type="button" className="underline" onClick={() => void refreshQuota()}>בדיקה מחדש</button>
          : <button type="button" className="underline" onClick={() => navigate("/profile?tab=account")}>לעמוד החשבון</button>}
      </div>
    )}
  </>;

  return (
    <div className={`flex flex-col h-screen font-sans bg-background text-foreground ${isOfficeAddin ? "compact-mode" : ""}`}>
      <Dialog open={canChoosePack && packsOpen} onOpenChange={setPacksOpen}>
        <DialogContent dir="rtl" className="max-h-[90dvh] w-[calc(100%_-_2rem)] max-w-2xl overflow-y-auto"
          onCloseAutoFocus={event => {
            if (packTrigger.current?.isConnected) {
              event.preventDefault();
              packTrigger.current.focus();
            }
          }}>
          <DialogHeader className="pr-7 text-right sm:text-right">
            <DialogTitle>חבילות אזכורים</DialogTitle>
            <DialogDescription>בחרו חבילה להמשך עבודה ב־ReLex.</DialogDescription>
          </DialogHeader>
          <CitationPassPurchaseOptions key={user?.id} ready={canChoosePack} />
        </DialogContent>
      </Dialog>
      {/* Guest Limit Modal */}
      {!isAdmin && !sourceQuota && !subscription.loading && subscription.isLimitReached && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ direction: "rtl" }}>
          <div className="absolute inset-0 bg-foreground/40 backdrop-blur-sm" />
          <div className="relative bg-card border border-border rounded-2xl p-6 max-w-sm mx-4 shadow-lg text-center animate-fade-in">
            <div className="text-4xl mb-3">🔒</div>
            <h3 className="text-foreground text-lg font-bold mb-2">הגעת למכסת השימוש</h3>
            <p className="text-muted-foreground text-sm mb-5 leading-relaxed">
              ניצלת את מכסת השימוש בתוכנית {planMeta.label}.
              {billingPeriodEndsAt ? <> המכסה תתחדש ב־{new Date(billingPeriodEndsAt).toLocaleDateString("he-IL")}.</> : null}
              {" "}ניתן לשדרג תוכנית או להוסיף שימוש כדי להמשיך לעבוד עכשיו.
            </p>
            <button
              onClick={() => navigate("/profile?tab=account")}
              className="w-full py-3 rounded-xl font-semibold text-sm text-primary-foreground transition-all"
              style={{ background: "var(--gradient-primary)" }}
            >
              שדרג ל-Pro
            </button>
          </div>
        </div>
      )}
      {/* Header */}
      <header className="flex flex-col border-b border-border bg-card shadow-sm">
        {/* Top row: logo + actions */}
        <div className="flex items-center justify-between px-3 py-2 sm:px-4 sm:py-3">
          <div className="flex items-center gap-2 sm:gap-3" style={{ direction: "rtl" }}>
            {/* Mobile sidebar toggle */}
            {user && !isOfficeAddin && (
              <button
                onClick={() => setSidebarOpen(true)}
                className="md:hidden p-1.5 rounded-lg text-muted-foreground hover:bg-muted transition-colors"
              >
                ☰
              </button>
            )}
            <ReLexLogo size={28} />
            <p className="text-text-dim text-[10px] sm:text-xs hidden sm:block">
              ReLex © 2026
            </p>
          </div>

          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 sm:gap-2">
            {paidPass ? (
              <span className="text-[9px] sm:text-xs text-muted-foreground bg-muted px-1.5 sm:px-2 py-0.5 sm:py-1 rounded-md" dir="rtl">
                נותרו {paidPass.remaining} אזכורים בחבילה
              </span>
            ) : null}
            {canChoosePack && (
              <button type="button" onClick={showPacks} aria-haspopup="dialog"
                className="shrink-0 rounded px-1.5 py-1 text-[10px] font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-primary sm:text-xs">
                חבילות אזכורים
              </button>
            )}
            <button
              onClick={async () => {
                if (user) {
                  await signOut();
                  window.location.href = "/";
                } else {
                  navigate("/");
                }
              }}
              className="text-[10px] sm:text-xs text-muted-foreground hover:text-foreground px-1.5 sm:px-2 py-1 sm:py-1.5 rounded-lg transition-colors"
            >
              {user ? "התנתק" : "← חזרה"}
            </button>
          </div>
        </div>
        {/* Mode tabs — scrollable on mobile */}
        <div className="px-2 pb-2 sm:px-4 sm:pb-3">
          <div className="flex gap-1 bg-muted rounded-lg p-0.5 sm:p-1 overflow-x-auto no-scrollbar">
            {MODES.map((m) => (
              <button
                key={m.id}
                onClick={() => setMode(m.id)}
                className={`mode-tab flex items-center gap-0.5 sm:gap-1 whitespace-nowrap flex-shrink-0 ${
                  mode === m.id ? "mode-tab-active" : "mode-tab-inactive"
                }`}
              >
                <span className="text-[10px]">{m.icon}</span>
                {m.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* Mobile sidebar drawer */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-50 md:hidden">
          <div className="absolute inset-0 bg-black/50" onClick={() => setSidebarOpen(false)} />
          <div className="absolute inset-y-0 right-0 w-64 bg-background shadow-xl animate-fade-in">
            <div className="flex items-center justify-between px-3 py-3 border-b border-border">
              <span className="text-sm font-semibold text-foreground">תפריט</span>
              <button onClick={() => setSidebarOpen(false)} className="text-muted-foreground p-1">✕</button>
            </div>
            <AppSidebar passLabel={sidebarPassLabel} packBadges={sidebarPackBadges} />
          </div>
        </div>
      )}

      {/* Body with sidebar */}
      <div className="flex flex-1 overflow-hidden items-stretch">
        {/* Right sidebar — desktop only */}
        {user && !isOfficeAddin && (
          <div className="hidden md:flex self-stretch">
            <AppSidebar passLabel={sidebarPassLabel} packBadges={sidebarPackBadges} />
          </div>
        )}

        {/* Main column */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        <WordFootnotePane key={JSON.stringify([user?.id, projectId])} active={mode === "batch"} sourceQuota={sourceQuota}>
          {nonChatQuotaNotices}
        </WordFootnotePane>
        {/* Main content */}
        <div hidden={mode === "batch"}
          className="flex-1 overflow-y-auto px-3 sm:px-4"
          style={{ maxWidth: 860, margin: "0 auto", width: "100%" }}
        >
        {mode !== "batch" && nonChatQuotaNotices}
        {mode === "batch" ? null : mode === "bibliography" ? (
          <BibliographyGenerator sourceQuota={sourceQuota} />
        ) : mode === "legalqa" ? (
          <LegalQAChat
            onResultSaved={() => setQaRefreshKey(k => k + 1)}
            externalResult={qaExternalResult}
            onConsumeExternalResult={() => setQaExternalResult(null)}
            externalJob={qaExternalJob}
            academicResumeSignal={academicResumeSignal}
            academicResumeFallback={academicResumeFallback}
          />
        ) : (
          <>
            {/* Welcome screen */}
            {messages.length === 0 && !quick.review && (
              <div className="py-6 sm:py-10 text-center" style={{ direction: "rtl" }}>
                <div className="mb-3 sm:mb-4 flex justify-center"><ReLexLogo size={56} /></div>
                <h2 className="text-foreground text-xl font-bold mb-2 font-sans">
                  איזה מקור תרצו לאזכר?
                </h2>
                <p className="text-text-dim text-sm mb-2">
                  הדביקו למטה מספר הליך, שם חוק או פרטים של ספר או מאמר ולחצו על ״יצירת אזכור״.
                </p>
                <p className="text-text-faint text-xs mb-8">
                  🏷 מסווג סוג מקור • 📐 מציין מספר כלל • ⚠️ מתריע על פרטים חסרים
                </p>

                <div className="mb-3">
                  <p className="text-text-faint text-xs mb-3">
                    אפשר גם לבחור דוגמה כדי למלא את השדה, לערוך אותה וללחוץ על ״יצירת אזכור״.
                  </p>
                  <div className="flex flex-wrap gap-2 justify-center">
                    {CITATION_EXAMPLES.map(({ label, input: exampleInput }) => (
                      <button
                        key={exampleInput}
                        onClick={() => { growth?.example(); setInput(exampleInput); }}
                        className="example-chip"
                        style={{ direction: "rtl" }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {user && isAdminResolved && !isAdmin && !isOfficeAddin && <GrowthChoice />}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3 mt-6 sm:mt-8">
                  {[
                    {
                      icon: "⚖️",
                      title: "פסיקה",
                      desc: "פסקי דין ישראליים, מנדטוריים ולועזיים",
                    },
                    {
                      icon: "📜",
                      title: "חקיקה",
                      desc: "חוקי יסוד, חקיקה ראשית ומשנה",
                    },
                    {
                      icon: "📚",
                      title: "ספרות",
                      desc: "ספרים, מאמרים ומקורות מרשתת",
                    },
                  ].map((f, i) => (
                    <div key={i} className="feature-card">
                      <div className="text-2xl mb-2">{f.icon}</div>
                      <div className="text-foreground text-sm font-semibold mb-1">
                        {f.title}
                      </div>
                      <div className="text-text-dim text-xs">{f.desc}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Messages */}
            <div className="flex-1 pt-4">
              {messages.map((msg, i) => (
                <MessageBubble
                  key={i}
                  msg={msg}
                  onCopyResult={growth && (ok => growth.copy(msg, ok))}
                  detectedType={msg.role === "assistant" ? (messageSourceTypes[i] ?? restoredSourceType(i)) : undefined}
                  foreignScope={msg.role === "assistant" && rawInputFor(i)
                    ? { accountId: user?.id, itemKey: chatClassificationKey(projectId, i), input: rawInputFor(i) }
                    : undefined}
                  onEdit={
                    msg.role === "user"
                      ? async (newContent: string) => {
                          if (quick.show(newContent.trim())) return;
                          setCitationStatus(null);
                          // Replace user message and remove the following assistant message, then re-generate
                          const updatedMessages = [...messages];
                          updatedMessages[i] = { role: "user", content: newContent };
                          // Remove the assistant response that follows (if exists)
                          if (i + 1 < updatedMessages.length && updatedMessages[i + 1].role === "assistant") {
                            updatedMessages.splice(i + 1, 1);
                          }
                          setMessages(updatedMessages);
                          setLoading(true);
                          let citationStale = false;
                          try {
                            const editTel = sourceTelemetry(newTelemetryBatch("uniform_citation"));
                            const normalized = normalizeAbbreviations(newContent);
                            const editPasted = preparePastedCitation(newContent);
                            const sourceType = needsNeutralDocketLookup(editPasted.contract) ? "unknown" : foreignFreeformSourceType(normalized) ?? detectSourceType(normalized);
                            const sourceLabel = SOURCE_TYPE_LABELS[sourceType];
                            let prompt = normalized;
                            if (sourceType !== "unknown") {
                              const engineHint = buildEnginePromptHint(sourceType);
                              prompt = `[סיווג אוטומטי: ${sourceLabel}]\n${engineHint}${normalized}`;
                            }

                            // Check verified sources first
                            const verifiedMatch = editPasted.country || needsNeutralDocketLookup(editPasted.contract) || needsBoundBookLookup(sourceType, normalized) || sourceType === "primary_legislation" ? null : compatibleArticleCache(sourceType, normalized, await findVerifiedSourceMatch(normalized));
                            if (verifiedMatch) {
                              const normalizedSourceName = normalizeAbbreviations(verifiedMatch.source_name).toLowerCase();
                              const comparableInput = sourceType === "foreign_journal_article" ? normalized.toLowerCase() : normalized;
                              const isDirectVerifiedMatch = normalizedSourceName.includes(comparableInput) ||
                                normalizedSourceName === comparableInput ||
                                comparableInput.includes(normalizedSourceName);

                              if (isDirectVerifiedMatch) {
                                const verifiedCategory = getVerifiedCategoryLabel(
                                  classifyVerifiedSource({
                                    rawInput: verifiedMatch.source_name,
                                    fullCitation: verifiedMatch.full_citation,
                                    sourceType: verifiedMatch.source_type,
                                  })
                                );
                                const verifiedReply = (await accountLocal(newContent, undefined, undefined, verifiedMatch.id)) ?? verifiedMatch.full_citation;
                                setMessages([
                                  ...updatedMessages,
                                  { role: "assistant", content: `✓ מקור מאומת\n🏷️ ${verifiedCategory}\n${verifiedReply}` },
                                ]);
                                reportZeroWork(editTel, "client_verified_store");
                              } else {
                                setPendingSuggestion({
                                  suggestion: verifiedMatch,
                                  rawInput: newContent,
                                  normalized,
                                  sourceType: sourceType as SourceType,
                                  sourceLabel,
                                  telemetry: editTel,
                                });
                              }
                            } else {
                              const onCitationSuccess = async (reply: string, isCurrent: () => boolean, historyRequestId?: string, _typed?: boolean, resolution?: import("@/lib/citationPlanner").CitationResolution, groundedSourceType?: "article") => {
                                const assistantIndex = updatedMessages.length;
                                setMessages([...updatedMessages, { role: "assistant", content: reply, completion: resolution?.completion, pastedCitation: resolution?.pastedCitation, foreignChoice: resolution?.foreignChoice, bookEditionChoice: resolution?.bookEditionChoice, bookEditionChoiceAccountId: user?.id, hebrewBookChoice: resolution?.hebrewBookChoice, hebrewBookChoiceAccountId: user?.id, countryQuestion: resolution?.countryQuestion }]);
                                setMessageSourceTypes((prev) => ({ ...prev, [assistantIndex]: groundedSourceType ?? (sourceType as SourceType) }));
                                setMessageRawInputs((prev) => ({ ...prev, [assistantIndex]: newContent }));

                                const extractedCitation = extractCitationFromResponse(reply);
                                // A list of options is not a citation: never verify it, and never hold the chat busy while the user chooses.
                                const isVerifiedClean = !resolution?.bookEditionChoice && !resolution?.hebrewBookChoice && !resolution?.foreignChoice && !/\[חסר:/.test(reply) && !/⚠️/.test(reply);
                                const isFragment = !extractedCitation || extractedCitation.length < 10;
                                if (isVerifiedClean && !isFragment) {
                                  await saveVerifiedSource(newContent, extractedCitation, groundedSourceType ? SOURCE_TYPE_LABELS[groundedSourceType] : sourceType !== "unknown" ? sourceLabel : null, undefined, editTel, isCurrent);
                                }
                              };
                              await callAPI(prompt, updatedMessages.slice(0, i), editTel, { sourceType, rawInput: normalized }, onCitationSuccess);
                            }
                          } catch (err) {
                            if ((err as { message?: string })?.message === "CITATION_RETRY_STALE") { citationStale = true; return; }

                            setMessages(updatedMessages);
                          } finally {
                            if (!citationStale) {
                              setLoading(false);
                            }
                          }
                        }
                      : undefined
                  }
                  onChangeSourceType={
                    msg.role === "assistant"
                      ? (newType: SourceType, plan?: GenerationPlan) => regenerateMessageAs(i, newType, plan)
                      : undefined
                  }
                  onUpdateAssistantContent={
                    msg.role === "assistant"
                      ? (newContent: string) => {
                          setCitationStatus(null);
                          setMessages((prev) => {
                            const updated = [...prev];
                            updated[i] = { ...updated[i], content: newContent, completion: undefined, pastedCitation: undefined, foreignChoice: undefined, bookEditionChoice: undefined, bookEditionChoiceAccountId: undefined, hebrewBookChoice: undefined, hebrewBookChoiceAccountId: undefined, countryQuestion: undefined };
                            return updated;
                          });
                          toast.success("האזכור עודכן בהצלחה");
                        }
                      : undefined
                  }
                  onAnswerCountry={msg.role === "assistant" && msg.countryQuestion ? (country: QuickCountryId) => {
                    const q = msg.countryQuestion;
                    if (!q) return false;
                    if (loading) {
                      toast.info("בקשה אחרת עדיין בעיבוד. בחרו שוב בעוד רגע.");
                      return false;
                    }
                    const raw = rawInputFor(i);
                    const clear = (patch: Partial<Message> = {}) => setMessages((prev) => prev.map((m, j) =>
                      j === i && m.countryQuestion?.fingerprint === q.fingerprint && m.countryQuestion.reason === q.reason ? { ...m, ...patch, countryQuestion: undefined } : m));
                    // The question answers only the exact input it was asked about.
                    if (!countryQuestionCurrent(q, raw)) {
                      clear();
                      toast.error("הקלט השתנה מאז שהוצגה השאלה, ולכן היא בוטלה. שלחו את המקור שוב.");
                      return true;
                    }
                    if (country === "other") {
                      clear({ content: `${escapeCitationLiteral(raw)}\n⚠️ ${COUNTRY_OTHER_WARNING}` });
                      return true;
                    }
                    // The answer is an explicit classification choice (shown in the source box) and one new generation.
                    const itemKey = chatClassificationKey(projectId, i);
                    const rec = applyOverride(reconcileRecord(loadRecord(user?.id, itemKey), itemKey, raw), quickOverride("case", country));
                    saveRecord(user?.id, rec);
                    const plan = planGeneration(rec, raw);
                    if (!plan) return false;
                    clear();
                    void regenerateMessageAs(i, plan.sourceType, plan);
                    return true;
                  } : undefined}
                  onSelectHebrewBookChoice={msg.role === "assistant" && msg.hebrewBookChoice ? (optionId: string) => {
                    const choice = msg.hebrewBookChoice;
                    if (!choice || loading) return false;
                    const raw = rawInputFor(i);
                    const scope = { accountId: user?.id, projectId, mode };
                    const isCurrent = () => citationScope.current.accountId === scope.accountId &&
                      citationScope.current.projectId === scope.projectId && citationScope.current.mode === scope.mode;
                    const sameChoice = (m: Message) => m.hebrewBookChoice === choice && m.hebrewBookChoiceAccountId === scope.accountId;
                    const replace = (patch: Partial<Message>) => setMessages(prev => prev.map((m, j) => j === i && sameChoice(m)
                      ? { ...m, ...patch, hebrewBookChoice: undefined, hebrewBookChoiceAccountId: undefined } : m));
                    if (!isCurrent() || !sameChoice(msg)) return false;
                    let outcome = selectHebrewBookChoice(choice, optionId, raw);
                    if (outcome.kind === "stale" && raw) outcome = selectHebrewBookChoice(choice, optionId, normalizeAbbreviations(raw));
                    if (outcome.kind !== "resolved") {
                      replace({});
                      toast.error("לא ניתן להשתמש באפשרות שנבחרה. שלחו את המקור שוב.");
                      return true;
                    }
                    const resolution = outcome.resolution;
                    setCitationStatus(null);
                    replace({ content: resolution.reply });
                    setMessageSourceTypes(prev => ({ ...prev, [i]: "book" }));
                    if (resolution.citation && scope.accountId) {
                      saveCitationHistoryRecord({
                        raw_input: raw, formatted_output: resolution.citation,
                        source_type: SOURCE_TYPE_LABELS.book, user_id: scope.accountId, project_id: currentProject?.id || null,
                      }, undefined, isCurrent).then(() => {
                        if (isCurrent()) setCitationRefreshKey(k => k + 1);
                      }).catch(() => { if (isCurrent()) toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה."); });
                    }
                    return true;
                  } : undefined}
                  onSelectBookEditionChoice={msg.role === "assistant" && msg.bookEditionChoice ? (optionId: string) => {
                    const choice = msg.bookEditionChoice;
                    if (!choice) return false;
                    if (loading) {
                      toast.info("בקשה אחרת עדיין בעיבוד. בחרו שוב בעוד רגע.");
                      return false;
                    }
                    const raw = rawInputFor(i);
                    const scope = { accountId: user?.id, projectId, mode };
                    const isCurrent = () => citationScope.current.accountId === scope.accountId && citationScope.current.projectId === scope.projectId && citationScope.current.mode === scope.mode;
                    const sameChoice = (m: Message) => m.bookEditionChoice === choice && m.bookEditionChoiceAccountId === scope.accountId;
                    let outcome: ReturnType<typeof selectBookEditionChoice> = { kind: "stale" };
                    if (msg.bookEditionChoiceAccountId === user?.id && isCurrent()) {
                      try {
                        outcome = selectBookEditionChoice(choice, optionId, raw, CHAT_HOST);
                        if (outcome.kind === "stale") outcome = selectBookEditionChoice(choice, optionId, normalizeAbbreviations(raw), CHAT_HOST);
                      } catch { outcome = { kind: "invalid" }; }
                    }
                    if (outcome.kind !== "resolved") {
                      setMessages(prev => prev.map((m, j) => j === i && sameChoice(m) ? { ...m, bookEditionChoice: undefined, bookEditionChoiceAccountId: undefined } : m));
                      toast.error("לא ניתן היה להשתמש באפשרות שנבחרה. שלחו את המקור שוב.");
                      return true;
                    }
                    const resolution = outcome.resolution;
                    setCitationStatus(null);
                    setMessages(prev => prev.map((m, j) => j === i && sameChoice(m) ? { role: "assistant", content: resolution.reply, completion: resolution.completion, pastedCitation: resolution.pastedCitation } : m));
                    if (resolution.sourceType) setMessageSourceTypes(prev => ({ ...prev, [i]: resolution.sourceType as SourceType }));
                    if (resolution.citation && user?.id) {
                      saveCitationHistoryRecord({
                        raw_input: raw, formatted_output: extractCitationFromResponse(resolution.reply) || resolution.reply,
                        source_type: resolution.sourceLabel ?? null, user_id: user.id, project_id: currentProject?.id || null,
                      }, undefined, isCurrent).then(() => { if (isCurrent()) setCitationRefreshKey(k => k + 1); }).catch(() => { if (isCurrent()) toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה."); });
                    }
                    return true;
                  } : undefined}
                  onSelectForeignChoice={msg.role === "assistant" && msg.foreignChoice ? (optionId: string) => {
                    const choice = msg.foreignChoice;
                    if (!choice) return false;
                    if (loading) {
                      // Keep the options usable: the click is ignored, not lost.
                      toast.info("בקשה אחרת עדיין בעיבוד. בחרו שוב בעוד רגע.");
                      return false;
                    }
                    // The choice is valid only while this reply's input is unchanged.
                    const raw = rawInputFor(i);
                    let outcome: ReturnType<typeof selectForeignCaseChoice>;
                    try {
                      outcome = selectForeignCaseChoice(choice, optionId, raw ? [raw, normalizeAbbreviations(raw)] : [], CHAT_HOST);
                    } catch {
                      outcome = { kind: "invalid" };
                    }
                    // Match the reply by the choice it shows (same stage, same record ids), not by object identity.
                    const sameChoice = (c?: typeof choice) => !!c && c.fingerprint === choice.fingerprint && c.stage === choice.stage &&
                      c.options.map((o) => o.id).join("\u0000") === choice.options.map((o) => o.id).join("\u0000");
                    if (outcome.kind !== "resolved") {
                      setMessages((prev) => prev.map((m, j) => j === i && sameChoice(m.foreignChoice) ? { ...m, foreignChoice: undefined } : m));
                      toast.error(outcome.kind === "stale"
                        ? "הקלט השתנה מאז שהוצגו האפשרויות, ולכן הבחירה בוטלה. שלחו את המקור שוב."
                        : "לא ניתן היה להשתמש באפשרות שנבחרה. שלחו את המקור שוב.");
                      return true;
                    }
                    const resolution = outcome.resolution;
                    setCitationStatus(null);
                    setMessages((prev) => prev.map((m, j) => j === i && sameChoice(m.foreignChoice)
                      ? { role: "assistant", content: resolution.reply, completion: resolution.completion, pastedCitation: resolution.pastedCitation, foreignChoice: resolution.foreignChoice, countryQuestion: resolution.countryQuestion }
                      : m));
                    if (resolution.sourceType) setMessageSourceTypes((prev) => ({ ...prev, [i]: resolution.sourceType as SourceType }));
                    if (resolution.citation && user?.id) {
                      saveCitationHistoryRecord({
                        raw_input: raw,
                        formatted_output: extractCitationFromResponse(resolution.reply) || resolution.reply,
                        source_type: resolution.sourceLabel ?? null,
                        user_id: user.id,
                        project_id: currentProject?.id || null,
                      }).then(() => setCitationRefreshKey(k => k + 1)).catch(() => toast.error("האזכור מוצג, אך שמירתו בהיסטוריה לא אושרה."));
                    }
                  } : undefined}
                  onSelectOption={(optionText: string) => {
                    setCitationStatus(null);
                    growth?.select(msg);
                    // Prepend selection tag so edge function skips Perplexity search
                    const tagged = `[בחירת תוצאה] ${optionText.replace(/^\d+\.\s*/, '')}`;
                    setInput(tagged);
                    setTimeout(() => {
                      const sendBtn = document.querySelector('.btn-send') as HTMLButtonElement;
                      if (sendBtn) sendBtn.click();
                    }, 50);
                  }}
                />
              ))}
              {loading && (
                <div className="flex flex-col items-center gap-1">
                  <LoadingDots />
                  {loadingMessage && (
                    <span className="text-xs text-muted-foreground animate-pulse">{loadingMessage}</span>
                  )}
                </div>
              )}
              {pendingSuggestion && (
                <div className="my-4">
                  <VerifiedSuggestionCard
                    suggestion={pendingSuggestion.suggestion}
                    onAccept={handleSuggestionAccept}
                    onReject={handleSuggestionReject}
                  />
                </div>
              )}
              {pendingBillType && (
                <div className="my-4">
                  <BillTypeSelector onSelect={handleBillTypeSelect} />
                </div>
              )}
              {pendingTreatyType && (
                <div className="my-4">
                  <TreatyTypeSelector onSelect={handleTreatyTypeSelect} />
                </div>
              )}
              {pendingVerification && (
                <div className="my-4">
                  <PublicationIntegrityCard
                    lawName={pendingVerification.lawName}
                    onConfirm={handleIntegrityConfirm}
                    onCancel={handleIntegrityCancel}
                  />
                </div>
              )}
              {showTrialPackPrompt && (
                <div ref={packPromptRef} tabIndex={-1}><CitationPackPrompt onChoose={showPacks} /></div>
              )}
              {quick.review && <QuickCitationReview {...quick.review} />}
              <div ref={chatEndRef} />
              {citationStatus?.isCurrent() && <div className="my-3">
                <CitationRequestStatusLink requestId={citationStatus.requestId} />
              </div>}
              {citationRetry && (
                <div className="my-4 rounded-lg border border-border p-3 text-sm" role="status">
                  <p>{citationRetryDisclosure(citationRetry.descriptor)}</p>
                  <button type="button" disabled={loading || quotaBlocksNew} className="mt-2 rounded border px-3 py-2"
                    onClick={() => void startCitationRetry(citationRetry)}>ניסיון חדש</button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Input bar (only in freetext mode) */}
      {mode === "freetext" && !quick.review && (
        <div className="input-bar sticky bottom-0 px-2 sm:px-4 py-2 sm:py-3">
          {trialRemaining !== null && (
            <p role="status" className="mb-2 text-center text-xs font-medium text-foreground" dir="rtl">
              {trialRemaining === 1 ? "נותר אזכור אחד בחינם" : `נותרו ${trialRemaining} אזכורים בחינם`}
            </p>
          )}
          <div
            className="flex gap-1.5 sm:gap-2.5 items-end"
            style={{ maxWidth: 860, margin: "0 auto", direction: "rtl" }}
          >
            {messages.length > 0 && (
              <button
                onClick={() => {
                  const totalLen = messages.reduce((sum, m) => sum + m.content.length, 0);
                  const doClear = () => {
                    clearCitationRetry();
                    citationRetryBusy.current = null;
                    setLoading(false);
                    setLoadingMessage(null);
                    setMessages([]);
                    clearItemsWithPrefix(user?.id, chatClassificationKey(projectId, 0).replace(/0$/, ""));
                    setInput("");
                    localStorage.removeItem(getProjectKey(LS_KEY_INPUT_PREFIX, projectId));
                    localStorage.removeItem(getProjectKey(LS_KEY_MESSAGES_PREFIX, projectId));
                  };
                  if (totalLen > 100) {
                    toast("האם למחוק את כל השיחה?", {
                      action: { label: "מחק", onClick: doClear },
                      cancel: { label: "ביטול", onClick: () => {} },
                    });
                  } else {
                    doClear();
                  }
                }}
                className="p-2.5 bg-surface border border-border rounded-xl text-muted-foreground hover:text-destructive hover:border-destructive/30 transition-all flex-shrink-0"
                title="נקה שיחה"
              >
                🗑
              </button>
            )}
            <div className="input-field flex flex-1 min-w-0">
              <VerifiedAutocomplete
                value={input}
                onChange={(value) => { clearCitationRetry(); growth?.input(input, value); setInput(value); }}
                onKeyDown={handleKeyDown}
                onSelectCitation={async (citation, source) => {
                  if (loading) return;
                  if ((quick.enabled && quotaBlocksSend) || quick.show(input.trim())) {
                    // Autocomplete sets the selected name first. Keep the original
                    // paste in the persisted draft until the group is confirmed.
                    setInput(input);
                    return;
                  }
                  if (quotaBlocksNew) return;
                  clearCitationRetry();
                  setLoading(true);
                  let serverCitation: string | null;
                  const submission = growth?.start(input.trim() || citation);
                  try { serverCitation = await accountLocal(citation, undefined, undefined, source?.id); }
                  catch { submission?.error(); return; }
                  finally { setLoading(false); }
                  setInput("");
                  const assistant: Message = { role: "assistant", content: `✓ מאומת\n${serverCitation ?? citation}` };
                  submission?.result(assistant);
                  const newMessages: Message[] = [
                    ...messages,
                    { role: "user", content: citation },
                    assistant,
                  ];
                  setMessages(newMessages);
                }}
                placeholder='הזן מקור משפטי...'
                disabled={loading}
                inputType="textarea"
                className="w-full flex-1 bg-transparent border-none outline-none focus:outline-none focus:ring-0 px-2.5 sm:px-3.5 py-2.5 sm:py-3 text-foreground text-sm leading-relaxed font-sans resize-none"
              />
              <button
                onClick={submitCitation}
                disabled={loading || quotaBlocksSend || !input.trim()}
                aria-label={loading ? "מעבד את המקור" : "יצירת אזכור"}
                className={`btn-send py-2.5 m-1.5 text-primary-foreground flex-shrink-0 disabled:text-muted-foreground ${messages.length === 0 ? "px-2 text-sm" : "px-4 text-base"}`}
              >
                {loading ? (
                  <div className="w-4 h-4 border-2 border-muted-foreground/30 border-t-foreground rounded-full animate-spin" />
                ) : messages.length === 0 ? "יצירת אזכור" : "⇧"}
              </button>
            </div>
          </div>
          <div className="text-center mt-1.5 sm:mt-2 text-[10px] sm:text-[11px] text-muted-foreground">
            ReLex הוא AI ויכול לעשות טעויות. יש לבדוק שנית את הפלט לפני השימוש בו.
          </div>
        </div>
      )}
        </div>

        {/* Citation history sidebar — desktop only, authenticated users */}
        {user && !isOfficeAddin && (
          <div className="hidden md:flex self-stretch">
            {mode === "legalqa" ? (
              <ResearchConversationSidebar
                projectId={projectId ?? null}
                onNavigate={() => { setQaExternalJob(null); setQaExternalResult(null); }}
                legacyHistory={
              <QAHistorySidebar
                projectId={projectId ?? null}
                refreshKey={qaRefreshKey}
                onOpenJob={(jobId, jobMode) => {
                  setQaExternalResult(null);
                  setQaExternalJob({ id: jobId, mode: jobMode, at: Date.now() });
                }}
                onLoadResult={(question, result, taskMode) => {
                  setQaExternalJob(null);
                  if (taskMode === "academic_writing") {
                    setAcademicResumeFallback({ question, result });
                    setAcademicResumeSignal(Date.now());
                  } else if (taskMode === "legal_source_search") {
                    setQaExternalResult({ question, sourcesPayload: result, taskMode: "legal_source_search" });
                  } else if (
                    taskMode === "legal_research_v1" &&
                    result && typeof result === "object" && (result as any).__legal_research_v1
                  ) {
                    setQaExternalResult({
                      question,
                      v1Payload: (result as any).payload,
                      taskMode: "research",
                    });
                  } else {
                    // Defensive: coerce any unknown/legacy task_mode to "research"
                    // so we never hand the chat an unrenderable mode string.
                    const known = ["research", "case_summary", "academic_writing"] as const;
                    const safeMode = (known as readonly string[]).includes(taskMode)
                      ? (taskMode as "research" | "case_summary" | "academic_writing")
                      : "research";
                    setQaExternalResult({ question, result, taskMode: safeMode });
                  }
                }}
              />
                }
              />
            ) : (
              <CitationHistorySidebar
                projectId={projectId ?? null}
                refreshKey={citationRefreshKey}
                onReviewGroup={quick.enabled && !quick.review && !loading ? quick.reviewGroup : undefined}
              />
            )}
          </div>
        )}
      </div>
      {user && isOfficeAddin && <footer className="border-t border-border px-3 py-2 text-center">
        <Link to="/profile?tab=history" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
          היסטוריית אזכורים
        </Link>
      </footer>}
    </div>
  );
};

export default Index;

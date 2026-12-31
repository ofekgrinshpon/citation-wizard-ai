import { attestUsageFailure, isDefinitiveInsertFailure } from "../_shared/legacyUsageRefund.ts";
// =========================================================================
// legal-research-v2 — agentic research core (vertical slice).
//
//   Question → Intake → Research Agent (search / lookup_authority / fetch)
//            → Research Memo → Verification (4 checks) → Verified Evidence
//            → Drafter → Deterministic Citation Renderer → Answer
//
// Public chat and authenticated evaluations share the V2 verification pipeline.
// The assistant is restricted to admins. The server can narrow the planner cohort further.
// =========================================================================

import { withCostTelemetry, setCostCorrelation } from "../_shared/costTelemetry.ts";
import { invokeResumeHandoff } from "./beta/resumeHandoff.ts";
import { runPdfBoundaryCheck } from "./shared/pdfBoundaryCheck.ts";
import { resumeGapPhase } from "./shared/timing.ts";
import { withProviderLiveness } from "./shared/providerLiveness.ts";
import { withRuntimeDiagnostics, runtimeDiagnostic, runtimeDiagnosticsActive, runtimeCheckpoint } from "./shared/runtimeDiagnostics.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

import {
  DEFAULT_BUDGETS,
  type Intake,
  type VerificationOutcome,
  type SourceFunnelRow,
  type ToolBudgets,
  type V2Telemetry,
} from "./types.ts";
import {
  detectDockets,
  detectStatuteSections,
  type SupabaseClient,
} from "./shared/primitives.ts";
import { modelConfig, newUsageLedger, separateDrafterEnabled, type UsageLedger } from "./shared/model.ts";
import { repairCheckpointOption, repairCheckpointFields, ordinaryRepairResumeError } from "./shared/ordinaryRepair.ts";
import { withOrdinaryReceipts } from "./shared/ordinaryReceipts.ts";
import { ORDINARY_RESEARCH_SETTINGS, ORDINARY_RESEARCH_MODEL, resolveOrdinaryTransport } from "./shared/ordinaryResearchPolicy.ts";
import { routeModel, answerDirectChat, OUT_OF_SCOPE_REPLY_HE } from "./beta/modelRouter.ts";
import { applyResearchBudget } from "./beta/researchBudget.ts";
import { resumeJobAllowed } from "./beta/resumeGuard.ts";
import { initialResearchHint } from "./beta/documentFocus.ts";
import { CHAT_FAILURE_HE, ownedAttachments, recoverAssistantMessage, researchFailureMessage } from "./beta/conversation.ts";
import { preloadReplyDocuments } from "./beta/replyDocuments.ts";
import { assessDocumentCoverage } from "./evidence/documentTools.ts";
import { assistantAccess } from "./beta/adminAccess.ts";
import { planTurn, performEdit, unmetRequirements, assessDelivery } from "./beta/plannedTurn.ts";
import type { DirectChatResult, ModelRoute } from "./beta/modelRouter.ts";
import { clarificationMessageText, loadOwnedConversationContext, postAssistantMessage } from "./beta/conversation.ts";
import { AWAITING_USER_STATUS, applyUserReply, type AskUserRequest, normalizeReply } from "./beta/clarification.ts";
import { EvidenceStore } from "./evidence/evidenceStore.ts";
import { freezeForCheckpoint, isValidMemoReady, MEMO_READY_VERSION, restoreMemoReadyResult } from "./beta/memoCheckpoint.ts";
import { buildAcademicYield } from "./evidence/academicYield.ts";
import {
  EMPTY_ATTACHMENT_TELEMETRY,
  preloadUserDocuments,
} from "./evidence/userDocumentSources.ts";
import {
  type AgentStateJson,
  type AgentRunResult,
  deserializeAgentState,
  runResearchAgent,
  serializeAgentState,
} from "./agent/researchAgent.ts";
import { auditFinalAnswer, improvesFinalAnswer, type FinalAnswerAudit } from "./beta/finalAnswerAudit.ts";
import { assertD4Scope, finishD4Chat, finishD4Evaluation } from "./verification/externalAudit.ts";
import { independentAuthor, autonomousResearch, compactPilot, isResearchVariant } from "./agent/autonomy.ts";
import { assertD4ChatScope, enrollD4Chat } from "./beta/d4Pilot.ts";
import { buildCorrectionMessage, correctionBlocker, correctionWindow, usesAnswerReview, type BlockFeedback, type DeliveryChecks } from "./agent/answerCorrection.ts";
import { buildCoverageRepairMessage, buildRepairMessage } from "./agent/prompt.ts";
import { verifyMemo, type ExpectedIdentity } from "./verification/verify.ts";
import {
  applyTemporalGate,
  assessTemporalValidity,
  buildTemporalRepairMessage,
  newTemporalCounters,
  type TemporalAssessment,
} from "./verification/temporalValidity.ts";
import {
  annotateProvenance,
  assessPrimaryGap,
  buildDerivativeDisclosure,
  buildDerivativeFallbackMessage,
  improvesAuthorityCoverage,
  shouldAttemptDerivativeFallback,
} from "./verification/primaryProvenance.ts";
import { createProgressSink, type ProgressSink, type ProgressStage } from "./beta/progress.ts";
import {
  type BetaJob,
  finishJobError,
  gatewayFailure,
  definitiveGatewayFailure,
  finishJobSuccess,
  ACADEMIC_CHAPTER_CREDIT_COST,
  academicWritingEnabled,
  RESEARCH_CREDIT_COST,
  SOURCE_SEARCH_CREDIT_COST,
  toBetaResult,
} from "./beta/job.ts";
import { resolveOwnedProjectId } from "./beta/projectOwnership.ts";
import {
  decideAutoResume,
  isPaperHandoff,
  RESUME_WATCHDOG,
  type ResumeDecision,
  type WatchdogRow,
} from "./beta/resumePolicy.ts";
import { egressTelemetry, resetEgressStateForRun } from "./shared/egressTelemetry.ts";
import {
  acquireOperationLock,
  heartbeatOperationLock,
  lockUnavailablePayload,
  operationInProgressPayload,
  releaseOperationLock,
} from "../_shared/operationLock.ts";
import { judgmentReview } from "./agent/judgmentReview.ts";
import { localCorpusOnly, requiresApplication, restrictsExternalSearch } from "./beta/taskPlan.ts";
import { applicationMissing } from "./drafting/application.ts";
import { runDrafter } from "./drafting/draft.ts";
import { projectVerifiedSynthesis } from "./drafting/synthesis.ts";
import { renderAnswer } from "./drafting/render.ts";
import {
  reviewVerifiedBlocks,
  checkAnswerBlockCoverage,
  citedClaimIds,
  gateAnswerBlocks,
  wordCount as agentAnswerWordCount,
} from "./drafting/draft.ts";
import { RunTimer, type RunTimingJson } from "./shared/timing.ts";
import { decideRepairAcceptance, decideResearchRepair } from "./verification/repairPolicy.ts";
import { assessAnswerCompleteness, PARTIAL_ANSWER_NOTICE } from "./verification/completeness.ts";
import {
  buildVerificationForensics,
  type ForensicEvidenceRow,
} from "./verification/forensics.ts";


// deno-lint-ignore no-explicit-any
declare const EdgeRuntime: any;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-smoke-mode, x-smoke-token",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}


import {
  type AcademicProjectContext,
  buildProjectContextBlock,
  parseProjectContext,
} from "./academic/projectContext.ts";
import { ACADEMIC_BODY_GUIDE_VERSION, buildAcademicWritingGuide } from "./academic/writingGuide.ts";
import { academicGuideRole, isAcademicDeliverable } from "./drafting/draftingBrief.ts";

import { buildChapterMemory } from "./academic/chapterMemory.ts";
import { advancePaper, assemblePaper, canEditPaper, failedPaper, loadPreviousPaper, paperProgress, startPaper } from "./academic/paper.ts";
import { SOURCE_SCOUTING_CONTRACT, SOURCE_SEARCH_BUDGETS } from "./sources/contract.ts";
import { buildSourcePack } from "./sources/sourcePack.ts";

import { parseEvaluationReasoningEffort, type EvaluationReasoningEffort } from "./shared/evaluationReasoning.ts";
import { parseDirectProvider, directProviderConfigError, directPilotRunError, isDirectPilotState, directPilotPauseId, type DirectProviderConfig } from "./shared/directProviderPolicy.ts";

export function buildIntake(input: {
  run_id: string;
  question: string;
  attachment_text?: string | null;
  /** Owned user uploads to preload as evidence sources. */
  attachments?: Array<{ storage_path: string; file_name: string; mime_type: string; size?: number }>;
  attachment_owner_id?: string | null;
  budgets?: Partial<ToolBudgets>;
  /** Persisted Research Agent choice; public runs use the server-owned policy. */
  agent_model?: string | null;
  agent_direct_provider?: DirectProviderConfig;
  /** Server-owned ordinary transport (never from a request body). */
  agent_transport?: "openai_direct";
  /** Persisted effort; only authenticated internal evaluations may override it. */
  agent_reasoning_effort?: EvaluationReasoningEffort;
  /** Academic Writing body chapter only — framing context, never evidence. */
  academic_context?: AcademicProjectContext | null;
  footnote_offset?: number;
  /** Evaluation-only deliverable-level research contract. */
  research_contract?: string | null;
  /** "sources" terminates in the Source Renderer instead of the drafter. */
  output_mode?: "answer" | "sources";
  conversation_context?: string | null;
  /** Action-router decision (chat answer path); retained with the run. */
  model_route?: ModelRoute | null;
}): Intake {
  if (input.agent_transport !== undefined && (input.agent_transport !== "openai_direct" || input.agent_direct_provider)) {
    throw new Error("ordinary_transport_pilot_conflict");
  }
  const question = (input.question ?? "").trim();
  const dockets = detectDockets(question).map((d) => ({
    docket_id: d.docket_id,
    display: `${d.prefix_he} ${d.number}`,
    variants: d.variants,
  }));
  const statutes = detectStatuteSections(question).map((s) => ({
    statute: s.statute_title_he,
    section: s.section || null,
    variants: [s.section_display].filter(Boolean),
  }));
  return {
    run_id: input.run_id,
    question,
    normalized_question: question.replace(/\s+/g, " ").trim(),
    docket_obligations: dockets,
    statute_obligations: statutes,
    attachment_text: input.attachment_text?.trim() || null,
    attachments: (input.attachments ?? []).slice(0, 5),
    attachment_owner_id: input.attachment_owner_id ?? null,
    // Research depth is the Research Agent's decision, including for academic
    // body chapters — no deterministic classification here.
    budgets: {
      ...(input.output_mode === "sources" ? SOURCE_SEARCH_BUDGETS : DEFAULT_BUDGETS),
      ...(input.budgets ?? {}),
    },
    agent_model: input.agent_model?.trim() || input.model_route?.model_id || null,
    ...(input.agent_direct_provider ? { agent_direct_provider: input.agent_direct_provider } : {}),
    ...(input.agent_transport === "openai_direct" ? { agent_transport: "openai_direct" as const } : {}),
    model_route: input.model_route ?? null,
    // Production answer path: the agent writes the answer. Only the emergency
    // env rollback (V2_USE_SEPARATE_DRAFTER=true) restores the separate drafter.
    ...(input.output_mode !== "sources" && !separateDrafterEnabled()
      ? { agent_authored_answer: true, ask_user_enabled: true }
      : {}),
    ...(input.agent_reasoning_effort !== undefined ? { agent_reasoning_effort: input.agent_reasoning_effort } : {}),
    academic_context: input.academic_context ?? null,
    footnote_offset: Math.max(0, Math.floor(input.footnote_offset ?? 0)),
    research_contract: input.output_mode === "sources"
      ? (input.research_contract?.trim() || SOURCE_SCOUTING_CONTRACT)
      : (input.research_contract?.trim() || null),
    output_mode: input.output_mode === "sources" ? "sources" : "answer",
    conversation_context: input.conversation_context?.trim() || null,
  };
}

/**
 * Chunked execution: a single worker only ever runs a bounded slice of the
 * research loop. When the slice ends without a memo, the agent state is
 * serialized and a fresh invocation resumes it — long literature-scale runs
 * therefore survive the lifetime of one edge worker.
 */
export const CHUNK = {
  MAX_STEPS: 8,
  MAX_MS: 90_000,
  MAX_CHUNKS: 8,
};

export interface ResumeState {
  pending_attachments?: Intake["attachments"];
  agent_state: AgentStateJson;
  chunk_index: number;
  usage: UsageLedger;
  started_at: number;
  /** Timing ledger carried across chunks (measurement only). */
  timing?: RunTimingJson;
  /** When the previous chunk stopped — the next chunk measures the gap. */
  paused_at?: number;
  /**
   * What `paused_at` means. "handoff": the chunk stopped voluntarily at a step
   * boundary, so the gap is pure hand-off idle time. "checkpoint": a mid-chunk
   * checkpoint written before further provider work — a resume from it means
   * the worker died, and the gap includes unfinished execution + stale
   * detection. Absent on rows written before this field existed.
   */
  pause_kind?: "handoff" | "checkpoint";
  /** Direct pilot repair crash: preserve data, require review instead of replaying the wrong pipeline phase. */
  direct_repair_checkpoint?: boolean;
  /** Set while/after the run waited for the user's clarification reply. */
  awaiting_since?: number;
  /** Versioned marker: initial research memo is complete (see beta/memoCheckpoint.ts). */
  pipeline_phase?: "memo_ready";
  pipeline_phase_version?: typeof MEMO_READY_VERSION;
}

async function selfInvokeResume(run_id: string, supabaseUrl: string, serviceKey: string) {
  return await invokeResumeHandoff(run_id, supabaseUrl, serviceKey);
}

/** Best-effort durability: a failed save is logged, never retried, never handed off. */
export async function saveMemoReadyCheckpoint(
  admin: SupabaseClient,
  intake: Intake,
  resume: ResumeState,
  job: BetaJob | null,
  stage: unknown,
  chunk_index: number,
): Promise<boolean> {
  try {
    const { error } = await admin.from("v2_eval_runs").update({
      agent_state: { resume, intake, job, stage },
      chunk_index,
      last_beat_at: new Date().toISOString(),
    }).eq(intake.agent_direct_provider ? "id" : "run_id", intake.run_id);
    if (error) {
      console.warn(JSON.stringify({ event: "v2_memo_ready_save_failed", run_id: intake.run_id }));
      return false;
    }
    return true;
  } catch {
    console.warn(JSON.stringify({ event: "v2_memo_ready_save_failed", run_id: intake.run_id }));
    return false;
  }
}

async function runPipeline(
  admin: SupabaseClient,
  intake: Intake,
  opts: {
    resume?: ResumeState | null;
    chunked?: boolean;
    progress?: ProgressSink;
    /** Carried into the mid-chunk checkpoint so an unattended resume can still
     * finalize the user-facing job row. */
    job?: BetaJob | null;
    /** Live usage ledger holder so terminal writes capture current attempts. */
    liveUsage?: { current?: UsageLedger };
  } = {},
): Promise<
  | ({ ok: true; paused?: false } & Record<string, unknown>)
  | { ok: true; paused: true; run_id: string; resume: ResumeState; awaiting_user?: AskUserRequest }
> {
  const resume = opts.resume ?? null;
  if (resume?.agent_state?.stats?.design_a_pending_charge) throw new Error("design_a_dispatch_uncertain");
  const auditOnly = intake.d4_chat !== undefined ||
    (intake.research_variant !== undefined && independentAuthor(intake));
  if (intake.d4_chat !== undefined) {
    assertD4ChatScope(intake, opts.chunked, opts.job, !!resume?.pending_attachments?.length);
  } else if (auditOnly) {
    assertD4Scope(intake, opts.chunked, !!opts.job, !!resume?.pending_attachments?.length);
  }
  const invocationStart = Date.now();
  const started = resume?.started_at ?? invocationStart;
  // A continuation is optional. Do not give it a fresh worker window after
  // verification. Leave time for verification and saving the final answer.
  const correctionDeadline = invocationStart + CHUNK.MAX_MS - 15_000;
  const usage = resume?.usage ?? intake.paper?.usage ?? newUsageLedger();
  if (opts.liveUsage) opts.liveUsage.current = usage;
  if (isDirectPilotState({ intake }) && !intake.agent_direct_provider) {
    throw new Error("invalid_direct_provider");
  }
  if (intake.agent_reasoning_effort === "max" && (usage.reasoning_max_mismatch_calls ?? 0) > 0) {
    throw new Error("max_reasoning_experiment_failed:restored_effort_mismatch");
  }
  if (intake.agent_transport !== undefined && (intake.agent_transport !== "openai_direct" || intake.agent_direct_provider ||
    intake.agent_model !== ORDINARY_RESEARCH_MODEL)) {
    throw new Error("ordinary_transport_pilot_conflict");
  }
  if (intake.agent_direct_provider && usage.direct_provider_failed) {
    throw new Error("direct_pilot_already_failed");
  }
  if (intake.agent_direct_provider && resume?.direct_repair_checkpoint) {
    throw new Error("direct_repair_resume_requires_review");
  }
  const repairResumeError = ordinaryRepairResumeError(intake, resume);
  if (repairResumeError) throw new Error(repairResumeError);
  const models = modelConfig();
  // New public runs persist their fixed model/effort. Existing checkpoints and
  // internal evaluations keep their recorded choice (or legacy env default).
  // Verifier and drafter are always the configured defaults.
  const agentModel = intake.agent_model || models.agent;
  if (intake.agent_direct_provider) {
    const runError = directPilotRunError(intake.run_id, Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID"));
    if (runError) throw new Error(runError);
    const error = directProviderConfigError(intake.agent_direct_provider, agentModel, intake.agent_reasoning_effort);
    if (error || Deno.env.get("V2_DIRECT_PROVIDER_PILOT") !== intake.agent_direct_provider.provider) {
      throw new Error(error ?? "direct_provider_pilot_disabled");
    }
  }
  if (intake.paper?.phase === "assemble") {
    if (resume || intake.agent_direct_provider) throw new Error("invalid_paper_assembly");
    return { ok: true, run_id: intake.run_id, ...assemblePaper(intake.paper) };
  }
  const prior = resume ? deserializeAgentState(intake, resume.agent_state) : null;
  const uploads = !prior && intake.paper?.documents;
  const store = prior?.store ?? (uploads ? EvidenceStore.fromJSON(uploads) : new EvidenceStore());
  // The normal agent checkpoint now owns the document bodies, avoid storing them twice.
  if (intake.paper) delete intake.paper.documents;
  const chunk_index = (resume?.chunk_index ?? 0) + 1;
  const timer = RunTimer.fromJSON(resume?.timing);
  // Time spent between a paused chunk and the worker that picks it up is
  // orchestration cost, not research cost — measure it explicitly.
  if (resume?.paused_at) timer.add(resumeGapPhase(resume.pause_kind), Date.now() - resume.paused_at);
  // Resuming after an ask_user reply: the wait is user time, never research
  // time and never a stall. Budgets, evidence and usage continue unchanged.
  if (resume?.awaiting_since && prior) {
    const waited = Math.max(0, Date.now() - resume.awaiting_since);
    timer.add("awaiting_user", waited);
    prior.stats = {
      ...prior.stats,
      user_clarification_turns: (prior.stats?.user_clarification_turns ?? 0) + 1,
      awaiting_user_duration_ms: (prior.stats?.awaiting_user_duration_ms ?? 0) + waited,
    };
  }
  const heartbeat = () => opts.progress?.heartbeat();

  // ── User-uploaded documents become evidence sources BEFORE research ─────
  // Only on the first chunk: a resumed run restores them from the serialized
  // EvidenceStore, so a preloaded attachment survives worker handover.
  let attachments = EMPTY_ATTACHMENT_TELEMETRY;
  if (!resume && !uploads && (intake.attachments?.length ?? 0) > 0) {
    try {
      attachments = await preloadUserDocuments(admin, intake, store);
    } catch (e) {
      attachments = {
        ...EMPTY_ATTACHMENT_TELEMETRY,
        attachment_count: intake.attachments?.length ?? 0,
        attachment_extract_errors: [{
          file_name: "*",
          message: e instanceof Error ? e.message : String(e),
        }],
      };
    }
  } else if (resume?.pending_attachments?.length && prior) {
    attachments = await preloadReplyDocuments(admin, intake, store, prior.messages, resume.pending_attachments);
  } else if (resume || uploads) {
    attachments = {
      ...EMPTY_ATTACHMENT_TELEMETRY,
      attachment_count: intake.attachments?.length ?? 0,
      attachment_sources_preloaded: store.all()
        .filter((s) => s.origin === "user_document")
        .map((s) => s.source_id),
    };
    attachments.attachment_documents_loaded = attachments.attachment_sources_preloaded.length;
  }

  // Never reset policy counters, replay a local lookup or add another user
  // message when resuming an interrupted tool turn or a paused question.
  let researchHint: string | undefined;
  if (!resume && intake.task_plan && !intake.paper) {
    applyResearchBudget(intake);
    researchHint = initialResearchHint(intake, store);
  }

  // Egress ledgers are module globals in a reused isolate: a cap or a stop
  // reason from an earlier run must never suppress acquisition in this one.
  // Caps, backoff and the relay host allowlist are untouched.
  if (!resume) resetEgressStateForRun();

  const saveCheckpoint = async (state: AgentStateJson, directRepair = false): Promise<boolean> => {
    const observed = runtimeDiagnosticsActive(), checkpointStarted = observed ? performance.now() : 0;
    // Counts/lengths only. Never encode the full checkpoint a second time for diagnostics.
    if (observed) runtimeCheckpoint(state);
    let checkpointOk = false;
    try {
    const query = admin.from("v2_eval_runs").update({
      agent_state: {
        resume: {
          agent_state: state,
          chunk_index: chunk_index - 1,
          usage,
          started_at: started,
          timing: timer.toJSON(),
          paused_at: Date.now(),
          pause_kind: "checkpoint",
          ...repairCheckpointFields(intake, directRepair),
        },
        intake,
        // Without these a mid-chunk recovery would lose the user's job.
        job: opts.job ?? null,
        stage: opts.progress?.current() ?? null,
      },
      chunk_index,
      last_beat_at: new Date().toISOString(),
    }).eq(intake.agent_direct_provider ? "id" : "run_id", intake.run_id);
    const strictCheckpoint = !!intake.agent_direct_provider || intake.agent_transport === "openai_direct" || compactPilot(intake);
    const saved = strictCheckpoint ? await query.select("run_id").maybeSingle() : await query;
    const error = saved.error || (strictCheckpoint && !saved.data);
    if (error) console.warn(JSON.stringify({ event: "v2_agent_checkpoint_save_failed", run_id: intake.run_id }));
    checkpointOk = !error;
    return checkpointOk;
    } finally {
      if (observed) runtimeDiagnostic("checkpoint_end", { ok: Number(checkpointOk), elapsed_ms: performance.now() - checkpointStarted });
    }
  };

  // ── Research (one bounded chunk when chunked execution is requested) ─────
  // A valid memo_ready marker means the initial research call already
  // completed: reuse its memo, run every downstream gate unchanged.
  const memoReady = !!prior && isValidMemoReady(resume);
  let agent = memoReady ? restoreMemoReadyResult(prior!) : await runResearchAgent({
    admin,
    intake,
    store,
    model: agentModel,
    usage,
    priorMessages: prior?.messages,
    extraUserMessage: researchHint,
    policy: prior?.policy,
    discovered: prior?.discovered,
    commit: prior?.commit,
    ledger: prior?.ledger,
    trace: prior?.trace,
    stats: prior?.stats,
    pendingToolTurn: prior?.pending_tool_turn,
    // A clarification reply changes the conversation: keep diagnostics, end confirmability.
    pendingCoverage: prior?.pending_coverage && resume?.awaiting_since
      ? { ...prior.pending_coverage, confirmable: false }
      : prior?.pending_coverage,
    timer,
    chunkIndex: chunk_index,
    heartbeat,
    onActivity: (kind) => { void opts.progress?.advance(kind); },
    maxStepsThisChunk: opts.chunked ? CHUNK.MAX_STEPS : undefined,
    deadlineAt: opts.chunked ? Date.now() + CHUNK.MAX_MS : undefined,
    checkpoint: opts.chunked ? saveCheckpoint : undefined,
  });

  // ask_user: park the run with the full checkpoint. Not a final answer.
  if (agent.awaiting_user && !agent.memo) {
    return {
      ok: true,
      paused: true,
      run_id: intake.run_id,
      awaiting_user: agent.awaiting_user,
      resume: {
        agent_state: serializeAgentState({ result: agent, store }),
        chunk_index,
        usage,
        started_at: started,
        timing: timer.toJSON(),
        awaiting_since: Date.now(),
      },
    };
  }

  if (agent.paused && !agent.memo && chunk_index < CHUNK.MAX_CHUNKS) {
    return {
      ok: true,
      paused: true,
      run_id: intake.run_id,
      resume: {
        agent_state: serializeAgentState({ result: agent, store }),
        chunk_index,
        usage,
        started_at: started,
        timing: timer.toJSON(),
        paused_at: Date.now(),
        pause_kind: "handoff",
      },
    };
  }

  // A persisted memo is also the immutable D4 submission on recovery.
  const submittedAt = memoReady ? resume?.paused_at ?? Date.now() : Date.now();
  if (opts.chunked && !memoReady && agent.memo) {
    await saveMemoReadyCheckpoint(admin, intake, {
      agent_state: freezeForCheckpoint(serializeAgentState({ result: agent, store })),
      chunk_index: chunk_index - 1,
      usage: freezeForCheckpoint(usage),
      started_at: started,
      timing: timer.toJSON(),
      paused_at: auditOnly ? submittedAt : Date.now(),
      pause_kind: "checkpoint",
      pipeline_phase: "memo_ready",
      pipeline_phase_version: MEMO_READY_VERSION,
    }, opts.job ?? null, opts.progress?.current() ?? null, chunk_index);
  }

  await opts.progress?.advance("verifying");

  const expected: ExpectedIdentity = {
    dockets: intake.docket_obligations.map((d) => d.display),
    statutes: intake.statute_obligations.map((s) => ({ statute: s.statute, section: s.section })),
  };

  if (auditOnly) {
    const submission = {
      intake, agent, store, expected, started, submittedAt, chunkIndex: chunk_index,
      model: models.verifier, usage, recovered: memoReady, turns: timer.turns,
    };
    if (intake.d4_chat) {
      assertD4ChatScope(intake, opts.chunked, opts.job, !!resume?.pending_attachments?.length);
      return finishD4Chat(submission);
    }
    assertD4Scope(intake, opts.chunked, !!opts.job, !!resume?.pending_attachments?.length);
    if (intake.research_variant === "design_a") {
      // Freeze the submitted answer before starting either billable audit.
      const frozen = serializeAgentState({ result: agent, store });
      frozen.stats.design_a_pending_charge = "audit";
      if (!await saveCheckpoint(frozen)) throw new Error("design_a_dispatch_not_saved");
    }
    return finishD4Evaluation(submission);
  }

  // Same policy for interactive answers and internal evaluations. Source packs,
  // chapter assembly, rollback drafter and pinned provider pilots stay unchanged.
  const answerReview = usesAnswerReview(intake);
  let repair_cycles = 0;
  let verification = agent.memo
    ? await timer.time("verification_model", () =>
      verifyMemo({
        allowJoint: answerReview,
        memo: agent.memo!,
        store,
        expected,
        model: models.verifier,
        usage,
      }))
    : null;
  await heartbeat();

  // ── One bounded repair cycle, driven by verification rejections ─────────
  // This early pass is for evidence that still needs to be acquired. Later,
  // if the verified answer leaves part of the question unanswered, the agent
  // may also split or narrow a rejected proposition against material already read.
  const repairDecision = verification
    ? decideResearchRepair(verification, {
      question: intake.question,
      issue_summary: agent.memo?.issue_summary,
      // Answer mode only. Source mode keeps its existing repair semantics.
      assess_empty_core_sufficiency: intake.output_mode !== "sources",
    })
    : { repair: false, reason: "no_unsupported_core_claims" as const, coverage: undefined };
  const coverage = repairDecision.coverage;
  const repair_due_to_central_insufficiency =
    repairDecision.reason === "central_issue_not_covered_after_narrowing";
  let repair_acceptance_reason: string | null = null;
  // Evaluation-only forensics: the full per-claim verification chain of the
  // memo as first written, captured before any repair can replace it.
  const forensics_pre_repair = buildVerificationForensics(agent.memo, verification);
  let forensics_repaired: ForensicEvidenceRow[] = [];
  const repairCapacityExhausted = repairDecision.repair && agent.policy.allExhausted();
  const repair_skip_reason = repairDecision.repair
    ? (repairCapacityExhausted ? "research_capacity_exhausted" : null)
    : repairDecision.reason;
  const needsRepair = repairDecision.repair && !repairCapacityExhausted;

  if (agent.memo && verification && needsRepair) {
    repair_cycles = 1;
    const repaired = await runResearchAgent({
      allowAskUser: false,
      ...repairCheckpointOption(intake, (state: AgentStateJson) => saveCheckpoint(state, true)),
      admin,
      intake,
      store,
      model: agentModel,
      usage,
      timer,
      chunkIndex: chunk_index,
      heartbeat,
      priorMessages: agent.messages,
      extraUserMessage: repair_due_to_central_insufficiency
        ? buildCoverageRepairMessage({
          question: intake.question,
          issue_summary: agent.memo.issue_summary,
          verified: verification.pack.claims,
          unsupported: verification.pack.unsupported_claims,
        })
        : buildRepairMessage({
          unsupported: verification.pack.unsupported_claims,
          rejected: verification.rejected,
        }),
      policy: agent.policy,
      discovered: agent.discovered,
      // Repair continues the SAME run: acquisition memory, commit discipline and
      // cumulative counters must not restart. Trace stays fresh and is merged below.
      ledger: agent.ledger,
      commit: agent.commit,
      stats: agent.stats,
    });
    if (repaired.memo) {
      const reVerified = await timer.time("verification_model", () =>
        verifyMemo({
          allowJoint: answerReview,
          memo: repaired.memo!,
          store,
          expected,
          model: models.verifier,
          usage,
        }));
      const acceptance = decideRepairAcceptance({
        triggerReason: repairDecision.reason,
        before: verification,
        after: reVerified,
        question: intake.question,
        // Judge the repair against the SAME central-issue frame that triggered
        // it. The repaired memo must not move the goalposts by redefining its
        // own issue_summary.
        issue_summary: agent.memo.issue_summary,
      });
      forensics_repaired = buildVerificationForensics(repaired.memo, reVerified);
      repair_acceptance_reason = acceptance.reason;
      if (acceptance.accept) {
        agent = { ...repaired, trace: [...agent.trace, ...repaired.trace] };
        verification = reVerified;
      }

    }
  }

  // ═════ SOURCE SEARCH — terminate in the Source Renderer ═════════════════
  // Same agent, same tools, same evidence store, same verification. The run
  // simply ends in a deterministic source pack: no drafter, no answer
  // citation synthesis, no temporal/derivative answer safeguards.
  if (intake.output_mode === "sources") {
    const source_pack = buildSourcePack({
      run_id: intake.run_id,
      question: intake.question,
      sources: store.all(),
      verification,
      memo: agent.memo ?? null,
      discovered: [...agent.discovered.values()],
    });
    const sourcesTelemetry = {
      run_id: intake.run_id,
      output_mode: "sources",
      ...(intake.agent_direct_provider ? { agent_provider: intake.agent_direct_provider.provider, direct_provider_attempts: usage.direct_provider_attempts ?? [] } : {}),
      reasoning_effort: intake.agent_reasoning_effort ?? "medium",
      reasoning_max_requested_calls: usage.reasoning_max_requested_calls ?? 0,
      reasoning_max_confirmed_calls: usage.reasoning_max_confirmed_calls ?? 0,
      reasoning_max_unreported_calls: usage.reasoning_max_unreported_calls ?? 0,
      reasoning_max_mismatch_calls: usage.reasoning_max_mismatch_calls ?? 0,
      agent_steps: agent.policy.steps,
      search_calls: agent.policy.search_calls,
      fetch_calls: agent.policy.fetch_calls,
      fetch_retry_calls: agent.policy.fetch_retry_calls,
      lookup_calls: agent.policy.lookup_calls,
      documents_fetched: store.all().length,
      successful_body_reads: store.readable().length,
      recommended_source_count: source_pack.recommended.length,
      lead_count: source_pack.leads.length,
      identity_verified_pairs: verification?.counters.identity_verified_pairs ?? 0,
      span_verified_pairs: verification?.counters.span_verified_pairs ?? 0,
      drafter_invoked: false,
      latency_ms: Date.now() - started,
      model_calls: usage.model_calls,
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      chunks_executed: chunk_index,
    pipeline: "legal-research-v2",
    attachment_count: attachments.attachment_count,
    attachment_documents_loaded: attachments.attachment_documents_loaded,
    attachment_chars_loaded: attachments.attachment_chars_loaded,
    attachment_extract_errors: attachments.attachment_extract_errors,
    attachment_sources_preloaded: attachments.attachment_sources_preloaded,
    attachment_sources_cited: [],
    attachment_authority_rejections: (verification?.rejected ?? []).filter((r) =>
      r.reason === "user_document_not_legal_authority"
    ).length,
    /** body_only_identity_v1 — why an uploaded document was / was not authority. */
    authority_promotions: verification?.authority_promotions ?? [],
      phase_ms: timer.totalsMs(),
    };
    const document_coverage = assessDocumentCoverage(intake, intake.task_plan?.document_scope === "full");
    const sourceRequirements = intake.task_plan && source_pack.recommended.length
      ? await unmetRequirements(intake.task_plan, intake.question, JSON.stringify(source_pack.recommended), models.verifier, usage)
      : [];
    const gaps = [...new Set([
      ...(source_pack.recommended.length ? [] : ["לא אותרו מקורות שניתן היה לקרוא ולאמת."]),
      ...sourceRequirements, ...(agent.memo?.unresolved_questions ?? []),
      ...(document_coverage.notice ? [document_coverage.notice] : []),
    ])];
    return {
      ok: true,
      run_id: intake.run_id,
      output_mode: "sources",
      task_kind: "sources", gaps, document_coverage,
      completeness_status: !source_pack.recommended.length ? "insufficient" : gaps.length ? "partial"
        : intake.task_plan && agent.memo?.research_complete === true ? "complete" : "unknown",
      source_pack,
      answer_markdown: "",
      footnotes: [],
      invariant_errors: [],
      unresolved_questions: agent.memo?.unresolved_questions ?? [],
      agent_error: agent.error ?? null,
      drafter_error: null,
      agent_trace: agent.trace,
      telemetry: sourcesTelemetry,
    };
  }

  // ═════ SAFEGUARD A — current-law / temporal validity ════════════════════
  // A claim about what the law IS now needs a current authoritative check.
  // Old sources are never downgraded for being old; only current-state claims
  // are gated. Missing is better than wrong.
  const advisories: string[] = [];
  let temporalCounters = newTemporalCounters();
  let temporalAssessments: TemporalAssessment[] = [];
  if (verification && verification.pack.claims.length) {
    const t = await timer.time("temporal_model", () =>
      assessTemporalValidity({
        asOf: intake.task_plan?.as_of ?? undefined,
        pack: verification!.pack,
        store,
        model: models.verifier,
        usage,
      }));
    temporalCounters = t.counters;
    temporalAssessments = t.assessments;
    await heartbeat();

    // One targeted temporal repair when a current-state claim is stale or unverifiable.
    const needsTemporalRepair = agent.memo &&
      t.assessments.some((a) => a.temporal_status !== "current_verified") &&
      !agent.policy.allExhausted();
    if (needsTemporalRepair) {
      temporalCounters.temporal_repairs = 1;
      const repaired = await runResearchAgent({
      allowAskUser: false,
      ...repairCheckpointOption(intake, (state: AgentStateJson) => saveCheckpoint(state, true)),
        admin,
        intake,
        store,
        model: agentModel,
        usage,
        timer,
        chunkIndex: chunk_index,
        heartbeat,
        priorMessages: agent.messages,
        extraUserMessage: buildTemporalRepairMessage(t.assessments),
        policy: agent.policy,
        discovered: agent.discovered,
        ledger: agent.ledger,
        commit: agent.commit,
        stats: agent.stats,
      });
      if (repaired.memo) {
        const reVerified = await timer.time("verification_model", () =>
          verifyMemo({
            allowJoint: answerReview,
            memo: repaired.memo!,
            store,
            expected,
            model: models.verifier,
            usage,
          }));
        const reTemporal = await timer.time("temporal_model", () =>
          assessTemporalValidity({
            asOf: intake.task_plan?.as_of ?? undefined,
            pack: reVerified.pack,
            store,
            model: models.verifier,
            usage,
          }));
        agent = { ...repaired, trace: [...agent.trace, ...repaired.trace] };
        verification = reVerified;
        temporalAssessments = reTemporal.assessments;
        temporalCounters = { ...reTemporal.counters, temporal_repairs: 1 };
      }
    }
  }
  if (verification && temporalAssessments.length) {
    const gated = applyTemporalGate(verification.pack, temporalAssessments);
    verification = { ...verification, pack: gated.pack };
    advisories.push(...gated.advisories);
  }

  // ═════ SAFEGUARD B — unreadable primary authority fallback ══════════════
  const obligations = intake.docket_obligations.map((d) => d.display);
  let gapReport = verification
    ? assessPrimaryGap(verification.pack, store, obligations)
    : { obligations, unreadable: obligations, derivative: [] };
  let derivative_fallback_attempted = false;
  if (
    verification && agent.memo && obligations.length &&
    shouldAttemptDerivativeFallback(gapReport) && !agent.policy.allExhausted()
  ) {
    derivative_fallback_attempted = true;
    const missing = gapReport.unreadable.filter((d) => !gapReport.derivative.includes(d));
    const fallback = await runResearchAgent({
      allowAskUser: false,
      ...repairCheckpointOption(intake, (state: AgentStateJson) => saveCheckpoint(state, true)),
      admin,
      intake,
      store,
      model: agentModel,
      usage,
      timer,
      chunkIndex: chunk_index,
      heartbeat,
      priorMessages: agent.messages,
      extraUserMessage: buildDerivativeFallbackMessage(missing),
      policy: agent.policy,
      discovered: agent.discovered,
      ledger: agent.ledger,
      commit: agent.commit,
      stats: agent.stats,
    });
    if (fallback.memo) {
      // Same body / identity / span / support checks — nothing is loosened.
      const reVerified = await timer.time("verification_model", () =>
        verifyMemo({
          allowJoint: answerReview,
          memo: fallback.memo!,
          store,
          expected,
          model: models.verifier,
          usage,
        }));
      const reTemporal = await timer.time("temporal_model", () =>
        assessTemporalValidity({ asOf: intake.task_plan?.as_of ?? undefined, pack: reVerified.pack, store, model: models.verifier, usage }));
      const gated = applyTemporalGate(reVerified.pack, reTemporal.assessments);
      const reGap = assessPrimaryGap(gated.pack, store, obligations);
      if (gated.pack.claims.length >= verification.pack.claims.length &&
        improvesAuthorityCoverage(gapReport, reGap) &&
        (!intake.agent_authored_answer || !!fallback.memo.answer_blocks?.length)) {
        agent = { ...fallback, trace: [...agent.trace, ...fallback.trace] };
        verification = { ...reVerified, pack: gated.pack };
        temporalCounters = { ...reTemporal.counters, temporal_repairs: temporalCounters.temporal_repairs };
        advisories.splice(0, advisories.length, ...gated.advisories);
        gapReport = reGap;
      }
    }
  }

  if (verification) {
    verification = {
      ...verification,
      pack: annotateProvenance(verification.pack, store, obligations),
    };
    // A deterministic disclosure is added once, after any further repairs.
    if (gapReport.derivative.length) advisories.push(
      "ייחס את הקביעה למקור העקיף ואל תייחס ציטוט לפסק הדין המקורי. גילוי נפרד יתווסף אוטומטית.",
    );
  }

  await opts.progress?.advance("writing");

  // Both candidate and baseline pass through the exact same checks. Keep
  // publication state local so a rejected edit cannot change cited evidence.
  const firstIssueSummary = agent.memo?.issue_summary;
  const prepareDelivery = async (agent: AgentRunResult, verification: VerificationOutcome | null,
    advisories: string[], priorReview?: { audit: FinalAnswerAudit; text: string; notes: ReturnType<typeof renderAnswer>["footnotes"] }) => {
    // ── Draft + deterministic render ────────────────────────────────────────
    const pack = verification?.pack ?? { claims: [], unsupported_claims: [] };

    // High-level, source-level gap notices. Rejected propositions themselves are
    // NEVER handed to the drafter — they stay in telemetry.
    const unresolvedAuthorities = agent.ledger.all()
      .filter((r) => !r.acquired_source_id)
      .map((r) => r.authority_key);
    const unusableSources = store.all()
      .filter((s) => !(s.fetch_status === "ok" && s.is_actual_document))
      .map((s) => s.title || s.url || s.source_id);
    const gapNotices: string[] = [];
    if (unresolvedAuthorities.length) {
      gapNotices.push(
        `לא הושג נוסח קריא עבור: ${unresolvedAuthorities.slice(0, 4).join(", ")}.`,
      );
    }
    if (unusableSources.length) {
      gapNotices.push(
        `מקורות שנוסו ולא סיפקו טקסט שמיש: ${unusableSources.slice(0, 3).map((t) => String(t).slice(0, 70)).join("; ")}.`,
      );
    }
    // Verified synthesis projection — computed AFTER verification, accepted
    // repair, the temporal gate and provenance handling, against the final pack.
    // `agent.memo` is always the accepted memo (repairs replace `agent` wholesale),
    // so memo and synthesis can never come from different research states.
    const synthesisProjection = projectVerifiedSynthesis(agent.memo?.research_synthesis, pack);

    // Agent-owned description of the deliverable. Writing guidance only — it is
    // never evidence and can never add a claim.
    const draftingBrief = agent.memo?.drafting_brief ?? null;
    // The academic guide follows the deliverable, not only the Academic Writing
    // project: an academic chapter asked for in ordinary research gets it too.
    const academicRole = intake.academic_context?.chapter.role ?? "body";
    const academicGuide = intake.academic_context
      ? {
        guide: buildAcademicWritingGuide(academicRole),
        contextBlock: buildProjectContextBlock(intake.academic_context),
      }
      : isAcademicDeliverable(draftingBrief)
      ? {
        guide: buildAcademicWritingGuide(academicGuideRole(draftingBrief)),
      }
      : null;

    // ═════ Agent-authored answer — production answer path ═══════════════════
    // The SAME research agent wrote answer_blocks inside its memo. Verification
    // above is unchanged; here each block is gated against surviving claims and
    // its citations derive from verified claims only. No separate drafter.
    let agentAnswerTelemetry: Record<string, unknown> = {
      agent_authored_answer_enabled: false,
      separate_drafter_called: true,
      agent_reasoning_effort: intake.agent_reasoning_effort ?? "medium",
    };
    let draft: Awaited<ReturnType<typeof runDrafter>>;
    let answerValidationIncomplete = false;
    const affectedBlocks: BlockFeedback[] = [];
    let applications: [string, string][] = [];
    let finalCitedClaims: Set<string> | undefined;
    let resolvedSynthesis: string[] = [];
    if (intake.agent_authored_answer) {
      const initialBlocks = agent.memo?.answer_blocks ?? [];
      const claimGate = gateAnswerBlocks(
        initialBlocks,
        pack,
        (agent.memo?.claims ?? []).map((c) => c.claim_id),
      );
      const focused = await reviewVerifiedBlocks({
        original: claimGate,
        pack,
        reviewBases: verification?.review_bases,
        check: gate => timer.time("verification_model", () =>
          checkAnswerBlockCoverage({ gate, pack, model: models.verifier, usage,
            applicationStore: requiresApplication(intake.task_plan) ? store : undefined })),
      });
      const { gate: finalGate, review: coverage } = focused;
      answerValidationIncomplete = !!focused.error;
      if (answerReview) for (const g of finalGate.blocks) {
        const original = initialBlocks[g.index];
        if (!original || (g.status !== "requires_repair" && g.block.text === original.text)) continue;
        const verdict = coverage.verdicts.find(v => v.block_index === g.index);
        affectedBlocks.push({
          index: g.index, status: g.status === "requires_repair" ? "dropped" : "narrowed",
          claim_ids: original.claim_ids,
          reason: g.coverage_issue || (typeof verdict?.reason === "string" && verdict.reason) ||
            (g.unknown_claim_ids.length ? "unknown_claim" : g.failed_claim_ids.length ? "failed_claim" : "unsupported_text"),
        });
      }
      resolvedSynthesis = focused.resolved;
      const coverageCounts = {
        covered: coverage.verdicts.filter((v) => v.coverage === "covered").length,
        overclaims: coverage.verdicts.filter((v) => v.coverage === "overclaims").length,
        substantive: coverage.verdicts.filter((v) => v.coverage === "substantive").length,
      };
      const claimRefs = initialBlocks.reduce((n, b) => n + b.claim_ids.length, 0);
      const uniqueClaims = new Set(initialBlocks.flatMap((b) => b.claim_ids));
      const memoClaimSources = new Map(
        (agent.memo?.claims ?? []).map((c) => [c.claim_id, c.evidence.map((e) => e.source_id)]),
      );
      const uniqueSources = new Set<string>();
      for (const id of uniqueClaims) for (const s of memoClaimSources.get(id) ?? []) uniqueSources.add(s);
      const finalBlocks = finalGate.accepted;
      finalCitedClaims = citedClaimIds(finalGate);
      applications = finalGate.blocks.flatMap(g => g.status === "accepted" && g.application_sources
        ? [g.application_sources] : []);
      const repairTriggered = focused.needsReview > 0;
      draft = {
        blocks: finalBlocks,
        dropped_source_ids: [],
        ...(initialBlocks.length ? {} : { error: "agent_answer_missing" }),
      } as Awaited<ReturnType<typeof runDrafter>>;
      agentAnswerTelemetry = {
        agent_authored_answer_enabled: true,
        agent_reasoning_effort: intake.agent_reasoning_effort ?? "medium",
        separate_drafter_called: false,
        agent_answer_blocks_initial: initialBlocks.length,
        agent_answer_words_initial: agentAnswerWordCount(initialBlocks),
        agent_answer_claim_refs: claimRefs,
        agent_answer_unique_claims: uniqueClaims.size,
        agent_answer_unique_sources: uniqueSources.size,
        answer_blocks_all_claims_verified: claimGate.blocks.filter((g) => g.status === "accepted").length,
        answer_blocks_framing_only: claimGate.blocks.filter((g) => g.status === "framing").length,
        answer_blocks_requiring_repair: focused.needsReview,
        answer_blocks_clean_first_pass: !repairTriggered,
        claims_referenced_but_unverified: claimGate.claims_referenced_but_unverified,
        untrusted_model_source_ids: claimGate.blocks.reduce((n, g) => n + g.untrusted_source_ids.length, 0),
        agent_answer_repair_triggered: repairTriggered,
        answer_blocks: initialBlocks.length,
        answer_blocks_claim_covered: coverageCounts.covered,
        answer_blocks_overclaiming: coverageCounts.overclaims,
        answer_blocks_substantive_without_claims: coverageCounts.substantive,
        framing_blocks: claimGate.blocks.filter((g) => g.status === "framing").length,
        answer_coverage_checked: coverage.checked,
        answer_coverage_error: focused.error ?? null,
        answer_blocks_relinked: focused.relinked,
        answer_blocks_narrowed: focused.narrowed,
        answer_blocks_projected: focused.projected,
        repair_coverage_failures: focused.attempted - focused.narrowed,
        agent_answer_repair_outcome: !repairTriggered ? null : finalGate.requires_repair.length
          ? "retained_verified_blocks" : "focused_review",
        repair_research_calls: 0,
        repair_blocks_changed: focused.narrowed,
        repair_words_before: repairTriggered ? agentAnswerWordCount(initialBlocks) : null,
        repair_words_after: repairTriggered ? agentAnswerWordCount(finalBlocks) : null,
        repair_removed_claim_refs: [...uniqueClaims].filter(id => !finalCitedClaims!.has(id)).length,
        blocks_dropped_unverified: finalGate.requires_repair.length,
        final_verified_claims_used: finalCitedClaims.size,
      };
    } else {
      draft = await timer.time("drafting_model", () =>
        runDrafter({
          question: intake.question,
          pack,
          synthesis: synthesisProjection.synthesis,
          model: models.drafter,
          usage,
          advisories,
          gapNotices,
          brief: draftingBrief,
          academic: academicGuide,
        }));
    }

    // Only published claims can discharge obligations or require a disclosure.
    // The emergency drafter has source IDs but no claim IDs.
    const draftSources = new Set(draft.blocks.flatMap((b) => b.source_ids));
    const citedEvidencePack = {
      ...pack,
      // The original rejections stay in forensic telemetry. Rebound analysis
      // contributes no new evidence or authority to the delivered answer.
      unsupported_claims: pack.unsupported_claims.filter(c => !resolvedSynthesis.includes(c.claim_id)),
      claims: pack.claims
        .filter((c) => !finalCitedClaims || finalCitedClaims.has(c.claim_id))
        .map((c) => ({ ...c, sources: c.sources.filter((s) => draftSources.has(s.source_id)) }))
        .filter((c) => c.sources.length > 0),
    };
    const gapReport = assessPrimaryGap(citedEvidencePack, store, obligations);
    const derivative_disclosure_shown = gapReport.derivative.length > 0;
    const blocks = derivative_disclosure_shown
      ? [
        {
          type: "paragraph" as const,
          text: buildDerivativeDisclosure(gapReport.derivative),
          source_ids: [],
        },
        ...draft.blocks,
      ]
      : draft.blocks;
    const renderStarted = Date.now();
    const rendered = renderAnswer(blocks, citedEvidencePack, {
      footnote_offset: intake.footnote_offset ?? 0,
    });
    timer.add("rendering", Date.now() - renderStarted);

    // Evaluate what actually survived verification and rendering. Chapter checks
    // apply to one section. The whole request is checked again after assembly.
    const scope = intake.paper && intake.task_plan
      ? intake.task_plan.requirements.join(" • ") : intake.question;
    const document_coverage = assessDocumentCoverage(intake, intake.task_plan?.document_scope === "full");
    const unresolved = agent.memo?.unresolved_questions ?? [];
    const delivery = intake.task_plan && intake.paper?.phase !== "outline"
      ? await assessDelivery(intake.task_plan, scope, rendered.answer_markdown, models.verifier, usage,
        unresolved, document_coverage)
      : { missing: [], unresolved, limitations: [] };
    // Review the actual output, never the unfiltered memo. The issue list is
    // fixed before the agent receives feedback, including in plan-less evals.
    const reviewStart = { calls: usage.model_calls, input: usage.prompt_tokens, output: usage.completion_tokens };
    const audit = answerReview && agent.memo && verification
      ? await timer.time("verification_model", () => auditFinalAnswer({
        question: scope, text: rendered.answer_markdown, model: models.verifier, usage,
        requirements: [...(intake.task_plan?.requirements ?? []), ...(intake.audit_clarifications ?? []),
          ...(intake.task_plan?.clarifications ?? [])],
        previous: priorReview?.audit, priorText: priorReview?.text,
        footnotes: rendered.footnotes, priorFootnotes: priorReview?.notes,
      })) : undefined;
    const gaps = [...new Set([
      ...(audit?.status === "unavailable" ? ["לא ניתן היה לוודא שכל חלקי השאלה נענו."]
        : (audit?.missing ?? []).map(need => "חסר מענה מבוסס לחלק מהשאלה ״" + need + "״.")),
      ...delivery.missing, ...delivery.unresolved,
      ...(applicationMissing(intake.task_plan, applications, rendered.cited_source_ids)
        ? ["לא אומת יישום של הדין על הוראות המסמך באמצעות הפניות לשני המקורות."] : []),
      ...(document_coverage.notice ? [document_coverage.notice] : []),
      ...gapReport.unreadable.map((authority) => "לא נקרא המקור הראשוני של " + authority),
      ...(rendered.invariant_errors.length ? ["לא ניתן היה לאמת את כל ההפניות בתוצר."] : []),
      ...(answerValidationIncomplete || Number(agentAnswerTelemetry.blocks_dropped_unverified ?? 0) > 0
        ? ["חלק מהטענות לא קיבלו ביסוס מספיק."] : []),
    ])];
    const finalCoverage = verification ? decideResearchRepair({ ...verification, pack: citedEvidencePack }, {
      question: scope,
      issue_summary: firstIssueSummary,
      assess_empty_core_sufficiency: true,
    }).coverage : undefined;
    const completeness = assessAnswerCompleteness({
      memo: agent.memo,
      pack: citedEvidencePack,
      coverage: finalCoverage,
      scopeLimitations: delivery.limitations,
      requirementsCovered: intake.task_plan || audit ? !gaps.length && document_coverage.complete : undefined,
      reflectionCompleted: agent.stats.memo_coverage_check_triggered > 0,
      hasCitedAnswer: rendered.footnotes.length > 0 && draft.blocks.some((b) =>
        !!b.text?.trim() && b.source_ids.length > 0),
      answerGaps: gaps.length > 0 || answerValidationIncomplete || !!draft.error ||
        draft.dropped_source_ids.length > 0 ||
        Number(agentAnswerTelemetry.blocks_dropped_unverified ?? 0) > 0,
    });

    const checks: DeliveryChecks = {
      cited: rendered.footnotes.length, invariantErrors: rendered.invariant_errors.length,
      unsafe: answerValidationIncomplete || !!draft.error || draft.dropped_source_ids.length > 0,
      applicationMissing: applicationMissing(intake.task_plan, applications, rendered.cited_source_ids),
      missing: delivery.missing, unreadable: gapReport.unreadable, derivative: gapReport.derivative,
      coreGaps: citedEvidencePack.unsupported_claims.filter(c => c.importance === "core").length,
      scopeComplete: document_coverage.complete, unresolved: delivery.unresolved.length,
      coreLost: completeness.central_issue_covered === false,
      dropped: Number(agentAnswerTelemetry.blocks_dropped_unverified ?? 0),
    };
    return { pack, draftingBrief, agentAnswerTelemetry, draft, applications, delivery, audit, checks, affectedBlocks, reviewStart,
      citedEvidencePack, blocks, rendered, document_coverage, gaps, finalCoverage, completeness,
      unresolvedAuthorities, synthesisProjection, gapReport, derivative_disclosure_shown };
  };

  let delivered = await prepareDelivery(agent, verification, advisories);
  const before = delivered.audit;
  const reviewStart = delivered.reviewStart;
  // Never expose rejected text or explanations in beta telemetry.
  const beforeBlockChanges = delivered.affectedBlocks.map(({ index, status }) => ({ index, status }));
  const beforeWordCount = agentAnswerWordCount(delivered.draft.blocks);
  const stepsBeforeReview = agent.policy.steps;
  const toolCount = () => agent.policy.totalSearchCalls + agent.policy.raw_search_calls +
    agent.policy.fetch_calls + agent.policy.lookup_calls;
  const toolsBeforeReview = toolCount();
  let attempted = false;
  let outcome = !before ? "not_applicable" : before.status !== "ok" ? "unavailable" :
    !before.missing.length ? "covered" :
    agent.error || agent.paused || delivered.checks.unsafe ? "incomplete_validation" : "budget_exhausted";
  let correctionForensics: ForensicEvidenceRow[] = [];
  // A single optional feedback turn group, never recursion. Continue the same
  // run, counters and native pre-dispatch checkpoint. No reset after rejection.
  if (before?.status === "ok" && before.missing.length && verification && agent.memo &&
    !agent.error && !agent.paused && !delivered.checks.unsafe) {
    const turns = correctionWindow(agent.policy, intake.budgets.max_agent_steps);
    if (turns > 0 && Date.now() >= correctionDeadline) outcome = "time_exhausted";
    else if (turns > 0) {
      const feedback = buildCorrectionMessage({
        answer: delivered.rendered.answer_markdown, missing: before.missing, verification, turns,
        affectedBlocks: delivered.affectedBlocks,
        used: new Set(delivered.citedEvidencePack.claims.map(c => c.claim_id)),
      });
      attempted = true;
      await heartbeat();
      const candidate = await runResearchAgent({
        allowAskUser: false, answerCorrection: true,
        ...repairCheckpointOption(intake, (state: AgentStateJson) => saveCheckpoint(state, true)),
        admin, intake, store, model: agentModel, usage, timer, chunkIndex: chunk_index, heartbeat,
        priorMessages: agent.messages, extraUserMessage: feedback,
        policy: agent.policy, discovered: agent.discovered,
        ledger: agent.ledger, commit: agent.commit, stats: agent.stats,
        maxStepsThisChunk: turns, deadlineAt: correctionDeadline,
      });
      const trace = [...agent.trace, ...candidate.trace];
      agent = { ...agent, stats: candidate.stats, trace };
      outcome = candidate.error === "correction_budget_denied" ? "budget_denied" : "no_candidate";
      if (Date.now() >= correctionDeadline && outcome !== "budget_denied") outcome = "time_exhausted";
      else if (candidate.memo?.answer_blocks?.length && !candidate.error && !candidate.paused) {
        const memo = candidate.memo;
        const verified = await timer.time("verification_model", () => verifyMemo({
          memo, allowJoint: answerReview, store, expected, model: models.verifier, usage,
        }));
        correctionForensics = buildVerificationForensics(memo, verified);
        const temporal = await timer.time("temporal_model", () => assessTemporalValidity({
          asOf: intake.task_plan?.as_of ?? undefined, pack: verified.pack, store, model: models.verifier, usage,
        }));
        const gated = applyTemporalGate(verified.pack, temporal.assessments);
        const corrected = { ...verified, pack: annotateProvenance(gated.pack, store, obligations) };
        const proposed = await prepareDelivery(candidate, corrected, gated.advisories, {
          audit: before, text: delivered.rendered.answer_markdown, notes: delivered.rendered.footnotes,
        });
        const blocked = correctionBlocker(delivered.checks, proposed.checks);
        if (blocked) outcome = blocked;
        else if (!proposed.audit || !improvesFinalAnswer(before, proposed.audit)) outcome = "no_improvement";
        else {
          agent = { ...candidate, trace };
          verification = corrected;
          temporalCounters = { ...temporal.counters, temporal_repairs: temporalCounters.temporal_repairs };
          delivered = proposed;
          outcome = "accepted";
        }
      }
    }
  }
  const { pack, draftingBrief, agentAnswerTelemetry, draft, applications, delivery, citedEvidencePack,
    blocks, rendered, document_coverage, gaps, finalCoverage, completeness, unresolvedAuthorities,
    synthesisProjection, derivative_disclosure_shown } = delivered;
  gapReport = delivered.gapReport;

  // ── Telemetry ───────────────────────────────────────────────────────────
  const citedSet = new Set(rendered.cited_source_ids);
  // Per-stage funnel comes from verification itself, not from final-pack
  // membership: a source that passed identity but lost its span must not be
  // reported as an identity failure.
  const stages = verification?.per_source ?? {};
  const temporalOkSet = new Set<string>();
  for (const c of pack.claims) for (const s of c.sources) temporalOkSet.add(s.source_id);
  const source_funnel: SourceFunnelRow[] = store.all().map((s) => {
    const st = stages[s.source_id];
    return {
      source_id: s.source_id,
      title: s.title,
      url: s.url,
      discovered: true,
      fetched: s.fetch_status === "ok",
      readable: st?.readable ?? (s.fetch_status === "ok" && s.is_actual_document),
      identity_verified: st?.identity ?? false,
      identity_basis: st?.identity_basis ?? "not_submitted_as_evidence",
      span_verified: st?.span ?? false,
      support_verified: st?.support ?? false,
      temporal_ok: st?.support ? temporalOkSet.has(s.source_id) : undefined,
      terminal_stage: st?.terminal_stage,
      rejection_code: st?.rejection_code,
      cited: citedSet.has(s.source_id),
    };
  });

  // Source utilization: how much of what was readable reached the memo, the
  // verified pack and the answer. Observability only — never a gate.
  const readableIds = new Set(store.readable().map((s) => s.source_id));
  const memoSourceIds = new Set<string>();
  for (const c of agent.memo?.claims ?? []) {
    for (const e of c.evidence) if (e.source_id) memoSourceIds.add(e.source_id);
  }
  const packSourceIds = new Set<string>();
  for (const c of pack.claims) for (const s of c.sources) packSourceIds.add(s.source_id);
  const terminalLossStage: Record<string, string> = {};
  for (const s of store.all()) {
    const id = s.source_id;
    if (!readableIds.has(id)) terminalLossStage[id] = "acquisition";
    else if (!store.servedQuotes(id).length) terminalLossStage[id] = "no_quote";
    else if (!memoSourceIds.has(id)) terminalLossStage[id] = "memo_selection";
    else if (!packSourceIds.has(id)) terminalLossStage[id] = "verification";
    else if (!citedSet.has(id)) terminalLossStage[id] = "drafting";
  }
  const draftWordCount = draft.blocks
    .map((b) => b.text ?? "")
    .join(" ")
    .split(/\s+/)
    .filter(Boolean).length;
  const targetMin = draftingBrief?.target_words?.min ?? null;
  const targetMax = draftingBrief?.target_words?.max ?? null;
  const targetRangeMet = targetMin === null && targetMax === null
    ? null
    : (targetMin === null || draftWordCount >= targetMin) &&
      (targetMax === null || draftWordCount <= targetMax);
  const targetShortfallReason = targetRangeMet === false && targetMin !== null &&
      draftWordCount < targetMin
    ? (pack.claims.length < 6 ? "thin_verified_pack" : "drafter_stopped_short")
    : null;




  // Academic evidence yield + bibliographic identity (diagnostic only).
  const academicYield = buildAcademicYield({
    sources: store.all(),
    quotes: store.servedQuotes(),
    memo: agent.memo,
    verification,
    pack,
    cited_source_ids: rendered.cited_source_ids,
  });

  const telemetry: V2Telemetry & Record<string, unknown> = {
    ...(intake.research_variant ? { research_experiment: {
      variant: intake.research_variant,
      autonomous_at_delivery: autonomousResearch(intake),
      pins_retained: store.pinnedQuoteIds().length,
      pin_updates: agent.stats.pin_updates ?? 0,
    } } : {}),
    research_profile: intake.research_profile ?? "standard",
    agent_step_ceiling: intake.budgets.max_agent_steps,
    run_id: intake.run_id,
    agent_steps: agent.policy.steps,
    search_calls: agent.policy.search_calls,
    fetch_calls: agent.policy.fetch_calls,
    fetch_retry_calls: agent.policy.fetch_retry_calls,
    lookup_calls: agent.policy.lookup_calls,
    documents_fetched: store.all().length,
    successful_body_reads: store.readable().length,
    verified_document_applications: applications.length,
    judgment_review: judgmentReview(store, agent.memo, pack, citedEvidencePack).counts,
    research_claim_count: agent.memo?.claims.length ?? 0,
    verified_claim_count: pack.claims.length,
    unsupported_claim_count: pack.unsupported_claims.length,
    total_evidence_pairs: verification?.counters.total_evidence_pairs ?? 0,
    identity_verified_pairs: verification?.counters.identity_verified_pairs ?? 0,
    span_verified_pairs: verification?.counters.span_verified_pairs ?? 0,
    support_verdicts: verification?.counters.support_verdicts ??
      { supports: 0, supports_partially: 0, does_not_support: 0 },
    cited_source_count: rendered.cited_source_ids.length,
    footnote_count: rendered.footnotes.length,
    repair_cycles,
    latency_ms: Date.now() - started,
    model_calls: usage.model_calls,
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    estimated_cost_usd: null,
    prompt_tokens_per_call: usage.prompt_tokens_per_call,
    max_prompt_tokens_single_call: usage.max_prompt_tokens_single_call,
    largest_tool_response_chars: agent.stats.largest_tool_response_chars,
    evidence_context_chars_last_turn: agent.stats.evidence_context_chars_last_turn,
    repeated_tool_calls_prevented: agent.stats.repeated_tool_calls_prevented,
    commit_directives: agent.stats.commit_directives,
    chunks_executed: chunk_index,
    pipeline: "legal-research-v2",
    attachment_count: attachments.attachment_count,
    attachment_documents_loaded: attachments.attachment_documents_loaded,
    attachment_chars_loaded: attachments.attachment_chars_loaded,
    attachment_extract_errors: attachments.attachment_extract_errors,
    attachment_sources_preloaded: attachments.attachment_sources_preloaded,
    attachment_sources_cited: rendered.cited_source_ids.filter((id) =>
      store.get(id)?.origin === "user_document"
    ),
    attachment_authority_rejections: (verification?.rejected ?? []).filter((r) =>
      r.reason === "user_document_not_legal_authority"
    ).length,
    /** body_only_identity_v1 — why an uploaded document was / was not authority. */
    authority_promotions: verification?.authority_promotions ?? [],
    /** Latency efficiency (legal_research_v2_latency_efficiency_v1). */
    phase_ms: timer.totalsMs(),
    agent_turns: timer.toJSON().turns,
    already_read_actions: agent.stats.already_read_actions,
    noop_already_read_suppressed: agent.stats.noop_already_read_suppressed,
    targeted_rereads: agent.stats.targeted_rereads,
    targeted_rereads_new_quote: agent.stats.targeted_rereads_new_quote,
    targeted_rereads_no_new_quote: agent.stats.targeted_rereads_no_new_quote,
    span_hunting_exhaustions: agent.stats.span_hunting_exhaustions,
    span_hunting_reads_suppressed: agent.stats.span_hunting_reads_suppressed,
    new_quotes_served: agent.stats.new_quotes_served,
    duplicate_quotes_resurfaced: agent.stats.duplicate_quotes_resurfaced,
    authority_reacquisitions_prevented: agent.stats.authority_reacquisitions_prevented,
    authority_bindings_created: agent.stats.authority_bindings_created,
    authority_bindings_withheld: agent.stats.authority_bindings_withheld,
    context_compactions: agent.stats.context_compactions,
    context_chars_saved: agent.stats.context_chars_saved,
    efficiency_revision: "batched-evidence-v1",
    overlapping_search_pairs: agent.stats.overlapping_search_pairs ?? 0,
    merged_search_pairs: agent.stats.merged_search_pairs ?? 0,
    interrupted_search_pairs: agent.stats.interrupted_search_pairs ?? 0,
    productive_read_turns: agent.stats.productive_read_turns ?? 0,
    duplicate_context_chars_saved: agent.stats.duplicate_context_chars_saved ?? 0,
    section_reads_yielded: agent.ledger.allReads().reduce((n, r) => n + r.yielded, 0),
    section_reads_missing: agent.ledger.allReads().reduce((n, r) => n + r.missing_locators.length, 0),
    sources_marked_exhausted: agent.ledger.allReads().filter((r) => r.exhausted).length,
    unresolved_authorities: unresolvedAuthorities,
    repair_skip_reason,
    repair_acceptance_reason,
    sufficiency_assessed: !!finalCoverage?.assessed,
    surviving_core_claims: finalCoverage?.surviving_core_claim_ids ?? [],
    unsupported_core_claims: finalCoverage?.unsupported_core_claim_ids ?? [],
    // An answer-mode run that ends with zero verified claims has covered
    // nothing, whether or not a coverage assessment object exists.
    central_issue_covered: completeness.central_issue_covered,
    research_complete: completeness.research_complete,
    completeness_status: completeness.completeness_status,
    central_coverage_ratio: pack.claims.length === 0 ? 0 : finalCoverage?.coverage_ratio,
    central_coverage_gap_terms: finalCoverage?.lost_central_terms ?? [],
    repair_due_to_central_insufficiency,
    /** Evaluation-only forensic verification chain (never user-facing). */
    verification_forensics: forensics_pre_repair,
    correction_forensics: correctionForensics,
    final_answer_review: {
      status: before?.status ?? "not_applicable", attempted, outcome,
      issues: before?.items.length ?? 0, blocks_before: beforeBlockChanges,
      blocks_after: delivered.affectedBlocks.map(({ index, status }) => ({ index, status })),
      missing_before: before?.status === "ok" ? before.missing.length : null,
      missing_after: delivered.audit?.status === "ok" ? delivered.audit.missing.length : null,
      word_count_before: beforeWordCount, word_count_after: draftWordCount,
      steps: agent.policy.steps - stepsBeforeReview,
      research_calls: toolCount() - toolsBeforeReview,
      // Baseline audit plus all correction work, even when the candidate lost.
      model_calls: usage.model_calls - reviewStart.calls,
      prompt_tokens: usage.prompt_tokens - reviewStart.input,
      completion_tokens: usage.completion_tokens - reviewStart.output,
      final_cited_claim_ids: citedEvidencePack.claims.map(c => c.claim_id),
    },
    joint_groups_checked: verification?.counters.joint_groups_checked ?? 0,
    joint_groups_accepted: verification?.counters.joint_groups_accepted ?? 0,
    joint_batch_failed: verification?.counters.joint_batch_failed ?? 0,
    verification_forensics_repaired: forensics_repaired,
    /** Research → drafter synthesis handoff (evaluation only, never a quota). */
    memo_synthesis_sections: agent.memo?.research_synthesis?.sections.length ?? 0,
    memo_synthesis_relationships: agent.memo?.research_synthesis?.relationships.length ?? 0,
    memo_synthesis_source_roles: agent.memo?.research_synthesis?.source_roles.length ?? 0,
    verified_synthesis_sections: synthesisProjection.synthesis?.sections.length ?? 0,
    verified_synthesis_relationships: synthesisProjection.synthesis?.relationships.length ?? 0,
    synthesis_claim_refs_dropped: synthesisProjection.claim_refs_dropped,
    synthesis_source_refs_dropped: synthesisProjection.source_refs_dropped,
    verified_sources_available_to_drafter: new Set(
      pack.claims.flatMap((c) => c.sources.map((s) => s.source_id)),
    ).size,
    verified_sources_cited: rendered.cited_source_ids.length,
    ...temporalCounters,
    primary_authority_obligations: gapReport.obligations,
    primary_unreadable: gapReport.unreadable,
    derivative_fallback_attempted,
    derivative_supported_authorities: gapReport.derivative,
    derivative_disclosure_shown,
    acquisition_ledger: agent.ledger.all(),
    source_funnel,
    ...academicYield.counters,
    academic_yield_ratios: academicYield.ratios,
    academic_source_yield: academicYield.rows,
    bibliographic_sources_with_authors: store.all().filter((s) =>
      (s.bibliographic?.authors?.length ?? 0) > 0
    ).length,
    bibliographic_citations_rendered: rendered.footnotes.filter((f) =>
      (f.sources ?? []).some((x) =>
        academicYield.rows.some((r) => r.source_id === x.source_id && r.has_bibliographic)
      )
    ).length,
    /** Acquisition transport (v2_local_corpus_body_acquisition_v1). */
    discovery_revision: "direct-local-v3",
    direct_search_cache_hits: agent.stats.direct_search_cache_hits,
    alternate_read_attempts: agent.stats.alternate_read_attempts,
    alternate_read_successes: agent.stats.alternate_read_successes,
    local_corpus_acquisitions: agent.stats.local_corpus_acquisitions,
    local_corpus_bindings: agent.stats.local_corpus_bindings,
    /** Broad web search (v2_raw_web_search_v1). */
    raw_web_search_calls: agent.stats.raw_web_search_calls,
    raw_web_search_results: agent.stats.raw_web_search_results,
    raw_web_search_unique_domains: agent.stats.raw_web_search_domains.length,
    raw_web_search_deduped_queries: agent.stats.raw_web_search_deduped_queries,
    raw_web_results_fetched: agent.stats.raw_web_results_fetched,
    raw_web_identity_rejects: agent.stats.raw_web_identity_rejects,
    authority_targets_opened: agent.stats.authority_targets_opened,
    authority_candidates_attached: agent.stats.authority_candidates_attached,
    authority_concrete_attempts: agent.stats.authority_concrete_attempts,
    authority_discovery_refreshes: agent.stats.authority_discovery_refreshes,
    authority_targets_acquired: agent.stats.authority_targets_acquired,
    authority_targets_exhausted: agent.stats.authority_targets_exhausted,
    authority_candidates_skipped_attempted: agent.stats.authority_candidates_skipped_attempted,
    authority_candidates_skipped_discovery_entry: agent.stats.authority_candidates_skipped_discovery_entry,
    authority_parent_statute_reuse: agent.stats.authority_parent_statute_reuse,
    authority_section_from_parent: agent.stats.authority_section_from_parent,
    authority_identity_conflicts: agent.stats.authority_identity_conflicts,
    authority_memo_gate_used: agent.stats.authority_memo_gate_used,
    /** Exact-authority recovery (v2_exact_authority_recovery_v1). */
    authority_recovery_triggered: agent.stats.authority_recovery_triggered,
    /** Same-work live recovery (same_work_live_recovery_v1). Diagnostic only. */
    same_work_recovery_triggered: agent.stats.same_work_recovery_triggered,
    same_work_recovery_query_count: agent.stats.same_work_recovery_query_count,
    same_work_candidates_seen: agent.stats.same_work_candidates_seen,
    same_work_candidates_rejected_identity: agent.stats.same_work_candidates_rejected_identity,
    same_work_candidates_rejected_host: agent.stats.same_work_candidates_rejected_host,
    same_work_recovery_success: agent.stats.same_work_recovery_success,
    same_work_recovery_failed: agent.stats.same_work_recovery_failed,
    same_work_recovery_failed_reasons: agent.stats.same_work_recovery_failed_reasons,
    same_work_recovery_skipped_no_identity: agent.stats.same_work_recovery_skipped_no_identity,
    same_work_recovery_basis: agent.stats.same_work_recovery_basis,
    same_work_recovered_host: agent.stats.same_work_recovered_host,
    /** Same-work identity enrichment (same_work_identity_enrichment_v1). */
    same_work_enrichment_triggered: agent.stats.same_work_enrichment_triggered,
    same_work_enrichment_landing_meta: agent.stats.same_work_enrichment_landing_meta,
    same_work_enrichment_doi_lookup: agent.stats.same_work_enrichment_doi_lookup,
    same_work_enrichment_crossref: agent.stats.same_work_enrichment_crossref,
    same_work_enrichment_openalex: agent.stats.same_work_enrichment_openalex,
    same_work_enrichment_search_metadata: agent.stats.same_work_enrichment_search_metadata,
    same_work_enrichment_success: agent.stats.same_work_enrichment_success,
    same_work_enrichment_still_insufficient: agent.stats.same_work_enrichment_still_insufficient,
    same_work_enrichment_conflict: agent.stats.same_work_enrichment_conflict,
    same_work_recovered_after_enrichment: agent.stats.same_work_recovered_after_enrichment,
    same_work_equivalence_basis: agent.stats.same_work_equivalence_basis,
    same_work_enrichment_basis: agent.stats.same_work_enrichment_basis,
    /** Same-work trust boundary (same_work_trust_boundary_v1). */
    same_work_original_identity_trusted_fields:
      agent.stats.same_work_original_identity_trusted_fields,
    same_work_search_hint_fields: agent.stats.same_work_search_hint_fields,
    same_work_agent_hint_used_for_query: agent.stats.same_work_agent_hint_used_for_query,
    same_work_agent_hint_used_for_equivalence:
      agent.stats.same_work_agent_hint_used_for_equivalence,
    authority_recovery_candidates_attached: agent.stats.authority_recovery_candidates_attached,
    authority_recovery_success: agent.stats.authority_recovery_success,
    authority_recovery: agent.stats.authority_recovery_records as unknown as Array<Record<string, unknown>>,
    unsafe_urls_blocked: agent.stats.unsafe_urls_blocked,
    /** Pre-memo coverage reflection (agent_owned_coverage_check_v1). Diagnostic only. */
    memo_coverage_check_triggered: agent.stats.memo_coverage_check_triggered,
    memo_coverage_unused_read_sources: agent.stats.memo_coverage_unused_read_sources,
    memo_coverage_used_existing_read_source: agent.stats.memo_coverage_used_existing_read_source,
    memo_coverage_continued_research: agent.stats.memo_coverage_continued_research,
    memo_coverage_claims_added: agent.stats.memo_coverage_claims_added,
    memo_coverage_gap_left_explicit: agent.stats.memo_coverage_gap_left_explicit,
    memo_coverage_reverted_to_pre_check: agent.stats.memo_coverage_reverted_to_pre_check,
    /** Durable quote references (durable_quote_references_v1). Diagnostic only. */
    quotes_available_at_memo: agent.stats.quotes_available_at_memo,
    quote_ids_referenced_in_memo: agent.stats.quote_ids_referenced_in_memo,
    memo_evidence_resolved_from_quote_id: agent.stats.memo_evidence_resolved_from_quote_id,
    invalid_quote_id: agent.stats.invalid_quote_id,
    quote_source_mismatch: agent.stats.quote_source_mismatch,
    memo_evidence_dropped_unresolvable: agent.stats.memo_evidence_dropped_unresolvable,
    sources_with_quotes_not_memoed: agent.stats.sources_with_quotes_not_memoed,
    /** Source utilization funnel (read → memo → pack). Diagnostic only. */
    readable_unique_sources: readableIds.size,
    memo_unique_sources: memoSourceIds.size,
    verified_pack_unique_sources: packSourceIds.size,
    readable_to_memo_ratio: readableIds.size ? memoSourceIds.size / readableIds.size : 0,
    memo_to_pack_ratio: memoSourceIds.size ? packSourceIds.size / memoSourceIds.size : 0,
    terminal_loss_stage: terminalLossStage,
    /** Agent-owned drafting brief (agent_owned_drafting_brief_v1). Diagnostic only. */
    drafting_brief_present: !!draftingBrief,
    drafting_brief_deliverable: draftingBrief?.deliverable ?? null,
    drafting_brief_depth: draftingBrief?.depth ?? null,
    drafting_brief_target_words_min: draftingBrief?.target_words?.min ?? null,
    drafting_brief_target_words_max: draftingBrief?.target_words?.max ?? null,
    drafting_brief_goals_count: draftingBrief?.goals?.length ?? 0,
    drafting_brief_structure_items: draftingBrief?.structure?.length ?? 0,
    /** Draft result. Diagnostic only — length is a soft target, never a gate. */
    draft_word_count: draftWordCount,
    /** Architecture + answer verification. */
    ...agentAnswerTelemetry,
    scope_limitations_count: delivery.limitations.length,
    agent_model: agentModel,
    ...(intake.agent_direct_provider ? { agent_provider: intake.agent_direct_provider.provider, direct_provider_attempts: usage.direct_provider_attempts ?? [] } : {}),
    router_action: intake.model_route?.action ?? null,
    router_model_choice: intake.model_route?.model ?? null,
    router_reason: intake.model_route?.reason ?? null,
    research_started: true,
    model_selected: intake.model_route?.model ?? null,
    model_route_reason: intake.model_route?.reason ?? null,
    model_route_source: intake.model_route?.source ?? null,
    model_router_model: intake.model_route?.router_model ?? null,
    model_router_ms: intake.model_route?.router_ms ?? 0,
    model_router_prompt_tokens: intake.model_route?.router_prompt_tokens ?? 0,
    model_router_completion_tokens: intake.model_route?.router_completion_tokens ?? 0,
    model_router_error: intake.model_route?.router_error ?? null,
    agent_authored_answer: !!intake.agent_authored_answer,
    reasoning_effort: intake.agent_reasoning_effort ?? "medium",
    reasoning_max_requested_calls: usage.reasoning_max_requested_calls ?? 0,
    reasoning_max_confirmed_calls: usage.reasoning_max_confirmed_calls ?? 0,
    reasoning_max_unreported_calls: usage.reasoning_max_unreported_calls ?? 0,
    reasoning_max_mismatch_calls: usage.reasoning_max_mismatch_calls ?? 0,
    ask_user_enabled: !!intake.ask_user_enabled,
    ask_user_calls: agent.stats.ask_user_calls ?? 0,
    awaiting_user_entered: (agent.stats.ask_user_calls ?? 0) > 0,
    awaiting_user_duration_ms: agent.stats.awaiting_user_duration_ms ?? 0,
    resumed_after_user: (agent.stats.user_clarification_turns ?? 0) > 0,
    user_clarification_turns: agent.stats.user_clarification_turns ?? 0,
    claims_verified: pack.claims.length,
    final_answer_words: draftWordCount,
    final_answer_blocks: draft.blocks.length,
    final_unique_sources: rendered.cited_source_ids.length,
    final_footnotes: rendered.footnotes.length,
    draft_blocks: draft.blocks.length,
    drafter_finish_reason: draft.finish_reason ?? null,
    target_range_met: targetRangeMet,
    target_range_shortfall_reason: targetShortfallReason,
    /** Per-run egress state (v2_per_run_egress_reset_v1). */
    egress: { ...egressTelemetry() },

  };

  if (intake.paper && intake.attachment_manifest?.length) {
    // Preserve document identity, page ranges and reading progress within this
    // operation. A chapter must earn its own quote handles and verified claims.
    const { seq, sources } = store.toJSON();
    intake.paper.documents = { seq, sources: sources.filter(s => s.origin === "user_document"), quotes: [] };
  }
  return {
    ok: true,
    run_id: intake.run_id,
    answer_markdown: completeness.completeness_status === "partial"
      ? `${PARTIAL_ANSWER_NOTICE}\n\n${rendered.answer_markdown}`
      : rendered.answer_markdown,
    ...completeness,
    task_kind: intake.task_plan?.kind,
    gaps, document_coverage,
    ...(intake.paper ? {
      paper_blocks: blocks, paper_outline: draftingBrief?.structure,
      paper_origins: Object.fromEntries(store.all().map(s => [s.source_id, s.sha256])),
    } : {}),
    footnotes: rendered.footnotes,
    invariant_errors: rendered.invariant_errors,
    unresolved_questions: agent.memo?.unresolved_questions ?? [],
    issue_summary: agent.memo?.issue_summary ?? "",
    verified_evidence: intake.paper ? citedEvidencePack : pack,
    rejected_evidence: verification?.rejected ?? [],
    agent_error: agent.error ?? null,
    drafter_error: draft.error ?? null,
    agent_trace: agent.trace,
    telemetry,
    ...(intake.academic_context
      ? {
        academic: {
          guide_version: ACADEMIC_BODY_GUIDE_VERSION,
          chapter_index: intake.academic_context.chapter.index,
          chapter_title: intake.academic_context.chapter.title,
          footnote_offset: intake.footnote_offset ?? 0,
          chapter_memory: buildChapterMemory({
            chapterTitle: intake.academic_context.chapter.title,
            pack,
            footnotes: rendered.footnotes,
            citedSourceIds: rendered.cited_source_ids,
          }),
        },
      }
      : {}),
  };
}

/**
 * Run-row liveness. The watchdog only touches a run that has stopped beating,
 * so an actively working worker can never be resumed underneath itself.
 * Throttled, best-effort, and never allowed to fail a run.
 */
function createRunBeat(admin: SupabaseClient, run_id: string, directPilot = false) {
  let last = 0;
  return async (force = false) => {
    if (!force && Date.now() - last < RESUME_WATCHDOG.BEAT_MIN_INTERVAL_MS) return;
    last = Date.now();
    try {
      await admin.from("v2_eval_runs")
        .update({ last_beat_at: new Date().toISOString() })
        .eq(directPilot ? "id" : "run_id", run_id);
    } catch {/* liveness is best-effort */}
  };
}

/**
 * Background run wrapper: one isolated cost-telemetry context per run chunk
 * (request id = run UUID, batch id = fresh invocation UUID). Events are
 * flushed via waitUntil AFTER the chunk's work, never on handler return.
 */
function driveRun(...args: Parameters<typeof driveRunInner>): Promise<void> {
  const intake = args[1], direct = intake.agent_direct_provider;
  // Mirror existing authorization gates; no public request toggle or new environment setting.
  const diagnostics = !!direct &&
    !directProviderConfigError(direct, intake.agent_model ?? "", intake.agent_reasoning_effort) &&
    !directPilotRunError(intake.run_id, Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID")) &&
    Deno.env.get("V2_DIRECT_PROVIDER_PILOT") === direct.provider;
  return withCostTelemetry("legal-research-v2", () => withRuntimeDiagnostics(
    diagnostics, (args[2]?.chunk_index ?? 0) + 1, () => driveRunInner(...args),
  ), {
    init: { feature: "legal_research", requestId: args[1]?.run_id, batchId: crypto.randomUUID() },
  });
}

async function driveRunInner(
  admin: SupabaseClient,
  intake: Intake,
  resume: ResumeState | null,
  supabaseUrl: string,
  serviceKey: string,
  job: BetaJob | null = null,
  initialStage: ProgressStage | null = null,
): Promise<void> {
  const outputMode = intake.output_mode === "sources" ? "sources" : "answer";
  // Progress is persisted on the beta job row; internal runs get a no-op sink.
  const progress = createProgressSink(
    job ? (admin as unknown as Parameters<typeof createProgressSink>[0]) : null,
    job?.id ?? null,
    intake.paper && !resume ? null : initialStage,
    outputMode,
    job?.operation_id
      ? {
        userId: job.user_id,
        operationId: job.operation_id,
        beat: () => heartbeatOperationLock(admin, job.user_id, job.operation_id!),
      }
      : null,
    intake.paper ? paperProgress(intake.paper) : undefined,
  );
  // Every progress beat also proves to the watchdog that this worker is alive.
  const beat = createRunBeat(admin, intake.run_id, !!intake.agent_direct_provider);
  const liveProgress: ProgressSink = {
    current: () => progress.current(),
    advance: async (s) => {
      await progress.advance(s);
      await beat();
    },
    heartbeat: async () => {
      await progress.heartbeat();
      await beat();
    },
    finish: () => progress.finish(),
  };
  await beat(true);
  let directPausePublicationStarted = false;
  const liveUsage: { current?: UsageLedger } = {};
  try {
    if (intake.paper && !resume) await liveProgress.advance(intake.paper.phase === "outline" ? "searching" : "writing");
    const out = await withProviderLiveness(() => liveProgress.heartbeat(), () => runPipeline(admin, intake, {
      resume,
      chunked: true,
      progress: liveProgress,
      job,
      liveUsage,
    }));
    if ("paused" in out && out.paused && out.awaiting_user) {
      const clarificationId = crypto.randomUUID();
      // Parked for the user: full checkpoint kept, no self-invoke, no charge.
      // The watchdog and the stale-job reaper only look at running/paused/
      // queued rows, so this state is never resumed or timed out on its own.
      directPausePublicationStarted = !!intake.agent_direct_provider;
      await admin.from("v2_eval_runs").update({
        status: AWAITING_USER_STATUS,
        agent_state: {
          resume: out.resume,
          intake,
          job,
          stage: progress.current(),
          awaiting_user: out.awaiting_user,
          clarification_id: clarificationId,
          ...(intake.agent_direct_provider ? { direct_pause_id: crypto.randomUUID() } : {}),
        },
        last_beat_at: new Date().toISOString(),
      }).eq(intake.agent_direct_provider ? "id" : "run_id", intake.run_id);
      if (job) {
        await admin.from("legal_research_jobs").update({
          status: AWAITING_USER_STATUS,
          progress_label_he: "ממתין לתשובתך",
          last_progress_at: new Date().toISOString(),
          result: {
            run_id: intake.run_id,
            output_mode: "answer",
            clarification: out.awaiting_user,
            ...(intake.d4_chat ? { text_only_research: true } : {}),
            clarification_id: clarificationId,
          },
        }).eq("id", job.id).in("status", ["running", "queued"]);
        await postAssistantMessage(admin, job.id, {
          kind: "clarification",
          content: clarificationMessageText(out.awaiting_user),
          metadata: { run_id: intake.run_id, clarification_id: clarificationId, options: out.awaiting_user.options ?? [], ask_user: true,
            ...(intake.d4_chat ? { text_only_research: true } : {}) },
        });
      }
      return;
    }
    // A chapter transition is a durable pause on the SAME job and lock. No
    // nested requests, new credit consumption or intermediate chat messages.
    if (intake.paper && job && (out.paused || !gatewayFailure(out))) {
      const step = out.paused
        ? { next: intake, result: undefined }
        : intake.paper.phase === "assemble" ? null : advancePaper(intake, out);
      if (step?.next) {
        const next = step.next;
        if (!out.paused) next.paper!.usage = liveUsage.current;
        const paper_handoff = crypto.randomUUID();
        const checkpoint = {
          resume: out.paused ? out.resume : null, intake: next, job,
          stage: out.paused ? progress.current() : null, paper_handoff,
        };
        // A lost response may already have started a successor. In that case
        // recovery belongs to the bounded watchdog, never to this worker.
        try {
          const { data, error } = await admin.from("v2_eval_runs").update({
            status: "paused", agent_state: checkpoint, last_beat_at: new Date().toISOString(),
          }).eq("run_id", intake.run_id).eq("status", "running").select("run_id").maybeSingle();
          if (error || !data) {
            console.warn(JSON.stringify({ event: "paper_checkpoint_not_saved", run_id: intake.run_id }));
            return;
          }
          await selfInvokeResume(intake.run_id, supabaseUrl, serviceKey);
        } catch {
          console.warn(JSON.stringify({ event: "paper_handoff_unconfirmed", run_id: intake.run_id }));
        }
        return;
      }
      if (step?.result) Object.assign(out, step.result);
    }
    if ("paused" in out && out.paused) {
      directPausePublicationStarted = !!intake.agent_direct_provider;
      const { error: pauseSaveError } = await admin.from("v2_eval_runs").update({
        status: "paused",
        agent_state: { resume: out.resume, intake, job, stage: progress.current(),
          ...(intake.agent_direct_provider ? { direct_pause_id: crypto.randomUUID() } : {}) },
        last_beat_at: new Date().toISOString(),
      }).eq(intake.agent_direct_provider ? "id" : "run_id", intake.run_id);
      // Never hand off a turn that was not durably saved. Existing watchdog
      // recovery remains bounded by its normal retry policy.
      if (pauseSaveError) {
        console.warn(JSON.stringify({ event: "v2_pause_checkpoint_save_failed", run_id: intake.run_id }));
        return;
      }
      if (intake.agent_direct_provider) {
        // An ambiguous handoff may already have started the successor. Never
        // let this old invocation mark its row failed, or send a second handoff.
        try { await selfInvokeResume(intake.run_id, supabaseUrl, serviceKey); }
        catch { console.warn(JSON.stringify({ event: "direct_handoff_requires_review", run_id: intake.run_id })); }
        return;
      }
      const ack = await selfInvokeResume(intake.run_id, supabaseUrl, serviceKey);
      // Failures are logged inside selfInvokeResume; run state is never
      // rewritten here (no fencing) — the watchdog owns recovery.
      void ack;
      return;
    }
    if (intake.paper && !gatewayFailure(out)) {
      out.task_kind = "paper";
      delete out.paper_blocks;
      delete out.paper_outline;
      delete out.paper_origins;
      if (out.paper_snapshot && out.academic) {
        const missing = await withProviderLiveness(() => liveProgress.heartbeat(), () => unmetRequirements(
          intake.paper!.plan, intake.question,
          String(out.answer_markdown ?? "") + "\n" + JSON.stringify({ measured: out.academic,
            notes: Array.isArray(out.footnotes) ? out.footnotes.map(f => f.citation) : [] }),
          modelConfig().verifier, liveUsage.current ?? newUsageLedger(),
        ));
        const coverage = assessDocumentCoverage(intake, intake.paper.plan.document_scope === "full");
        out.document_coverage = coverage;
        const gaps = [...new Set([...(Array.isArray(out.gaps) ? out.gaps : []), ...missing,
          ...(coverage.notice ? [coverage.notice] : [])])];
        out.unresolved_questions = out.gaps = gaps;
        if (gaps.length) {
          if (out.completeness_status !== "partial") {
            out.answer_markdown = "**טיוטה חלקית**\n\n" + String(out.answer_markdown ?? "");
          }
          out.completeness_status = "partial";
          out.research_complete = false;
        }
        const summary = out.academic as { words: number; sections: unknown[] };
        out.telemetry = {
          ...(out.telemetry ? { last_chapter: out.telemetry } : {}),
          paper_chapters: summary.sections.length, final_answer_words: summary.words,
          final_footnotes: Array.isArray(out.footnotes) ? out.footnotes.length : 0,
          final_unique_sources: Array.isArray(out.cited_source_ids) ? out.cited_source_ids.length : 0,
        };
        // An unsuccessful revision must never silently replace a trusted draft.
        if (intake.paper.document.parent_run_id && (missing.length || !coverage.complete)) {
          Object.assign(out, failedPaper("לא ניתן היה לאמת את כל התיקונים. הגרסה הקודמת נשמרה."));
          out.gaps = out.unresolved_questions = gaps;
        }
      }
    }
    // The user-facing job row is finalized FIRST: an edge worker can be shut
    // down at any moment, and the answer must never be the thing that is lost.
    if (job) {
      const blocked = gatewayFailure(out as Record<string, unknown>);
      if (blocked) {
        const terminal = await finishJobError(admin, job, blocked, definitiveGatewayFailure(out as Record<string, unknown>));
        if (!terminal.skipped) {
          await postAssistantMessage(admin, job.id, { kind: "text", content: researchFailureMessage(blocked), metadata: { run_id: intake.run_id, failed: true, credits_refunded: terminal.refunded } });
          await progress.finish();
        }
      } else {
        const br = toBetaResult(out as Record<string, unknown>) as unknown as Record<string, unknown>;
        const terminal = await finishJobSuccess(admin, job, br as unknown as Parameters<typeof finishJobSuccess>[2]);
        if (!terminal.skipped) {
          await postAssistantMessage(admin, job.id, {
            kind: "research_answer",
            content: String(br.answer ?? "").trim() || (br.source_pack ? "מקורות למחקר" : CHAT_FAILURE_HE),
            footnotes: br.footnotes ?? null,
            used_sources: br.used_sources ?? null,
            metadata: {
              run_id: intake.run_id, output_mode: br.output_mode ?? "answer", credits_refunded: terminal.refunded,
              task_kind: br.task_kind, source_pack: br.source_pack, academic: br.academic,
              gaps: br.gaps, document_coverage: br.document_coverage, completeness_status: br.completeness_status,
            },
          });
          await progress.finish();
        }
      }
    }
    // One atomic write: receipts land together with clearing agent_state; on
    // failure the checkpoint (with its attempt ledger) stays as recovery evidence.
    const doneWrite = await admin.from("v2_eval_runs").update({
      status: "done",
      result: withOrdinaryReceipts(out as Record<string, unknown>, liveUsage.current?.ordinary_direct_attempts),
      agent_state: null,
      finished_at: new Date().toISOString(),
    }).eq(intake.agent_direct_provider ? "id" : "run_id", intake.run_id);
    if (doneWrite?.error) console.warn(JSON.stringify({ event: "v2_terminal_write_failed", run_id: intake.run_id, status: "done" }));
  } catch (e) {
    if (directPausePublicationStarted) {
      // Even the pause-save response can be lost after another worker claimed
      // it. This old invocation must not overwrite its successor's status.
      console.warn(JSON.stringify({ event: "direct_pause_requires_review", run_id: intake.run_id }));
      return;
    }
    const message = e instanceof Error ? e.message : String(e);
    if (job) {
      // Ordinary direct: refund only a failure proven not sent with no uncertain history.
      const terminal = await finishJobError(admin, job, message, message.startsWith("ordinary_direct_failed:definitive:"));
      if (!terminal.skipped) {
        await postAssistantMessage(admin, job.id, { kind: "text", content: researchFailureMessage(message), metadata: { run_id: intake.run_id, failed: true, credits_refunded: terminal.refunded } });
      }
    }
    // agent_state is never cleared here, so a failed write keeps the checkpoint.
    const errorWrite = await admin.from("v2_eval_runs").update({
      status: "error",
      error: message,
      ...(liveUsage.current?.ordinary_direct_attempts?.length ? { result: withOrdinaryReceipts({}, liveUsage.current.ordinary_direct_attempts) } : {}),
      finished_at: new Date().toISOString(),
    }).eq(intake.agent_direct_provider ? "id" : "run_id", intake.run_id);
    if (errorWrite?.error) console.warn(JSON.stringify({ event: "v2_terminal_write_failed", run_id: intake.run_id, status: "error" }));
  }
}

/**
 * One watchdog sweep: find abandoned checkpoints and hand each to exactly one
 * fresh worker. Bounded by RESUME_WATCHDOG; every decision is reported.
 *
 * The claim is optimistic and atomic — `auto_resume_count` is advanced with the
 * previously observed value in the WHERE clause, so two concurrent sweepers can
 * never both own the same run.
 */
async function sweepStalledRuns(
  admin: SupabaseClient,
  supabaseUrl: string,
  serviceKey: string,
): Promise<{ examined: number; decisions: ResumeDecision[] }> {
  const now = Date.now();
  const staleBefore = new Date(now - RESUME_WATCHDOG.STALE_MS).toISOString();
  const { data } = await admin
    .from("v2_eval_runs")
    .select("run_id, status, agent_state, last_beat_at, created_at, auto_resume_count, watchdog_claimed_at")
    .in("status", ["running", "paused"])
    .or(`last_beat_at.is.null,last_beat_at.lt.${staleBefore}`)
    // Long-abandoned historical rows must never crowd the batch: they are not
    // revivable, and a live run waiting for recovery always comes first.
    .gt("created_at", new Date(now - RESUME_WATCHDOG.MAX_RUN_AGE_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(RESUME_WATCHDOG.BATCH);

  const rows = (data ?? []) as WatchdogRow[];
  // The approved pilot stays pinned even beyond the ordinary recovery age
  // window. Inspect that ONE row separately, read-only, so an older uncertain
  // paid run remains visible without reviving historical rows or consuming
  // the public recovery batch. Invalid/unconfigured pins trigger no query.
  const pinnedRunId = Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID");
  if (!directPilotRunError(pinnedRunId, pinnedRunId) && !rows.some((r) => r.run_id === pinnedRunId)) {
    const { data: pinned } = await admin.from("v2_eval_runs")
      .select("run_id, status, agent_state, last_beat_at, created_at, auto_resume_count, watchdog_claimed_at")
      .eq("id", pinnedRunId).in("status", ["running", "paused"]).maybeSingle();
    if (pinned && isDirectPilotState(pinned.agent_state)) rows.push(pinned as WatchdogRow);
  }
  const decisions: ResumeDecision[] = [];

  for (const row of rows) {
    // Direct pilots never take over a crashed or uncertain worker. Normal
    // acknowledged chunk handoffs use the separate paused-state CAS below.
    const decision = decideAutoResume(row, now);
    if (decision.automatic_resume_reason === "direct_pilot_requires_review") {
      // Report the interruption without rewriting state, replaying paid work,
      // releasing the approved-run pin or claiming that stale means finished.
      console.warn(JSON.stringify({ event: "direct_pilot_requires_review", ...decision }));
    }
    if (!decision.automatic_resume_triggered) {
      decisions.push(decision);
      continue;
    }
    const prior = row.auto_resume_count ?? 0;
    const { data: claimed } = await admin
      .from("v2_eval_runs")
      .update({
        auto_resume_count: prior + 1,
        watchdog_claimed_at: new Date().toISOString(),
        auto_resume_reason: decision.automatic_resume_reason,
      })
      .eq("run_id", row.run_id)
      .eq("auto_resume_count", prior)
      .in("status", ["running", "paused"])
      .select("run_id");
    if (!claimed?.length) {
      decisions.push({
        ...decision,
        automatic_resume_triggered: false,
        automatic_resume_reason: "claimed_by_other",
        duplicate_resume_prevented: true,
      });
      continue;
    }
    // Same entry point a manual resume uses: the persisted checkpoint is
    // replayed as-is, so usage, evidence and idempotency are untouched.
    let ok = false;
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/legal-research-v2`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          "x-smoke-mode": "1",
        },
        body: JSON.stringify({ resume_run_id: row.run_id }),
      });
      ok = res.ok;
    } catch {/* reported as a failed resume; the next sweep retries */}
    decisions.push({
      ...decision,
      automatic_resume_count: prior + 1,
      ...(ok ? {} : { automatic_resume_triggered: true }),
    });
    console.log(JSON.stringify({ watchdog: "auto_resume", run_id: row.run_id, ok, ...(decision as unknown as Record<string, unknown>) }));
  }
  return { examined: rows.length, decisions };
}

serve(async (req) =>
  withCostTelemetry("legal-research-v2", () => handleRequest(req), {
    init: { feature: "legal_research", batchId: crypto.randomUUID() },
  })
);

async function handleRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const resumeRunId = typeof body.resume_run_id === "string" ? body.resume_run_id : null;
  const watchdogTick = body.action === "resume_watchdog";
  const clarificationReply = body.action === "answer_clarification";
  const pdfBoundaryCheck = body.action === "pdf_boundary_check";
  const question = String(body.question ?? "").trim();
  if (!question && !resumeRunId && !watchdogTick && !clarificationReply && !pdfBoundaryCheck && body.action !== "restore_message") {
    return json({ error: "question_required" }, 400);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return json({ error: "backend_not_configured" }, 500);

  // Internal smoke options require a distinct authenticated request.
  const authHeader = req.headers.get("Authorization") ?? "";
  const smokeTokens = [
    Deno.env.get("V2_EVAL_TOKEN_E"),
    Deno.env.get("V2_EVAL_TOKEN_D"),
    Deno.env.get("V2_EVAL_TOKEN_C"),
    Deno.env.get("V2_EVAL_TOKEN"),
    Deno.env.get("V2_SMOKE_TOKEN_B"),
    Deno.env.get("V2_SMOKE_TOKEN"),
  ].filter((t): t is string => !!t);
  const presented = req.headers.get("x-smoke-token") ?? "";

  const isSmoke = req.headers.get("x-smoke-mode") === "1" &&
    (authHeader === `Bearer ${serviceKey}` ||
      (!!presented && smokeTokens.includes(presented)));

  // All comparison arms share a single fixed gateway configuration.
  // Reject overrides, attachments, public requests and attempts to switch a
  // saved run. Normal launches and all resumes omit research_variant.
  if (body.d4_chat !== undefined) return json({ error: "server_policy_only" }, 403);
  const variant = body.research_variant;
  if (variant !== undefined) {
    if (!isSmoke) return json({ error: "internal_evaluation_required" }, 403);
    if (!isResearchVariant(variant) || body.background !== true ||
      typeof body.question !== "string" || localCorpusOnly(question) || restrictsExternalSearch(question) ||
      Object.keys(body).some(k => !["question", "background", "research_variant", "label"].includes(k))) {
      return json({ error: "invalid_research_experiment" }, 400);
    }
  }

  // Fixed synthetic check for the existing internal launcher only. It cannot
  // accept URLs/PDFs/settings, read user data, create a run or reach a model.
  // Runtime-bound service credentials remain entirely within this project.
  if (pdfBoundaryCheck) {
    if (!isSmoke) return json({ error: "unauthorized" }, 401);
    if (Object.keys(body).some((key) => key !== "action")) {
      return json({ error: "pdf_boundary_check_fixed_fixture_only" }, 400);
    }
    const result = await runPdfBoundaryCheck();
    return json(result, result.ok ? 200 : 502);
  }

  const directProvider = parseDirectProvider({
    isSmoke, provider: body.agent_provider, model: body.agent_model,
    maxOutputTokens: body.agent_max_output_tokens,
  });
  if (!directProvider.ok) return json({ error: directProvider.error }, 400);
  if (isSmoke && !directProvider.config && !resumeRunId && !watchdogTick && !clarificationReply &&
    !directPilotRunError(body.run_id, Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID"))) {
    return json({ error: "direct_pilot_id_reserved" }, 403);
  }
  if (directProvider.config) {
    if (body.background !== true && !resumeRunId && !watchdogTick && !clarificationReply) {
      return json({ error: "direct_pilot_requires_background" }, 400);
    }
    const error = directProviderConfigError(directProvider.config, directProvider.model!, body.agent_reasoning_effort);
    if (error) return json({ error }, 400);
    if (Deno.env.get("V2_DIRECT_PROVIDER_PILOT") !== directProvider.config.provider) {
      return json({ error: "direct_provider_pilot_disabled" }, 403);
    }
    if (!resumeRunId && !watchdogTick && !clarificationReply) {
      const runError = directPilotRunError(body.run_id, Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID"));
      if (runError) return json({ error: runError }, 403);
    }
  }
  const evaluationReasoning = parseEvaluationReasoningEffort({
    isSmoke,
    model: directProvider.model ?? ((typeof body.agent_model === "string" ? body.agent_model.trim() : "") || modelConfig().agent),
    value: body.agent_reasoning_effort,
  });
  if (!evaluationReasoning.ok) return json({ error: evaluationReasoning.error }, 400);

  const admin = createClient(supabaseUrl, serviceKey) as unknown as SupabaseClient;

  // ── Unattended checkpoint recovery sweep (scheduler / service-role only) ─
  if (watchdogTick) {
    // The scheduler authenticates with a single-use, short-lived nonce that
    // only the database can mint; no credential travels with the request.
    let schedulerOk = false;
    const nonce = typeof body.watchdog_nonce === "string" ? body.watchdog_nonce : null;
    if (nonce) {
      const { data: claimedTick } = await admin
        .from("v2_watchdog_ticks")
        .update({ used_at: new Date().toISOString() })
        .eq("nonce", nonce)
        .is("used_at", null)
        .gt("created_at", new Date(Date.now() - 120_000).toISOString())
        .select("nonce");
      schedulerOk = !!claimedTick?.length;
    }
    if (!schedulerOk && !isSmoke) return json({ error: "unauthorized" }, 401);
    const swept = await sweepStalledRuns(admin, supabaseUrl, serviceKey);
    return json({ ok: true, watchdog: true, ...swept }, 200);
  }


  // ══ Clarification reply: resume the SAME parked run ═════════════════════
  // Ownership + awaiting_user status are checked; the reply is appended to the
  // same conversation; budgets, EvidenceStore, usage and the job carry over.
  // No credit is consumed here — the whole research is one charged operation.
  if (clarificationReply) {
    let userId: string | null = null;
    if (!isSmoke) {
      if (!authHeader.startsWith("Bearer ")) return json({ error: "unauthorized" }, 401);
      const userClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY") ?? "", {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: u } = await userClient.auth.getUser();
      if (!u?.user) return json({ error: "unauthorized" }, 401);
      userId = u.user.id;
      const access = await assistantAccess(admin, u.user.id);
      if (!access.allowed) return json({
        error: access.status === 403 ? "assistant_admin_required" : "role_check_unavailable",
      }, access.status);
    }
    let runId = typeof body.run_id === "string" ? body.run_id : null;
    if (!runId && typeof body.job_id === "string") {
      const { data: j } = await admin.from("legal_research_jobs")
        .select("user_id, result").eq("id", body.job_id).maybeSingle();
      const jr = j as { user_id?: string; result?: { run_id?: string } } | null;
      if (jr && (userId === null || jr.user_id === userId)) runId = jr.result?.run_id ?? null;
    }
    if (!runId) return json({ error: "run_not_found" }, 404);
    const { data: row } = await admin.from("v2_eval_runs")
      .select("id, run_id, status, agent_state").eq("run_id", runId).maybeSingle();
    if (row?.agent_state?.intake?.research_variant && (!isSmoke || body.attachments !== undefined)) {
      return json({ error: "internal_text_reply_required" }, 403);
    }
    const directReply = isDirectPilotState(row?.agent_state);
    const pauseId = directReply ? directPilotPauseId(row?.agent_state) : null;
    if (directReply && (!isSmoke || row?.id !== runId || !pauseId ||
      (row?.agent_state as { intake?: Intake } | null)?.intake?.run_id !== runId ||
      directPilotRunError(runId, Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID")))) {
      return json({ error: "direct_pilot_reply_requires_review" }, 409);
    }
    // If the client supplied a persisted reply, bind it to the paused conversation.
    if (userId && typeof body.trigger_message_id === "string") {
      const jobId = row?.agent_state?.job?.id;
      if (!jobId || (body.job_id && body.job_id !== jobId)) return json({ error: "run_not_found" }, 404);
      const { data: parent } = await admin.from("legal_research_jobs").select("conversation_id")
        .eq("id", jobId).eq("user_id", userId).maybeSingle();
      if (!parent?.conversation_id) return json({ error: "run_not_found" }, 404);
      const { data: reply } = await admin.from("research_messages").select("content, attachments, metadata")
        .eq("conversation_id", parent.conversation_id).eq("role", "user").eq("id", body.trigger_message_id).maybeSingle();
      const uploads = ownedAttachments(reply?.attachments, userId);
      const supplied = ownedAttachments(body.attachments, userId);
      if (!reply || !uploads || !supplied || uploads.length !== supplied.length ||
        uploads.some((a, i) => a.storage_path !== supplied[i].storage_path) ||
        normalizeReply(reply.content) !== normalizeReply(body.user_message) ||
        (reply.metadata?.job_id && reply.metadata.job_id !== jobId)) {
        return json({ error: "reply_mismatch" }, 409);
      }
      body.attachments = uploads;
    }
    const decision = applyUserReply({
      row: row as { status?: string; agent_state?: unknown } | null,
      reply: normalizeReply(body.user_message),
      attachments: body.attachments,
      clarificationId: body.clarification_message_id,
      userId,
      now: Date.now(),
    });
    if (!decision.ok) return json({ error: decision.error }, decision.status);
    if (decision.agent_state.intake?.d4_chat !== undefined) {
      // Check the normalized reply, including persisted uploads and narrowed search
      // permissions, BEFORE claiming a pause. Never resume privileged research on these.
      try {
        assertD4ChatScope(decision.agent_state.intake, true, decision.agent_state.job,
          !!decision.agent_state.resume?.pending_attachments?.length);
      } catch {
        return json({ error: "d4_chat_reply_outside_scope",
          message: "בפיילוט אפשר להשיב להבהרה בטקסט בלבד. לבדיקת קבצים או לשינוי הרשאות החיפוש יש לפתוח שיחה חדשה." }, 409);
      }
    }
    if (directReply && directProviderConfigError(decision.agent_state.intake.agent_direct_provider!,
      decision.agent_state.intake.agent_model ?? "", decision.agent_state.intake.agent_reasoning_effort)) {
      return json({ error: "invalid_direct_provider" }, 409);
    }
    // Atomic claim: only one reply can move the run out of awaiting_user.
    let claimQuery = admin.from("v2_eval_runs").update({
      status: "running",
      agent_state: decision.agent_state,
      last_beat_at: new Date().toISOString(),
      watchdog_claimed_at: null,
    }).eq(directReply ? "id" : "run_id", runId).eq("status", AWAITING_USER_STATUS);
    if (directReply) claimQuery = claimQuery.eq("agent_state->>direct_pause_id", pauseId!);
    if (decision.clarificationId) {
      claimQuery = claimQuery.eq("agent_state->>clarification_id", decision.clarificationId);
    }
    const { data: claimed } = await claimQuery.select("run_id");
    if (!claimed?.length) return json({ error: "not_awaiting_user" }, 409);
    const saved = decision.agent_state;
    const job = (saved.job ?? null) as BetaJob | null;
    if (job) {
      await admin.from("legal_research_jobs").update({
        status: "running",
        resumed_at: new Date().toISOString(),
        last_progress_at: new Date().toISOString(),
        progress_label_he: "ממשיך במחקר",
        result: { run_id: runId, output_mode: "answer" },
      }).eq("id", job.id).eq("status", AWAITING_USER_STATUS);
    }
    const task = driveRun(
      admin,
      saved.intake as Intake,
      saved.resume as ResumeState,
      supabaseUrl,
      serviceKey,
      job,
      (saved.stage ?? null) as ProgressStage | null,
    );
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(task);
    return json({ ok: true, resumed: true, run_id: runId, job_id: job?.id ?? null }, 202);
  }

  // ══ Beta production entry ═══════════════════════════════════════════════
  // The server selects the task, transport, cost and evidence policy before starting work.
  if (!isSmoke) {
    if (!authHeader.startsWith("Bearer ")) return json({ error: "unauthorized" }, 401);
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    }) as unknown as SupabaseClient;
    // deno-lint-ignore no-explicit-any
    const { data: userData } = await (userClient as any).auth.getUser();
    const user = userData?.user as { id: string } | undefined;
    if (!user) return json({ error: "unauthorized" }, 401);
    // Enforce the same role as the app even for direct function requests.
    // Always check before reading a job, using a model, or consuming credits.
    const access = await assistantAccess(admin, user.id, Deno.env.get("V2_TASK_PLANNER_USERS"));
    if (!access.allowed) return json({
      error: access.status === 403 ? "assistant_admin_required" : "role_check_unavailable",
    }, access.status);
    if (body.action === "restore_message") {
      if (typeof body.job_id !== "string") return json({ error: "invalid_job" }, 400);
      const id = await recoverAssistantMessage(admin, body.job_id, user.id);
      return json({ ok: !!id, response_message_id: id }, id ? 200 : 404);
    }
    if (question.length < (typeof body.conversation_id === "string" ? 2 : 5)) return json({ error: "question_required" }, 400);

    // Academic Writing body chapter: same job table, same refund rules, same
    // unchanged research pipeline — only the intake carries paper framing.
    const academicContext = body.mode === "academic_chapter"
      ? parseProjectContext(body.project_context)
      : null;
    if (body.mode === "academic_chapter" && !academicContext) {
      return json({ error: "invalid_project_context" }, 400);
    }
    // Product availability freeze — Academic Writing is not part of the public
    // beta. Rejected before any credit charge or job row; V2 Legal Research is
    // untouched. Internal/eval runs use the smoke path above.
    if (body.mode === "academic_chapter" && !academicWritingEnabled()) {
      return json({
        error: "academic_writing_unavailable",
        message: "כתיבה אקדמית עדיין בפיתוח ותיפתח בהמשך.",
      }, 503);
    }
    // Source search: same V2 agent + evidence + verification, terminating in
    // the Source Renderer. Priced below full research (no drafter phase).
    let sourceSearch = body.mode === "source_search";
    const footnoteOffset = Number.isFinite(body.footnote_offset)
      ? Math.max(0, Math.floor(Number(body.footnote_offset)))
      : 0;

    // Client-supplied project association is authorized under the caller's own
    // RLS before it is stored; an unowned/unknown id is silently dropped.
    const projectId = await resolveOwnedProjectId(userClient, body.project_id);
    const clientRequestId = typeof body.client_request_id === "string" && body.client_request_id
      ? body.client_request_id
      : crypto.randomUUID();
    // Router/direct-chat attempts correlate via the job's client_request_id.
    setCostCorrelation({ requestId: clientRequestId });

    // Idempotency: a retried submit reattaches to the same job, never charges twice.
    const { data: existing } = await admin
      .from("legal_research_jobs")
      .select("id, status, question, trigger_message_id, conversation_id")
      .eq("user_id", user.id)
      .eq("client_request_id", clientRequestId)
      .maybeSingle();
    if (existing?.id) {
      if (existing.question !== question || existing.trigger_message_id !== (body.trigger_message_id ?? null) ||
        existing.conversation_id !== (body.conversation_id ?? null)) {
        return json({ error: "request_conflict" }, 409);
      }
      if (existing.conversation_id && ["done", "awaiting_user", "error", "timed_out"].includes(existing.status)) {
        await recoverAssistantMessage(admin, existing.id, user.id);
      }
      return json({ ok: true, job_id: existing.id, status: existing.status, reused: true }, 202);
    }

    const submitted = ownedAttachments(body.attachments, user.id);
    if (!submitted) return json({ error: "invalid_attachments" }, 400);
    const conv = await loadOwnedConversationContext(
      userClient, body.conversation_id, body.trigger_message_id, user.id, question,
    );
    if (conv.error) return json({ error: conv.error }, conv.error === "conversation_read_failed" ? 503 : 400);
    const triggerMessageId = conv.conversationId && typeof body.trigger_message_id === "string"
      ? body.trigger_message_id : null;
    const current = conv.triggerAttachments.length ? conv.triggerAttachments : submitted;
    if (conv.triggerAttachments.length && submitted.length &&
      (current.length !== submitted.length || current.some((a, i) => a.storage_path !== submitted[i].storage_path))) {
      return json({ error: "trigger_attachments_mismatch" }, 409);
    }
    // Server enrollment only. Explicit legacy modes retain their current semantics.
    const pilot = access.plan && !!conv.conversationId && !sourceSearch && !academicContext;
    const planned = pilot ? await planTurn(question, conv, current) : null;
    if (pilot && !planned) return json({ error: "planning_failed", retryable: true }, 503);
    const plan = planned?.turn.plan;
    const attachmentInputs = planned?.turn.attachments ?? current;
    const conversationContext = sourceSearch || academicContext ? null : conv.context;
    if (plan?.kind === "sources" && planned?.turn.action === "research") sourceSearch = true;
    const creditCost = academicContext ? ACADEMIC_CHAPTER_CREDIT_COST
      : sourceSearch ? SOURCE_SEARCH_CREDIT_COST : RESEARCH_CREDIT_COST;
    const modelRoute = planned?.route ?? (sourceSearch ? null : await routeModel({
      question,
      conversation_context: conversationContext,
      has_attachments: attachmentInputs.length > 0,
      academic: !!academicContext,
      allow_direct: !!conv.conversationId,
    }));

    // ── Direct turns (out_of_scope / chat): no lock, no charge, no research,
    // no verifier, no footnotes. A finished job row carries the reply so the
    // chat's normal job polling picks it up.
    if (modelRoute && modelRoute.action !== "research" && conv.conversationId) {
      let direct: Partial<DirectChatResult> & { ok: boolean; content: string } | null = null;
      const editIntake = buildIntake({
        run_id: crypto.randomUUID(), question, attachments: attachmentInputs, attachment_owner_id: user.id,
      });
      if (modelRoute.action === "chat") {
        direct = planned?.turn.clarification
          ? { ok: true, content: planned.turn.clarification, ms: 0 }
          : planned ? await performEdit(admin, editIntake, conv)
          : await answerDirectChat({ question, conversation_context: conversationContext });
      }
      const task_kind = planned?.turn.action === "clarify" || (direct && "needsInput" in direct && direct.needsInput)
        ? "clarify" : planned?.turn.action === "chat" && direct?.ok ? plan?.kind : undefined;
      const document_coverage = editIntake.attachment_manifest ? assessDocumentCoverage(editIntake, false) : null;
      const content = modelRoute.action === "out_of_scope"
        ? OUT_OF_SCOPE_REPLY_HE
        : direct?.ok ? direct.content : CHAT_FAILURE_HE;
      const telemetry = {
        router_action: modelRoute.action,
        router_model_choice: modelRoute.model,
        router_reason: modelRoute.reason,
        router_source: modelRoute.source,
        router_ms: modelRoute.router_ms,
        router_error: modelRoute.router_error,
        research_started: false,
        search_calls: 0,
        runtime_ms: modelRoute.router_ms + (direct?.ms ?? 0),
        prompt_tokens: modelRoute.router_prompt_tokens + (direct?.prompt_tokens ?? 0),
        completion_tokens: modelRoute.router_completion_tokens + (direct?.completion_tokens ?? 0),
        direct_model: direct?.model_id ?? null,
        direct_error: direct?.error ?? null,
        credits_charged: 0,
      };
      const now = new Date().toISOString();
      const { data: dj, error: djErr } = await admin.from("legal_research_jobs").insert({
        user_id: user.id,
        project_id: projectId,
        question,
        conversation_id: conv.conversationId,
        trigger_message_id: triggerMessageId,
        status: "done",
        client_request_id: clientRequestId,
        credit_request_id: null,
        current_stage: "done",
        progress_label_he: null,
        completed_stages: [],
        started_at: now,
        completed_at: now,
        result: { direct: true, answer: content, task_kind, document_coverage, telemetry },
      }).select("id").maybeSingle();
      if (djErr || !dj?.id) return json({ error: "job_create_failed", detail: djErr?.message ?? null }, 500);
      await postAssistantMessage(admin, dj.id, {
        kind: "text",
        content,
        metadata: { direct: true, task_kind, document_coverage, router_action: modelRoute.action },
      });
      return json({ ok: true, job_id: dj.id, status: "done", action: modelRoute.action }, 200);
    }


    let betaIntake = buildIntake({
      ...ORDINARY_RESEARCH_SETTINGS,
      agent_transport: resolveOrdinaryTransport(),
      run_id: crypto.randomUUID(),
      question,
      model_route: modelRoute,
      conversation_context: conversationContext,
      attachment_text: null,
      attachments: attachmentInputs,
      attachment_owner_id: user.id,
      academic_context: academicContext,
      footnote_offset: footnoteOffset,
      output_mode: sourceSearch ? "sources" : "answer",
    });

    if (plan) betaIntake.task_plan = plan;
    if (plan?.kind === "paper") {
      // Chat papers use a separate admin-only switch. The existing academic
      // chapter product and its public availability setting are unchanged.
      if (!access.plan || Deno.env.get("V2_ADMIN_PAPERS") === "false") {
        return json({ error: "academic_writing_unavailable", message: "כתיבת עבודה מלאה עדיין בשלב ניסוי." }, 503);
      }
      const revise = !!plan.edit_section || !!plan.edit_sections?.length || !!plan.order?.length;
      const previous = revise ? await loadPreviousPaper(admin, user.id, conv.conversationId) : null;
      if (revise && !canEditPaper(plan, previous)) return json({ error: "paper_revision_not_found" }, 409);
      betaIntake = startPaper(betaIntake, { previous, conversationId: conv.conversationId });
    }

    // ── Account-level concurrency protection ────────────────────────────
    // Planning can run before the lock. Only the winner can start research
    // or reach a credit charge. Answer mode and source
    // search share one lock — both are protected research operations.
    const operationType = academicContext
      ? "academic_chapter"
      : sourceSearch
      ? "source_search"
      : "research_answer";
    const lock = await acquireOperationLock(
      userClient as unknown as { rpc(fn: string, params?: Record<string, unknown>): unknown },
      operationType,
      clientRequestId,
      projectId,
    );
    if (!lock.ok) {
      return lock.error === "lock_unavailable"
        ? json(lockUnavailablePayload(), 503)
        : json(operationInProgressPayload(lock.active_operation_type), 409);
    }
    if (lock.reused) return json(operationInProgressPayload(lock.active_operation_type), 409);
    const lockOperationId = lock.bypass ? null : clientRequestId;

    // deno-lint-ignore no-explicit-any
    const { data: consumeData, error: consumeErr } = await (userClient as any).rpc(
      "consume_credits",
      {
        _amount: creditCost,
        _reason: academicContext
          ? "legal-research-v2:academic_chapter"
          : sourceSearch
          ? "legal-research-v2:source_search"
          : "legal-research-v2",
        _request_id: clientRequestId,
      },
    );
    const releaseLockNow = async (reason: string) => {
      if (lockOperationId) await releaseOperationLock(admin, user.id, lockOperationId, reason);
    };
    if (consumeErr) {
      await releaseLockNow("credit_charge_failed");
      return json({ error: "credit_charge_failed", detail: consumeErr.message }, 500);
    }
    const cr = (consumeData ?? {}) as Record<string, unknown>;
    if (!cr.ok) {
      await releaseLockNow("insufficient_credits");
      if (cr.error === "INSUFFICIENT_CREDITS") {
        return json({
          error: "INSUFFICIENT_CREDITS",
          required: (cr.required as number) ?? creditCost,
          remaining_included: (cr.remaining_included as number) ?? 0,
          remaining_topup: (cr.remaining_topup as number) ?? 0,
        }, 402);
      }
      return json({ error: (cr.error as string) || "CREDIT_ERROR" }, 500);
    }
    // A replayed debit is not authority to start another provider execution
    // or to attest a failure for the earlier attempt.
    if (cr.replayed === true) {
      await releaseLockNow("request_already_consumed");
      return json({ error: "REQUEST_ALREADY_CONSUMED", refunded: false, retryable: false }, 409);
    }
    // Admin accounts record a zero-delta consume; those are never refunded.
    const creditRequestId = cr.admin ? null : clientRequestId;

    const { data: jobRow, error: jobErr } = await admin
      .from("legal_research_jobs")
      .insert({
        user_id: user.id,
        project_id: projectId,
        question,
        conversation_id: conv.conversationId,
        trigger_message_id: triggerMessageId,
        status: "running",
        client_request_id: clientRequestId,
        credit_request_id: creditRequestId,
        current_stage: "searching",
        progress_label_he: sourceSearch ? "חושב על כיווני חיפוש" : "מחפש מקורות",
        completed_stages: [],
        started_at: new Date().toISOString(),
      })
      .select("id")
      .maybeSingle();
    if (jobErr || !jobRow?.id) {
      // A SQL rejection proves no row was created. Missing/lost responses
      // may have committed a job and are deliberately left for reconciliation.
      const refunded = creditRequestId && isDefinitiveInsertFailure(jobErr)
        ? await attestUsageFailure(admin, user.id, creditRequestId, "auto-refund: job_create_failed")
        : false;
      await releaseLockNow("job_create_failed");
      return json({ error: "job_create_failed", detail: jobErr?.message ?? null, refunded,
        execution_outcome_unknown: !isDefinitiveInsertFailure(jobErr) }, 500);
    }

    const job: BetaJob = {
      id: jobRow.id,
      user_id: user.id,
      credit_request_id: creditRequestId,
      operation_id: lockOperationId,
    };
    // Never opt a customer, a legacy request or a conversation with files into this preview.
    if (cr.admin === true && pilot && triggerMessageId && conv.turnIndex === 1 &&
        !conv.previousAttachments.length && !current.length && !submitted.length) {
      betaIntake = enrollD4Chat(betaIntake, job, Deno.env.get("V2_D4_CHAT_ADMINS"));
    }
    const { error: initError } = await admin.from("v2_eval_runs").insert({
      run_id: betaIntake.run_id,
      label: academicContext
        ? "beta_academic_chapter"
        : sourceSearch
        ? "beta_source_search"
        : "beta",
      question: betaIntake.question,
      status: "running",
    });
    if (initError) {
      // No research worker has been launched. Finish this job and release the account lock.
      const terminal = await finishJobError(admin, job, "run_initialization_failed", true);
      return json({ error: "run_initialization_failed", job_id: job.id, refunded: terminal.refunded }, 503);
    }
    const betaTask = driveRun(
      admin,
      betaIntake,
      null,
      supabaseUrl,
      serviceKey,
      job,
      "searching",
    );
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) {
      EdgeRuntime.waitUntil(betaTask);
    }
    return json({ ok: true, job_id: job.id, run_id: betaIntake.run_id, status: "running" }, 202);
  }

  // ── Resume a paused chunked run in a fresh worker ───────────────────────
  if (resumeRunId) {
    const { data: row } = await admin
      .from("v2_eval_runs")
      .select("id, run_id, status, agent_state, last_beat_at")
      .eq("run_id", resumeRunId)
      .maybeSingle();
    let saved = (row?.agent_state ?? null) as
      | { resume: ResumeState | null; intake: Intake; job?: BetaJob | null; stage?: ProgressStage | null; paper_handoff?: string }
      | null;
    if (!row || !saved) return json({ error: "resume_state_not_found" }, 404);
    if (saved.job && !isDirectPilotState(saved) && (saved.intake?.run_id !== resumeRunId ||
      !await resumeJobAllowed(admin, saved.job, resumeRunId, row.status, row.last_beat_at))) {
      return json({ error: "job_resume_unavailable" }, 409);
    }
    if (isDirectPilotState(saved)) {
      if (directProviderConfigError(saved.intake.agent_direct_provider!, saved.intake.agent_model ?? "", saved.intake.agent_reasoning_effort)) {
        return json({ error: "invalid_direct_provider" }, 409);
      }
      const runError = directPilotRunError(resumeRunId, Deno.env.get("V2_DIRECT_PROVIDER_PILOT_RUN_ID"));
      const pauseId = directPilotPauseId(saved);
      if (runError || row.id !== resumeRunId || saved.intake.run_id !== resumeRunId || !pauseId) {
        return json({ error: runError ?? "direct_pilot_resume_requires_review" }, 409);
      }
      if (row.status !== "paused") return json({ error: "direct_pilot_running_resume_forbidden" }, 409);
      const { data: claimed, error: claimError } = await admin.from("v2_eval_runs").update({
        status: "running", last_beat_at: new Date().toISOString(), watchdog_claimed_at: null,
      }).eq("id", resumeRunId).eq("status", "paused")
        .eq("agent_state->>direct_pause_id", pauseId)
        .select("id, run_id, agent_state").maybeSingle();
      if (claimError || !claimed) return json({ error: "direct_pilot_resume_not_claimed" }, 409);
      // Execute the atomically claimed checkpoint, never the earlier snapshot.
      saved = claimed.agent_state as typeof saved;
      if (!saved || !isDirectPilotState(saved) || claimed.id !== resumeRunId ||
        claimed.run_id !== resumeRunId || saved.intake.run_id !== resumeRunId) {
        return json({ error: "direct_pilot_resume_requires_review" }, 409);
      }
      if (directProviderConfigError(saved.intake.agent_direct_provider!, saved.intake.agent_model ?? "", saved.intake.agent_reasoning_effort)) {
        return json({ error: "invalid_direct_provider" }, 409);
      }
    } else if (saved.intake?.paper) {
      const paper = saved.intake.paper;
      const beat = Date.parse(row.last_beat_at ?? "");
      const stale = row.status === "running" && Number.isFinite(beat) &&
        Date.now() - beat >= RESUME_WATCHDOG.STALE_MS;
      if ((row.status !== "paused" && !stale) || !saved.job || saved.job.user_id !== paper.document.owner ||
        paper.document.run_id !== resumeRunId || saved.intake.run_id !== resumeRunId ||
        (!saved.resume && !isPaperHandoff(saved, resumeRunId))) {
        return json({ error: "paper_resume_unavailable" }, 409);
      }
      // A paused handoff is a single-use claim. A dead worker's mid-chapter
      // checkpoint may also be claimed, but only if its beat is still stale.
      let query = admin.from("v2_eval_runs").update({
        status: "running", last_beat_at: new Date().toISOString(), watchdog_claimed_at: null,
      }).eq("run_id", resumeRunId).eq("status", row.status).eq("last_beat_at", row.last_beat_at);
      if (saved.paper_handoff) query = query.eq("agent_state->>paper_handoff", saved.paper_handoff);
      const { data: claimed, error } = await query.select("run_id,agent_state").maybeSingle();
      if (error || !claimed?.agent_state) return json({ error: "paper_resume_not_claimed" }, 409);
      saved = claimed.agent_state as typeof saved;
    } else {
      // Competing handoffs may both observe a pause. Execute only the winner
      // and recover an in-flight run solely when its heartbeat really expired.
      const beat = Date.parse(row.last_beat_at ?? "");
      if (!saved.resume || (row.status !== "paused" && !(row.status === "running" &&
        Number.isFinite(beat) && Date.now() - beat >= RESUME_WATCHDOG.STALE_MS))) {
        return json({ error: `not_resumable:${row.status}` }, 409);
      }
      let query = admin.from("v2_eval_runs").update({
        status: "running",
        last_beat_at: new Date().toISOString(),
        watchdog_claimed_at: null,
      }).eq("run_id", resumeRunId).eq("status", row.status);
      query = row.last_beat_at == null ? query.is("last_beat_at", null) : query.eq("last_beat_at", row.last_beat_at);
      const { data: claimed, error } = await query.select("agent_state").maybeSingle();
      if (error || !claimed?.agent_state?.resume) return json({ error: "resume_not_claimed" }, 409);
      saved = claimed.agent_state as typeof saved;
    }
    const task = driveRun(
      admin,
      saved.intake,
      saved.resume,
      supabaseUrl,
      serviceKey,
      saved.job ?? null,
      saved.stage ?? null,
    );
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(task);
    return json({ ok: true, resumed: true, run_id: resumeRunId }, 202);
  }

  const intake = buildIntake({
    run_id: String(body.run_id ?? crypto.randomUUID()),
    question,
    attachment_text: typeof body.attachment_text === "string" ? body.attachment_text : null,
    // Internal/smoke: attachments may be exercised with an explicit owner id.
    attachments: Array.isArray(body.attachments)
      // deno-lint-ignore no-explicit-any
      ? (body.attachments as any[]).slice(0, 5)
      : [],
    attachment_owner_id: typeof body.smoke_user_id === "string" ? body.smoke_user_id : null,
    budgets: (body.budgets ?? undefined) as Partial<ToolBudgets> | undefined,
    agent_model: directProvider.model ?? (typeof body.agent_model === "string" ? body.agent_model : null),
    agent_direct_provider: directProvider.config,
    agent_reasoning_effort: evaluationReasoning.effort,
    // Evaluation-only: the internal entry point may run an Academic Writing
    // body chapter with a deliverable-level research contract.
    academic_context: body.academic_context ? parseProjectContext(body.academic_context) : null,
    footnote_offset: typeof body.footnote_offset === "number" ? body.footnote_offset : 0,
    research_contract: typeof body.research_contract === "string" ? body.research_contract : null,
    output_mode: body.output_mode === "sources" || body.mode === "source_search"
      ? "sources"
      : "answer",
  });

  if (isResearchVariant(variant)) {
    if (!intake.agent_authored_answer) return json({ error: "agent_answer_required" }, 409);
    Object.assign(intake, ORDINARY_RESEARCH_SETTINGS, { research_variant: variant });
  }

  // Background execution: evaluation runs routinely exceed the synchronous
  // request limit, so the result is persisted and polled instead.
  if (body.background === true) {
    if (intake.agent_direct_provider) {
      // run_id is not unique in the existing schema. Refuse any older row
      // collision; the pinned primary-key insert below then fences racers.
      const { data: collisions, error: collisionError } = await admin.from("v2_eval_runs")
        .select("id").eq("run_id", intake.run_id).limit(1);
      if (collisionError || collisions?.length) return json({ error: "direct_checkpoint_setup_failed" }, 503);
    }
    const { error: runInsertError } = await admin.from("v2_eval_runs").insert({
      ...(intake.agent_direct_provider ? { id: intake.run_id } : {}),
      run_id: intake.run_id,
      label: typeof body.label === "string" ? body.label : null,
      question: intake.question,
      status: "running",
    });
    if (intake.research_variant && runInsertError) return json({ error: "experiment_setup_failed" }, 503);
    if (intake.agent_direct_provider && runInsertError) return json({ error: "direct_checkpoint_setup_failed" }, 503);
    const task = driveRun(admin, intake, null, supabaseUrl, serviceKey);
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) {
      EdgeRuntime.waitUntil(task);
    }
    return json({ ok: true, background: true, run_id: intake.run_id }, 202);
  }

  try {
    return json(await runPipeline(admin, intake));
  } catch (e) {
    return json(
      { ok: false, error: e instanceof Error ? e.message : String(e), run_id: intake.run_id },
      500,
    );
  }
}

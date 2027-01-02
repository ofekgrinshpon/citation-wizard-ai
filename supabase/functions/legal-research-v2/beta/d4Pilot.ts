import type { Intake } from "../types.ts";
import type { BetaJob } from "./job.ts";
import { localCorpusOnly, plannerEnabled, restrictsExternalSearch } from "./taskPlan.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../shared/ordinaryResearchPolicy.ts";
import { hasPrivateInputs } from "../agent/planTools.ts";

// Private, server-enrolled chat preview. Experiments never create a beta job.
// Eligibility is rechecked against the saved run, not the current env or a reply body.
export function eligibleD4Chat(intake: Intake): boolean {
  const p = intake.task_plan;
  return intake.research_variant === undefined && !intake.agent_transport && !intake.agent_direct_provider &&
    intake.agent_model === ORDINARY_RESEARCH_SETTINGS.agent_model &&
    intake.agent_reasoning_effort === ORDINARY_RESEARCH_SETTINGS.agent_reasoning_effort &&
    !!intake.agent_authored_answer && intake.output_mode === "answer" &&
    !intake.academic_context && !intake.paper && !hasPrivateInputs(intake) &&
    !intake.research_contract && !intake.footnote_offset && !intake.conversation_context &&
    intake.model_route?.action === "research" && !!intake.attachment_owner_id &&
    p?.version === 1 && p.kind === "answer" && p.external_search === true &&
    !p.search_scope && p.document_scope === "none" && !p.apply_law_to_document &&
    !p.as_of && !p.count_footnotes &&
    (!p.target_words || p.word_limit === "max" || p.word_limit === "min") &&
    !restrictsExternalSearch(intake.question) && !localCorpusOnly(intake.question);
}

function matchesJob(intake: Intake, job: BetaJob | null | undefined): boolean {
  return !!job?.id && !!job.user_id && job.credit_request_id === null &&
    job.user_id === intake.attachment_owner_id;
}

export function enrollD4Chat(intake: Intake, job: BetaJob, users: string | undefined): Intake {
  if (!plannerEnabled(job.user_id, users) || !matchesJob(intake, job) || !eligibleD4Chat(intake)) return intake;
  return { ...intake, d4_chat: "v1" };
}

/** Server configuration applies to new jobs only. An explicitly configured
 * legacy cohort retains its original behavior until an engine is chosen.
 * Any unknown override, including "v2", goes to the ordinary V2 path. */
export function enrollAdminResearch(
  intake: Intake, job: BetaJob, engine: string | undefined, oldCohort: string | undefined,
): Intake {
  if (intake.d4_chat !== undefined || intake.research_variant !== undefined) {
    throw new Error("unexpected_preselected_engine");
  }
  if (engine === undefined && oldCohort?.trim()) return enrollD4Chat(intake, job, oldCohort);
  if (engine !== undefined && engine !== "design_b") return intake;
  // B has its own fixed gateway transport. Resolve this before the first
  // research attempt. Ordinary jobs and existing checkpoints keep their route.
  if (!matchesJob(intake, job) || (intake.agent_transport !== undefined &&
      intake.agent_transport !== "openai_direct")) return intake;
  const candidate = { ...intake };
  delete candidate.agent_transport;
  if (!eligibleD4Chat(candidate)) return intake;
  return { ...candidate, d4_chat: "design_b" };
}

export function assertD4ChatScope(
  intake: Intake, chunked: boolean | undefined, job: BetaJob | null | undefined, hasUploads: boolean,
) {
  if ((intake.d4_chat !== "v1" && intake.d4_chat !== "design_b") || !chunked || hasUploads || !matchesJob(intake, job) || !eligibleD4Chat(intake)) {
    throw new Error("invalid_d4_chat_scope");
  }
}

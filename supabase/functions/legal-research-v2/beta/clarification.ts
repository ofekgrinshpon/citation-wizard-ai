/**
 * legal-research-v2 — ask_user clarification pause/resume (pure helpers).
 *
 * ask_user never ends a run and never opens a new charge. The run is parked
 * in `awaiting_user` with the exact checkpoint a chunk handover already uses
 * (messages, EvidenceStore, ledger, budgets, quotes, trace, timing, intake,
 * job). The user's reply is appended to the SAME conversation and the SAME
 * run continues from that checkpoint.
 */

import { ownedAttachments } from "./ownedAttachments.ts";
import { localCorpusOnly, restrictsExternalSearch, type TaskPlan } from "./taskPlan.ts";
import { ATTACHMENT_LIMITS, type AttachmentInput, type AttachmentManifestEntry } from "../../_shared/userDocumentsCore.ts";
import type { ChatMessage } from "../shared/model.ts";

export const AWAITING_USER_STATUS = "awaiting_user";

export const ASK_USER_LIMITS = {
  QUESTION_CHARS: 600,
  CONTEXT_CHARS: 800,
  OPTIONS: 6,
  OPTION_CHARS: 120,
  REPLY_CHARS: 4000,
};

export interface AskUserRequest {
  question: string;
  context?: string;
  options?: string[];
}

/** Validate a model-issued ask_user call. Null = unusable (agent is told so). */
export function parseAskUserArgs(args: Record<string, unknown>): AskUserRequest | null {
  const question = typeof args.question === "string"
    ? args.question.trim().slice(0, ASK_USER_LIMITS.QUESTION_CHARS)
    : "";
  if (question.length < 3) return null;
  const context = typeof args.context === "string"
    ? args.context.trim().slice(0, ASK_USER_LIMITS.CONTEXT_CHARS)
    : "";
  const options = Array.isArray(args.options)
    ? [...new Set(
      args.options
        .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
        .map((o) => o.trim().slice(0, ASK_USER_LIMITS.OPTION_CHARS)),
    )].slice(0, ASK_USER_LIMITS.OPTIONS)
    : [];
  return {
    question,
    ...(context ? { context } : {}),
    ...(options.length ? { options } : {}),
  };
}

/** The user's reply, as it enters the same agent conversation. */
export function clarificationReplyMessage(reply: string): ChatMessage {
  return {
    role: "user",
    content: `תשובת המשתמש לשאלת ההבהרה שלך:\n${reply}\n\nהמשך את אותו מחקר מהנקודה שבה עצרת, בהתאם לתשובה.`,
  };
}

export function normalizeReply(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim().slice(0, ASK_USER_LIMITS.REPLY_CHARS) : "";
  return s.length ? s : null;
}

// deno-lint-ignore no-explicit-any
type SavedState = { clarification_id?: string; resume: any; intake: any; job?: any; stage?: any; awaiting_user?: AskUserRequest | null };

export type ReplyDecision =
  | { ok: true; clarificationId?: string; agent_state: SavedState }
  | { ok: false; status: number; error: string };

/**
 * Decide whether a reply may resume a parked run and build the checkpoint the
 * worker will continue from. Carry over budgets and evidence, bind new files
 * and allow a clarification to narrow the original research permissions.
 */
export function applyUserReply(input: {
  row: { status?: string | null; agent_state?: unknown } | null;
  reply: string | null;
  /** Authenticated caller; null = internal/smoke (ownership not enforced). */
  userId: string | null;
  now: number;
  attachments?: unknown;
  clarificationId?: unknown;
}): ReplyDecision {
  const { row, reply, userId, now } = input;
  if (!reply) return { ok: false, status: 400, error: "user_message_required" };
  const saved = (row?.agent_state ?? null) as SavedState | null;
  if (!row || !saved?.resume?.agent_state) return { ok: false, status: 404, error: "run_not_found" };
  if (userId !== null && saved.job?.user_id !== userId) {
    return { ok: false, status: 404, error: "run_not_found" };
  }
  if (row.status !== AWAITING_USER_STATUS) {
    return { ok: false, status: 409, error: `not_awaiting_user:${row.status ?? "unknown"}` };
  }
  // A delayed duplicate for pause #1 must not consume the reply slot of pause #2.
  // The handler also CASes on this key when it claims the saved checkpoint.
  if (saved.clarification_id && userId && saved.clarification_id !== input.clarificationId) {
    return { ok: false, status: 409, error: "clarification_mismatch" };
  }
  const owner = userId ?? saved.intake?.attachment_owner_id;
  const incoming = ownedAttachments(input.attachments, owner ?? "");
  if (!incoming || (incoming.length && saved.intake?.attachment_owner_id && owner !== saved.intake.attachment_owner_id)) {
    return { ok: false, status: 400, error: "invalid_reply_attachment" };
  }
  const existing: AttachmentInput[] = saved.intake?.attachments ?? [];
  const oldManifest: AttachmentManifestEntry[] = saved.intake?.attachment_manifest ?? [];
  const pending = incoming.filter((a) => !existing.some((e) => e.storage_path === a.storage_path));
  // Replace a failed upload only if its name uniquely identifies a single failed entry.
  // Readable versions with identical names must remain available for comparison.
  const replaced = new Set(pending.map((a) => a.file_name).filter((name) =>
    existing.filter((e) => e.file_name === name).length === 1 &&
    oldManifest.some((m) => m.file_name === name && m.error && !m.source_id)
  ));
  const kept = existing.filter((e) => !replaced.has(e.file_name));
  if (kept.length + pending.length > ATTACHMENT_LIMITS.MAX_FILES) {
    return { ok: false, status: 400, error: "too_many_reply_attachments" };
  }
  const local = localCorpusOnly(reply);
  const restrict = local || restrictsExternalSearch(reply);
  const narrow = (plan: TaskPlan): TaskPlan => {
    const next = { ...plan };
    if (plan.version === 1) next.clarifications = [...(plan.clarifications ?? []), reply];
    if (restrict) {
      next.external_search = false;
      next.public_terms = [];
      if (local && (plan.external_search || plan.search_scope === "corpus")) next.search_scope = "corpus";
      else delete next.search_scope;
    }
    if (pending.length && plan.document_scope === "none") next.document_scope = "full";
    return next;
  };
  const intake = saved.intake;
  // A legacy checkpoint may predate task plans. New restrictions must still
  // take effect before the next agent tool call, including subsequent chapters.
  const plan: TaskPlan | undefined = intake?.task_plan ?? (restrict ? {
    version: 1, kind: intake?.output_mode === "sources" ? "sources" : "answer",
    requirements: [intake?.question || reply], external_search: false, public_terms: [],
    ...(local ? { search_scope: "corpus" } : {}),
    document_scope: existing.length ? "full" : "none", jurisdictions: [], as_of: null, chapters: [],
  } : undefined);
  const messages: ChatMessage[] = [
    ...(saved.resume.agent_state.messages ?? []),
    clarificationReplyMessage(reply),
  ];
  return {
    ok: true,
    ...(saved.clarification_id ? { clarificationId: saved.clarification_id } : {}),
    agent_state: {
      ...saved,
      awaiting_user: null,
      clarification_id: undefined,
      ...(pending.length || restrict || plan?.version === 1 || intake?.agent_authored_answer ? {
        intake: {
          ...intake,
          ...(plan ? { task_plan: narrow(plan) } : {}),
          ...(plan?.version !== 1 && intake?.agent_authored_answer ? {
            audit_clarifications: [...(intake.audit_clarifications ?? []), reply],
          } : {}),
          ...(intake?.paper?.plan ? { paper: { ...intake.paper, plan: narrow(intake.paper.plan) } } : {}),
          ...(pending.length ? {
            attachment_owner_id: owner,
            attachments: [...kept, ...pending],
            attachment_manifest: oldManifest.filter((m) => !replaced.has(m.file_name)),
          } : {}),
        },
      } : {}),
      resume: {
        ...saved.resume,
        ...(pending.length ? { pending_attachments: pending } : {}),
        agent_state: { ...saved.resume.agent_state, messages },
        // The wait is user time, measured separately from orchestration gaps.
        awaiting_since: saved.resume.awaiting_since ?? now,
        paused_at: undefined,
      },
    },
  };
}


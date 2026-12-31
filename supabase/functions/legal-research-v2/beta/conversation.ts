/**
 * legal-research-v2 — conversation layer (chat UI).
 *
 * A research job may belong to a conversation. Previous turns are handed to
 * the agent as FRAMING CONTEXT ONLY — never evidence. Any substantive legal
 * claim in a new answer still has to pass the unchanged verifier.
 *
 * Assistant messages are written only here, with the service-role client, so
 * a user can never forge an assistant reply.
 */

import type { AttachmentInput } from "../../_shared/userDocumentsCore.ts";
import type { SupabaseClient } from "../shared/primitives.ts";
import { ownedAttachments } from "./ownedAttachments.ts";
export { ownedAttachments } from "./ownedAttachments.ts";

export const CHAT_FAILURE_HE =
  "לא הצלחתי להשלים את המחקר הפעם בגלל תקלה. אפשר לבדוק את מצב ההרצה לפני ניסיון נוסף.";

export const CHAT_TIMEOUT_HE = "זמן הבדיקה הסתיים לפני שהתקבלה תשובה. אפשר לצמצם את הבקשה או לצרף מקור חלופי.";

export function researchFailureMessage(error: unknown): string {
  const reason = typeof error === "string" ? error.split(":").at(-1) : null;
  if (reason === "ordinary_spend_day_cap") return "המחקר נעצר כי תקציב המחקר היומי של השירות אינו מספיק להמשך. אפשר לנסות שוב לאחר חידוש התקציב.";
  if (reason === "ordinary_spend_run_cap") return "המחקר נעצר במגבלת העלות לבקשה זו. אפשר למקד את השאלה או לפצל אותה לכמה חלקים.";
  return CHAT_FAILURE_HE;
}

export const CONVERSATION_CONTEXT_LIMITS = {
  MAX_MESSAGES: 12,
  MESSAGE_CHARS: 1500,
  TOTAL_CHARS: 9000,
};

export interface ContextMessage {
  role: string;
  kind?: string | null;
  content: string;
  footnotes?: unknown;
  metadata?: Record<string, unknown> | null;
}

function sourceTitles(footnotes: unknown): string[] {
  if (!Array.isArray(footnotes)) return [];
  const out: string[] = [];
  for (const f of footnotes) {
    const t = f && typeof f === "object" ? (f as { title?: unknown }).title : null;
    if (typeof t === "string" && t.trim()) out.push(t.trim().slice(0, 200));
  }
  return [...new Set(out)].slice(0, 12);
}

/**
 * Deterministic, bounded context block from prior messages (oldest first).
 * Returns null when there is no prior turn. Future extension point for a
 * summary/memory of long conversations.
 */
export function buildConversationContextBlock(messages: ContextMessage[]): string | null {
  const L = CONVERSATION_CONTEXT_LIMITS;
  const recent = messages.filter((m) => m && typeof m.content === "string" && m.content.trim())
    .slice(-L.MAX_MESSAGES);
  if (!recent.length) return null;
  const lines: string[] = [];
  let total = 0;
  // Walk newest→oldest so the latest turns survive the total cap.
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    const who = m.role === "user" ? "המשתמש" : "ReLex";
    let text = m.content.trim();
    if (text.length > L.MESSAGE_CHARS) text = text.slice(0, L.MESSAGE_CHARS) + "…";
    const titles = m.role === "assistant" ? sourceTitles(m.footnotes) : [];
    const entry = `${who}: ${text}${titles.length ? `\n(מקורות ששימשו בתשובה זו: ${titles.join("; ")})` : ""}`;
    if (total + entry.length > L.TOTAL_CHARS) break;
    lines.unshift(entry);
    total += entry.length;
  }
  if (!lines.length) return null;
  return [
    "הקשר השיחה עד כה (לצורך הבנת הבקשה בלבד — אינו ראיה ואינו מקור לציטוט; כל טענה משפטית מהותית בתשובה החדשה חייבת להתבסס על מקורות שתקרא ותאמת עכשיו):",
    ...lines,
  ].join("\n\n");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OwnedContext {
  conversationId: string | null;
  context: string | null;
  turnIndex: number;
  triggerAttachments: AttachmentInput[];
  /** Most recent upload message first. Storage keys, never names, identify versions. */
  previousAttachments: AttachmentInput[];
  previousAnswer?: { content: string; footnotes: unknown; metadata: Record<string, unknown> };
  previousEdit?: { content: string };
  error?: string;
}

/** All history queries use the caller's own RLS and the same exclusive cursor.
 * A retried submission cannot accidentally include its answer or later messages.
 */
export async function loadOwnedConversationContext(
  // deno-lint-ignore no-explicit-any
  userClient: any,
  conversationId: unknown,
  triggerMessageId?: unknown,
  userId?: string,
  question?: string,
): Promise<OwnedContext> {
  const none: OwnedContext = {
    conversationId: null, context: null, turnIndex: 0, triggerAttachments: [], previousAttachments: [],
  };
  if (conversationId == null && triggerMessageId == null) return none;
  if (typeof conversationId !== "string" || !UUID.test(conversationId)) {
    return { ...none, error: "invalid_conversation" };
  }
  try {
    const { data: conv, error } = await userClient.from("research_conversations")
      .select("id, user_id").eq("id", conversationId).maybeSingle();
    if (error || !conv?.id || (userId && conv.user_id !== userId)) {
      return { ...none, error: "conversation_not_found" };
    }
    const messages = (fields: string) => userClient.from("research_messages")
      .select(fields).eq("conversation_id", conversationId);
    let cursor: string | undefined;
    let triggerAttachments: AttachmentInput[] = [];
    if (triggerMessageId != null || question !== undefined) {
      if (typeof triggerMessageId !== "string" || !UUID.test(triggerMessageId)) {
        return { ...none, error: "invalid_trigger_message" };
      }
      const { data: trigger, error } = await messages("content, created_at, attachments")
        .eq("role", "user").eq("id", triggerMessageId).maybeSingle();
      if (error || !trigger?.created_at || (question !== undefined && trigger.content?.trim() !== question.trim())) {
        return { ...none, error: "trigger_message_mismatch" };
      }
      // Legacy user messages stored only file names. They cannot identify prior versions.
      const files = ownedAttachments(trigger.attachments, conv.user_id);
      if (!files && !(Array.isArray(trigger.attachments) &&
        trigger.attachments.every((a: { storage_path?: unknown }) => a && !a.storage_path))) {
        return { ...none, error: "invalid_message_attachment" };
      }
      triggerAttachments = files ?? [];
      const stamp = trigger.created_at;
      if (!/^[0-9T:.Z+-]+$/.test(stamp)) return { ...none, error: "invalid_trigger_time" };
      cursor = `created_at.lt.${stamp},and(created_at.eq.${stamp},id.lt.${triggerMessageId})`;
    }
    const latest = (fields: string) => {
      const q = messages(fields);
      return (cursor ? q.or(cursor) : q)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });
    };
    const userTurns = userClient.from("research_messages")
      .select("id", { count: "exact", head: true }).eq("conversation_id", conversationId).eq("role", "user");
    const [recent, uploads, answers, turns] = await Promise.all([
      latest("role, kind, content, footnotes, metadata").limit(CONVERSATION_CONTEXT_LIMITS.MAX_MESSAGES + 1),
      latest("attachments").eq("role", "user").not("attachments", "is", null).limit(10),
      latest("content, footnotes, metadata").eq("role", "assistant").eq("kind", "research_answer")
        .or("metadata->>output_mode.is.null,metadata->>output_mode.neq.sources")
        .or("metadata->>failed.is.null,metadata->>failed.neq.true").limit(1),
      cursor ? userTurns.or(cursor) : userTurns,
    ]);
    if (recent.error || uploads.error || answers.error) return { ...none, error: "conversation_read_failed" };
    const prior: ContextMessage[] = recent.data ?? [];
    if (!cursor && prior[0]?.role === "user") prior.shift();
    const previousAttachments: AttachmentInput[] = [];
    const seen = new Set(triggerAttachments.map((a) => a.storage_path));
    for (const row of uploads.data ?? []) {
      for (const file of ownedAttachments(row.attachments, conv.user_id) ?? []) {
        if (seen.has(file.storage_path) || previousAttachments.length >= 5) continue;
        previousAttachments.push(file);
        seen.add(file.storage_path);
      }
    }
    const answer = answers.data?.[0];
    // Editing a previous edit must use its full text. Ignore ordinary chat,
    // source lists and any metadata carried by a user-written row.
    const latestDraft = prior.find((m) => m.role === "assistant" && !m.metadata?.failed && (
      (m.kind === "research_answer" && m.metadata?.output_mode !== "sources") ||
      (m.kind === "text" && (m.metadata?.task_kind === "edit" || m.metadata?.task_kind === "draft"))
    ));
    return {
      conversationId,
      context: buildConversationContextBlock(prior.reverse()),
      turnIndex: (turns.count ?? prior.filter((m) => m.role === "user").length) + (cursor ? 1 : 0),
      previousAttachments,
      triggerAttachments,
      ...(latestDraft?.kind === "text" ? { previousEdit: { content: latestDraft.content } } : {}),
      ...(answer?.content ? { previousAnswer: {
        content: answer.content, footnotes: answer.footnotes, metadata: answer.metadata ?? {},
      } } : {}),
    };
  } catch {
    return { ...none, error: "conversation_read_failed" };
  }
}

export interface AssistantMessageInput {
  kind: "text" | "clarification" | "research_answer";
  content: string;
  footnotes?: unknown;
  used_sources?: unknown;
  metadata?: Record<string, unknown>;
}

/** A terminal message uses its job id as the stable message primary key.
 * A clarification uses a fresh, server-generated id per pause. The existing
 * unique research-answer-per-job index also protects historical rows.
 */
export async function postAssistantMessage(
  admin: SupabaseClient,
  jobId: string,
  input: AssistantMessageInput,
): Promise<string | null> {
  if (!input.content?.trim()) return null;
  try {
    const pause = input.kind === "clarification";
    // deno-lint-ignore no-explicit-any
    const a = admin as any;
    const { data: job } = await a.from("legal_research_jobs")
      .select("conversation_id, trigger_message_id, response_message_id, status" + (pause ? ",result" : ""))
      .eq("id", jobId).maybeSingle();
    const conversationId = job?.conversation_id;
    if (!conversationId) return null;
    if (!pause && job.response_message_id) return job.response_message_id;
    if (pause && job.status !== "awaiting_user") return null;
    if (pause && job.result?.clarification_id && job.result.clarification_id !== input.metadata?.clarification_id) return null;
    const key = pause ? input.metadata?.clarification_id : jobId;
    const stableId = typeof key === "string" && UUID.test(key) ? key : null;
    const { data: msg, error } = await a.from("research_messages").insert({
      ...(stableId ? { id: stableId } : {}),
      conversation_id: conversationId,
      role: "assistant",
      kind: input.kind,
      content: input.content,
      job_id: jobId,
      footnotes: input.footnotes ?? null,
      used_sources: input.used_sources ?? null,
      metadata: { ...(input.metadata ?? {}), trigger_message_id: job.trigger_message_id ?? null },
    }).select("id").maybeSingle();
    let id = msg?.id;
    if (error || !id) {
      // An ambiguous insert or concurrent repair may already have won.
      let persisted = a.from("research_messages").select("id")
        .eq("conversation_id", conversationId).eq("role", "assistant")
        .eq("job_id", jobId).eq("kind", input.kind);
      if (pause && stableId) persisted = persisted.eq("id", stableId);
      const { data } = await persisted.maybeSingle();
      id = data?.id;
    }
    if (!id) return null;
    if (!pause) {
      const linked = await a.from("legal_research_jobs").update({ response_message_id: id })
        .eq("id", jobId).is("response_message_id", null);
      if (linked.error) return null;
    }
    if (msg?.id) {
      const now = new Date().toISOString();
      await a.from("research_conversations").update({ last_message_at: now }).eq("id", conversationId);
    }
    return id;
  } catch {
    // A retried submission or explicit restore can repair from the persisted job.
    return null;
  }
}

/** Replay only the public projection of a persisted result. No new research,
 * credit operation, model call or trust in user-supplied content. */
export async function recoverAssistantMessage(
  admin: SupabaseClient, jobId: string, userId: string,
): Promise<string | null> {
  if (!userId || !UUID.test(jobId)) return null;
  try {
    // deno-lint-ignore no-explicit-any
    const a = admin as any;
    const { data: job, error } = await a.from("legal_research_jobs")
      .select("conversation_id,status,response_message_id,result,error")
      .eq("id", jobId).eq("user_id", userId).maybeSingle();
    if (error || !job?.conversation_id) return null;
    if (job.response_message_id) return job.response_message_id;
    const result = job.result ?? {};
    const metadata = {
      run_id: result.run_id,
      output_mode: result.output_mode ?? "answer",
      credits_refunded: result.credits_refunded === true,
    };
    if (job.status === "awaiting_user") {
      const c = result.clarification;
      // Do not guess which legacy pause a clarification belongs to.
      if (!c?.question || !UUID.test(result.clarification_id)) return null;
      return await postAssistantMessage(admin, jobId, {
        kind: "clarification",
        content: clarificationMessageText(c),
        metadata: { ...metadata, options: c.options ?? [], ask_user: true, clarification_id: result.clarification_id,
          ...(result.text_only_research === true ? { text_only_research: true } : {}) },
      });
    }
    if (job.status === "timed_out" || (job.status === "error" && result.pipeline_version === "v2")) {
      return await postAssistantMessage(admin, jobId, {
        kind: "text", content: job.status === "timed_out" ? CHAT_TIMEOUT_HE : researchFailureMessage(job.error),
        metadata: { ...metadata, failed: true },
      });
    }
    if (job.status !== "done") return null;
    if (result.direct === true) {
      if (!result.answer) return null;
      return await postAssistantMessage(admin, jobId, {
        kind: "text", content: result.answer,
        metadata: {
          direct: true, router_action: result.telemetry?.router_action, task_kind: result.task_kind,
          document_coverage: result.document_coverage,
        },
      });
    }
    if (result.pipeline_version !== "v2") return null;
    return await postAssistantMessage(admin, jobId, {
      kind: "research_answer",
      content: result.answer?.trim() || (result.source_pack ? "מקורות למחקר" : CHAT_FAILURE_HE),
      footnotes: result.footnotes ?? null,
      used_sources: result.used_sources ?? null,
      metadata: {
        ...metadata, source_pack: result.source_pack, task_kind: result.task_kind,
        completeness_status: result.completeness_status, gaps: result.gaps,
        document_coverage: result.document_coverage, academic: result.academic,
      },
    });
  } catch {
    return null;
  }
}

export function clarificationMessageText(c: { question: string; context?: string }): string {
  return c.context ? `${c.context}\n\n${c.question}` : c.question;
}


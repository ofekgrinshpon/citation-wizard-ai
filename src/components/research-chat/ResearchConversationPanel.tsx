import { localCorpusOnly, restrictsExternalSearch } from "../../../supabase/functions/legal-research-v2/beta/taskPlan";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ReLexLogo } from "@/components/ReLexLogo";
import { useProjects } from "@/hooks/useProjects";
import { useCredits } from "@/hooks/useCredits";
import { researchFailureNotice } from "@/lib/researchPresentation";
import { CREDIT_COSTS } from "@/lib/creditCosts";
import { InsufficientCreditsDialog } from "@/components/InsufficientCreditsDialog";
import { toast } from "sonner";
import { MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { ResearchConversationSidebar } from "./ResearchConversationSidebar";
import { ResearchChatMessage } from "./ResearchChatMessage";
import { ConversationComposer, type ComposerHandle } from "./ConversationComposer";
import {
  ACTIVE_JOB_STATUSES,
  AWAITING_USER,
  createConversation,
  fetchJobState,
  loadConversation,
  resumeClarification,
  restoreAssistantMessage,
  type Attachment,
  sendUserMessage,
  startResearchForMessage,
  trackConversationEvent,
  uploadChatFiles,
  type ConversationRow,
  type JobState,
  type MessageRow,
} from "@/lib/researchConversation";

const POLL_MS = 2000;
const EXAMPLES = [
  "אני כותב סמינריון על חוזים — תציע לי שאלת מחקר",
  "תמצא לי מקורות על הרמת מסך ההתאגדות",
  "מה הדין לגבי חובת תום הלב במשא ומתן?",
];

/**
 * Autoscroll policy. A NEW research answer brings its start into view, but
 * only when the reader is still following along (near the bottom); a reader
 * who scrolled up is left alone. Already-seen messages (history load,
 * navigation back) never trigger the answer-start jump.
 */
export function decideAutoScroll(a: {
  seenLastId: string | null;
  last: { id: string; role: string; kind?: string | null } | null;
  atBottom: boolean;
}): "answer_start" | "bottom" | "none" {
  if (!a.atBottom) return "none";
  if (a.last && a.last.id !== a.seenLastId && a.last.role === "assistant" && a.last.kind === "research_answer") {
    return "answer_start";
  }
  return "bottom";
}

export function replyLanded(messages: MessageRow[], job: JobState): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || last.job_id !== job.id) return false;
  return job.status === AWAITING_USER ? last.kind === "clarification" : last.kind !== "clarification";
}

export function outOfScopeReply(pause: MessageRow | null | undefined, text: string, fileCount: number) {
  return pause?.metadata?.text_only_research === true &&
    (fileCount > 0 || localCorpusOnly(text) || restrictsExternalSearch(text));
}

/** A transport failure may happen after the server accepted the turn.
 * Retry that immutable row instead of storing a second message or re-uploading. */
export function retryableTurn(messages: MessageRow[], job: JobState | null) {
  const last = messages[messages.length - 1];
  if (last?.role !== "user" || last.metadata?.request_version !== 1) return null;
  if (job && ACTIVE_JOB_STATUSES.includes(job.status)) return null;
  if (last.metadata.clarification_message_id) {
    const pause = [...messages].reverse().find(m => m.kind === "clarification" && m.job_id === job?.id && m.role === "assistant");
    if (outOfScopeReply(pause, last.content, last.attachments?.length ?? 0)) return null;
    return job?.status === AWAITING_USER && last.metadata.job_id === job.id ? last : null;
  }
  return job?.trigger_message_id === last.id || job?.status === AWAITING_USER ? null : last;
}

export function ResearchConversationPanel() {
  const { conversationId } = useParams<{ conversationId?: string }>();
  const navigate = useNavigate();
  const { currentProject, loading: projectsLoading } = useProjects();
  const credits = useCredits();

  const [conversation, setConversation] = useState<ConversationRow | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [job, setJob] = useState<JobState | null>(null);
  const [sending, setSending] = useState(false);
  const [settling, setSettling] = useState(false);
  const [retry, setRetry] = useState<MessageRow | null>(null);
  const sendRef = useRef(false);
  const [loadingConv, setLoadingConv] = useState(false);
  const [composerKey, setComposerKey] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [insufficient, setInsufficient] = useState<{ open: boolean; required: number; remaining: number }>({ open: false, required: CREDIT_COSTS.research, remaining: 0 });

  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const seenLastIdRef = useRef<string | null>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const pollRef = useRef<number | null>(null);
  const convIdRef = useRef<string | null>(null);

  const stopPoll = () => {
    if (pollRef.current) window.clearInterval(pollRef.current);
    pollRef.current = null;
  };
  useEffect(() => () => { stopPoll(); convIdRef.current = null; }, []);

  const scrollToBottom = (force = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (force || atBottomRef.current) {
      requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
    }
  };

  const isActive = !!job && ACTIVE_JOB_STATUSES.includes(job.status);
  const awaitingReply = !!job && job.status === AWAITING_USER;

  /** Reload messages until the job's assistant reply appears (bounded). */
  const settle = useCallback(async (cid: string, j: JobState) => {
    const timedOut = j.status === "timed_out";
    setSettling(true);
    try {
      for (let i = 0; i < 6; i++) {
        if (convIdRef.current !== cid) return;
        // A timed-out job is terminal. Restore its safe notice once even if
        // the reaper completed without linking a message.
        if ((timedOut && !j.response_message_id) ||
            (i === 4 && [AWAITING_USER, "done", "error"].includes(j.status))) {
          // This endpoint only replays a persisted result, never a paid run.
          await restoreAssistantMessage(j.id);
        }
        const { messages: msgs } = await loadConversation(cid);
        if (convIdRef.current !== cid) return;
        setMessages(msgs);
        if (replyLanded(msgs, j)) { setNotice(null); setRetry(null); return; }
        if (timedOut) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (convIdRef.current === cid) setNotice(researchFailureNotice(j) ?? (j.status === "done" || j.status === AWAITING_USER
        ? "התשובה טרם הופיעה בשיחה. אפשר לרענן את הדף בלי לשלוח שוב."
        : "הפעולה לא הושלמה. כדאי לבדוק את מצב השיחה לפני שליחה נוספת."));
    } catch {
      if (convIdRef.current === cid) setNotice(researchFailureNotice(j) ?? "לא הצלחנו לטעון את התשובה. נסו לרענן את השיחה.");
    } finally {
      if (convIdRef.current === cid) setSettling(false);
    }
  }, []);

  const poll = useCallback((cid: string, jobId: string) => {
    stopPoll();
    let busy = false;
    let misses = 0;
    const timer = window.setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const j = await fetchJobState(jobId).catch(() => null);
        if (convIdRef.current !== cid || pollRef.current !== timer) return;
        if (!j) {
          if (++misses === 3) setNotice("החיבור נקטע. מנסים להתחבר מחדש בלי להפעיל שוב את המשימה.");
          return;
        }
        misses = 0;
        setNotice(null);
        setJob(j);
        if (!ACTIVE_JOB_STATUSES.includes(j.status)) {
          stopPoll();
          await settle(cid, j);
          void credits.refresh();
          if (convIdRef.current === cid) setTimeout(() => composerRef.current?.focus({ preventScroll: true }), 0);
        }
      } finally {
        busy = false;
      }
    }, POLL_MS);
    pollRef.current = timer;
  }, [settle, credits]);

  // Switching project leaves the open conversation behind: start a fresh chat.
  const projectRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    // A deep link can resolve before the initial project list.
    // Record the first settled project as the baseline, including null.
    if (projectsLoading) return;
    const pid = currentProject?.id ?? null;
    if (projectRef.current === undefined) { projectRef.current = pid; return; }
    if (projectRef.current === pid) return;
    projectRef.current = pid;
    if (conversationId) navigate("/app");
  }, [projectsLoading, currentProject?.id, conversationId, navigate]);

  // Load the conversation named in the URL (refresh, deep link, sidebar).
  useEffect(() => {
    if (convIdRef.current === conversationId) return; // newly created locally
    // Keep the current draft through a newly created chat's first upload.
    setComposerKey(k => k + 1);
    setSettling(false);
    setRetry(null);
    setLoadingConv(false);
    if (!conversationId) {
      stopPoll();
      convIdRef.current = null;
      setConversation(null);
      setMessages([]);
      setJob(null);
      setNotice(null);
      return;
    }
    convIdRef.current = conversationId;
    stopPoll();
    setNotice(null);
    setConversation(null);
    setMessages([]);
    setJob(null);
    setLoadingConv(true);
    (async () => {
      const { conversation: c, messages: msgs, latestJob } = await loadConversation(conversationId);
      if (convIdRef.current !== conversationId) return;
      setLoadingConv(false);
      if (!c) { navigate("/app", { replace: true }); return; }
      setConversation(c);
      setMessages(msgs);
      setJob(latestJob);
      // History load: never treat already-present answers as "new".
      seenLastIdRef.current = msgs.length ? msgs[msgs.length - 1].id : null;
      atBottomRef.current = true;
      scrollToBottom(true);
      trackConversationEvent("conversation_resumed", { conversation_id: c.id, conversation_messages_count: msgs.length });
      if (latestJob && ACTIVE_JOB_STATUSES.includes(latestJob.status)) poll(c.id, latestJob.id);
      else if (retryableTurn(msgs, latestJob)) {
        setRetry(retryableTurn(msgs, latestJob));
        setNotice("ההודעה נשמרה. אפשר לנסות לשלוח אותה שוב.");
      }
      else if (latestJob && !replyLanded(msgs, latestJob) && (!latestJob.response_message_id || researchFailureNotice(latestJob))) {
        void settle(c.id, latestJob);
      }
    })().catch(() => {
      if (convIdRef.current !== conversationId) return;
      setLoadingConv(false);
      setNotice("לא הצלחנו לטעון את השיחה. בדקו את החיבור ורעננו את הדף.");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  useEffect(() => {
    const last = messages.length ? messages[messages.length - 1] : null;
    const action = decideAutoScroll({ seenLastId: seenLastIdRef.current, last, atBottom: atBottomRef.current });
    if (last) seenLastIdRef.current = last.id;
    if (action === "answer_start") {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${last!.id}"]`);
      if (el) {
        requestAnimationFrame(() => el.scrollIntoView({ block: "start" }));
        atBottomRef.current = false; // don't yank to the footer afterwards
        return;
      }
    }
    if (action !== "none") scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, isActive]);

  const handleSend = async (text: string, files: File[], replay?: MessageRow): Promise<boolean> => {
    if (!text && !files.length && !replay) return false;
    if (isActive || sending || sendRef.current || settling || loadingConv || (conversationId && !conversation)) return false;
    if (replay && replay.conversation_id !== conversation?.id) return false;
    const replying = awaitingReply && !!job;
    const clarification = replying
      ? [...messages].reverse().find((m) => m.role === "assistant" && m.kind === "clarification" && m.job_id === job.id)
      : null;
    if (replying && !clarification) return false;
    // Reject an unsupported change before uploading or saving a reply.
    if (outOfScopeReply(clarification, replay?.content ?? text, replay?.attachments?.length ?? files.length)) {
      setRetry(null);
      setNotice("בפיילוט אפשר להשיב להבהרה בטקסט בלבד. לבדיקת קבצים או לשינוי הרשאות החיפוש יש לפתוח שיחה חדשה.");
      return false;
    }
    const serverPauseId = typeof clarification?.metadata?.clarification_id === "string"
      ? clarification.metadata.clarification_id : null;
    const pauseId = serverPauseId ?? clarification?.id ?? "";
    if (replay && replying && (replay.metadata?.job_id !== job.id || replay.metadata?.clarification_message_id !== pauseId)) return false;
    sendRef.current = true;
    setSending(true);
    setNotice(null);
    let saved = replay;
    let cid = convIdRef.current;
    try {
      let conv = conversation;
      if (!conv) {
        conv = await createConversation(currentProject?.id ?? null);
        if (cid !== convIdRef.current) return false;
        cid = conv.id;
        convIdRef.current = conv.id;
        setConversation(conv);
        navigate(`/app/chat/${conv.id}`, { replace: !conversationId });
      }
      const attachments = replay ? (replay.attachments ?? []).filter((file): file is Attachment =>
        !!file.storage_path && !!file.mime_type && typeof file.size === "number")
        : await uploadChatFiles(files);
      if (replay && (replay.attachments?.length ?? 0) !== attachments.length) {
        throw new Error("פרטי הקובץ חסרים. יש לצרף אותו מחדש.");
      }
      if (cid !== convIdRef.current) return false;
      const content = replay?.content ?? (text || "מצורף קובץ");
      const msg = replay ?? await sendUserMessage(conv, content, attachments,
        replying ? { job_id: job.id, clarification_message_id: pauseId } : undefined);
      saved = msg;
      if (cid !== convIdRef.current) return true;
      setRetry(null);
      if (!conv.title) setConversation({ ...conv, title: content.slice(0, 60) });
      if (!replay) setMessages((prev) => [...prev, msg]);
      atBottomRef.current = true;
      scrollToBottom(true);
      const turnIndex = messages.filter((m) => m.role === "user").length + (replay ? 0 : 1);
      if (replying && job) {
        const { errorInfo } = await resumeClarification(job.id, msg, serverPauseId, attachments);
        if (cid !== convIdRef.current) return true;
        if (errorInfo) {
          // A lost acknowledgement may follow a successful resume.
          const latest = await fetchJobState(job.id);
          if (cid !== convIdRef.current) return true;
          if (!latest || latest.status === AWAITING_USER) {
            const fresh = await loadConversation(conv.id);
            if (cid !== convIdRef.current) return true;
            if (latest && replyLanded(fresh.messages, latest)) {
              setMessages(fresh.messages);
              return true;
            }
            setNotice(errorInfo.message || "שליחת ההבהרה נכשלה.");
            setRetry(errorInfo.code === "d4_chat_reply_outside_scope" ? null : msg);
            return true;
          }
        }
        trackConversationEvent("clarification_answered", { conversation_id: conv.id, job_id: job.id, message_id: msg.id, conversation_turn_index: turnIndex });
        setJob({ ...job, status: "running", progress_label_he: "ממשיך בבדיקה" });
        poll(conv.id, job.id);
        return true;
      }

      const { jobId, errorInfo } = await startResearchForMessage({
        conversationId: conv.id, message: msg, projectId: conv.project_id, attachments,
      });
      if (cid !== convIdRef.current) return true;
      if (errorInfo || !jobId) {
        setRetry(msg);
        if (errorInfo?.isInsufficientCredits) {
          void credits.refresh();
          const balance = Number(errorInfo.body?.remaining_included ?? 0) + Number(errorInfo.body?.remaining_topup ?? 0);
          setInsufficient({ open: true, required: errorInfo.required ?? CREDIT_COSTS.research, remaining: balance });
        }
        setNotice(errorInfo?.message || "ההודעה נשמרה. לא התקבל אישור על תחילת העבודה.");
        return true;
      }
      trackConversationEvent("turn_started", {
        conversation_id: conv.id, message_id: msg.id, job_id: jobId, trigger_message_id: msg.id,
        conversation_turn_index: turnIndex, conversation_messages_count: messages.length + (replay ? 0 : 1),
        project_id: conv.project_id,
      });
      setJob({ id: jobId, status: "running", progress_label_he: null, error: null, response_message_id: null, created_at: new Date().toISOString() });
      poll(conv.id, jobId);
      return true;
    } catch (e) {
      if (cid !== convIdRef.current) return !!saved;
      if (saved) {
        setRetry(saved);
        setNotice("ההודעה נשמרה. בדקו את החיבור ונסו שוב.");
        return true;
      }
      toast.error(e instanceof Error ? e.message : "שגיאה בשליחה");
      return false;
    } finally {
      sendRef.current = false;
      setSending(false);
    }
  };

  const lastMessage = messages[messages.length - 1];
  const failure = job?.status === "error" ? researchFailureNotice(job) : null;

  return (
    <div className="h-full flex flex-col" dir="rtl">
      <div className="md:hidden flex items-center justify-between pt-2">
        <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
          <SheetTrigger asChild>
            <Button variant="outline" size="sm" className="gap-1.5 text-xs">
              <MessageSquare className="w-3.5 h-3.5" />
              שיחות
            </Button>
          </SheetTrigger>
          <SheetContent side="right" className="p-0 w-72">
            <ResearchConversationSidebar
              projectId={currentProject?.id ?? null}
              onNavigate={() => setDrawerOpen(false)}
            />
          </SheetContent>
        </Sheet>
        {conversation?.title && (
          <span className="text-xs text-muted-foreground truncate max-w-[60%]">{conversation.title}</span>
        )}
      </div>
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="flex-1 overflow-y-auto py-4 px-1"
      >
        {loadingConv && messages.length === 0 && (
          <div className="flex justify-center py-10">
            <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          </div>
        )}

        {!loadingConv && !notice && messages.length === 0 && (
          <div className="flex flex-col items-center justify-center text-center py-10 px-4">
            <div className="mb-4"><ReLexLogo size={48} /></div>
            <h2 className="text-lg font-bold text-foreground mb-1">במה אפשר לעזור?</h2>
            <p className="text-sm text-muted-foreground max-w-md mb-5">
              שאלו שאלה משפטית, בקשו מקורות, צרפו פסק דין לסיכום או התחילו לעבוד על עבודה אקדמית — פשוט כתבו.
            </p>
            <div className="flex flex-col gap-2 w-full max-w-md">
              {EXAMPLES.map((ex) => (
                <button
                  key={ex}
                  onClick={() => composerRef.current?.setText(ex)}
                  className="rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground text-right hover:border-primary/40 hover:bg-muted/50 transition-colors"
                >
                  {ex}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} data-msg-id={m.id}>
            <ResearchChatMessage
              message={failure && m.role === "assistant" && m.job_id === job?.id && m.metadata?.failed === true
                ? { ...m, content: failure } : m}
              optionsEnabled={awaitingReply && !sending && !settling && m.id === lastMessage?.id}
              onOptionClick={(o) => composerRef.current?.submitOption(o)}
            />
          </div>
        ))}

        {isActive && (
          <div className="flex items-center gap-2.5 mb-4" aria-live="polite">
            <div className="w-8 h-8 rounded-full bg-muted flex-shrink-0 flex items-center justify-center">
              <ReLexLogo size={16} showText={false} />
            </div>
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <span className="w-2 h-2 rounded-full bg-primary animate-pulse" />
              {job?.progress_label_he ? `${job.progress_label_he}...` : "חושב..."}
            </div>
          </div>
        )}

        {notice && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive mb-4">
            {notice}
            {retry && !isActive && (
              <Button variant="outline" size="sm" className="mx-2" disabled={sending || settling}
                onClick={() => void handleSend("", [], retry)}>ניסיון חוזר</Button>
            )}
          </div>
        )}
      </div>

      <div className="pt-2 pb-3">
        <ConversationComposer
          ref={composerRef}
          key={composerKey}
          disabled={isActive || sending || settling || loadingConv || (!!conversationId && !conversation) || (awaitingReply && !messages.some(m => m.kind === "clarification" && m.job_id === job?.id))}
          sending={sending}
          placeholder={
            settling ? "טוען את התשובה..." : isActive ? "ReLex עובד על זה..." : awaitingReply ? "כתבו תשובה..." : messages.length ? "כתבו הודעה..." : "שאלו את ReLex..."
          }
          onSend={handleSend}
        />
        {isActive && (
          <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
            העבודה ממשיכה ברקע — אפשר לסגור את הדף ולחזור לשיחה מאוחר יותר.
          </p>
        )}
      </div>

      <InsufficientCreditsDialog
        open={insufficient.open}
        onOpenChange={(open) => setInsufficient((p) => ({ ...p, open }))}
        required={insufficient.required}
        remaining={insufficient.remaining}
      />
    </div>
  );
}

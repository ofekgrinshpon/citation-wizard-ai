/**
 * legal-research-v2 — agent context discipline.
 *
 * The research agent must reason from a compact rolling research state, not
 * from a verbatim transcript of everything it has ever done. Full evidence
 * always stays server-side in the evidence store; this module only decides
 * what the MODEL sees on the next turn.
 *
 * Nothing legal is dropped: every source read, its identity state, every
 * failed acquisition path and every recorded finding remain present in the
 * rolling state message. What gets summarized away are stale, repetitive tool
 * payloads that the state message already represents.
 */

import type { ChatMessage } from "../shared/model.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { AcquisitionLedger } from "../tools/acquisitionLedger.ts";
import type { Intake } from "../types.ts";
import { documentProgress } from "../evidence/documentTools.ts";
import { d7ReadHint } from "./d7Memory.ts";
import { QUOTE_LIMITS } from "../evidence/quotable.ts";
import { autonomousResearch, compactPilot, efficientD4 } from "./autonomy.ts";
import type { StopPolicy } from "./stopPolicy.ts";

export const CONTEXT = {
  /** Recent tool payloads keep all distinct content, including verbatim excerpts. */
  KEEP_RECENT_TOOL_MESSAGES: 4,
  DIGEST_CHARS: 240,
  ASSISTANT_TEXT_CHARS: 400,
  STATE_MARKER: "‏[מצב מחקר מרוכז]",
};

export interface CompactionResult {
  messages: ChatMessage[];
  compacted: number;
  chars_saved: number;
}

// Only inspect server-serialized tool results. Never interpret snippets, text
// inside documents, or the user's/assistant's words as a stored quotation.
function toolPayload(message: ChatMessage): Record<string, unknown> | undefined {
  if (message.role !== "tool" || !message.tool_call_id || !message.content?.includes('"quote_id"')) return;
  try {
    const data = JSON.parse(message.content);
    if (typeof data?.source_id === "string" && /^S\d+$/.test(data.source_id) &&
        JSON.stringify(data) === message.content) return data;
  } catch { /* A truncated response is never grounds for dropping text. */ }
}

// Fetch returns both windows[] and exact_source_text[].text. The latter is
// the citable version and carries IDs. A single nonidentical or reordered
// window keeps both arrays intact. Keep the full tool API and store unchanged.
function withoutDuplicateWindows(message: ChatMessage): string | undefined {
  if (!message.content?.includes('"windows"')) return;
  const data = toolPayload(message);
  if (!data || data.ok !== true) return;
  const { windows, exact_source_text: rows } = data;
  if (!Array.isArray(windows) || !windows.length || !Array.isArray(rows) ||
      windows.length !== rows.length || !windows.every((w, i) =>
        typeof w === "string" && rows[i]?.text === w &&
        typeof rows[i].quote_id === "string" && /^S\d+-q\d+$/.test(rows[i].quote_id) &&
        rows[i].quote_id.startsWith(data.source_id + "-q"))) return;
  delete data.windows;
  return JSON.stringify(data);
}

// Recompute after each compaction/resume. A tool digest cannot substitute
// for a literal. Require the same source, quote ID and entire stored text.
function visibleQuotes(messages: readonly ChatMessage[], store: EvidenceStore, keepLatestTurn: boolean): Set<string> {
  const visible = new Set<string>();
  let remaining = keepLatestTurn ? messages.length : CONTEXT.KEEP_RECENT_TOOL_MESSAGES;
  for (let i = messages.length - 1; i >= 0 && remaining; i--) {
    if (messages[i].role !== "tool") continue;
    remaining--;
    const data = toolPayload(messages[i]);
    if (!data || data.error || data.ok === false) continue;
    const check = (id: unknown, text: string) => {
      if (typeof id !== "string") return;
      const q = store.quote(id);
      if (q && q.quote_id === id && q.source_id === data.source_id && q.text === text) visible.add(id);
    };
    if (data.ok === true && Array.isArray(data.exact_source_text)) {
      for (const row of data.exact_source_text) check(row?.quote_id, row?.text);
    }
    if (data.private_data !== true) continue;
    for (const rows of [data.units, data.hits]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (typeof row?.text !== "string") continue;
        check(row.quote_id, row.text);
        if (!Array.isArray(row.quote_windows) || !Number.isSafeInteger(row.offset) || row.offset < 0) continue;
        for (const span of row.quote_windows) {
          if (!Number.isSafeInteger(span?.offset) || !Number.isSafeInteger(span.end)) continue;
          const lo = span.offset - row.offset, hi = span.end - row.offset;
          if (0 <= lo && lo < hi && hi <= row.text.length) check(span.quote_id, row.text.slice(lo, hi));
        }
      }
    }
  }
  return visible;
}

/**
 * Replace stale tool payloads with their one-line digest and trim long
 * assistant monologues. Message structure (assistant tool_calls ↔ tool
 * results) is preserved so the transport stays valid.
 */
export function compactAgentMessages(messages: ChatMessage[], keepLatestTurn = false): CompactionResult {
  const toolPositions = messages
    .map((m, i) => (m.role === "tool" ? i : -1))
    .filter((i) => i >= 0);
  const keep = new Set(toolPositions.slice(-CONTEXT.KEEP_RECENT_TOOL_MESSAGES));
  if (keepLatestTurn) {
    // A mixed pilot batch may be longer than the usual four responses. Every
    // result must be shown once before a digest can replace it.
    for (let i = messages.length - 1; i >= 0 && messages[i].role !== "assistant"; i--) {
      if (messages[i].role === "tool") keep.add(i);
    }
  }

  let compacted = 0;
  let chars_saved = 0;
  const out = messages.map((m, i) => {
    if (keep.has(i)) {
      const content = withoutDuplicateWindows(m);
      if (content) {
        compacted++;
        chars_saved += m.content.length - content.length;
        return { ...m, content };
      }
    }
    if (m.role === "tool" && !keep.has(i) && (m.content?.length ?? 0) > CONTEXT.DIGEST_CHARS) {
      const digest = (m.digest ?? m.content).slice(0, CONTEXT.DIGEST_CHARS);
      compacted += 1;
      chars_saved += m.content.length - digest.length;
      return { ...m, content: digest };
    }
    if (
      m.role === "assistant" && !keep.has(i + 1) &&
      (m.content?.length ?? 0) > CONTEXT.ASSISTANT_TEXT_CHARS
    ) {
      chars_saved += m.content.length - CONTEXT.ASSISTANT_TEXT_CHARS;
      return { ...m, content: `${m.content.slice(0, CONTEXT.ASSISTANT_TEXT_CHARS)} …` };
    }
    return m;
  });
  return { messages: out, compacted, chars_saved };
}

/** Keep at most one rolling-state message in the conversation. */
export function dropPriorStateMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => !(m.role === "user" && m.content?.startsWith(CONTEXT.STATE_MARKER)));
}

/**
 * The single message that carries everything the agent needs for its next
 * decision: what was read, what failed, what is left, and what it was asked
 * to produce.
 */
export function buildResearchStateMessage(input: {
  intake: Intake;
  store: EvidenceStore;
  ledger: AcquisitionLedger;
  policy: StopPolicy;
  directive?: string;
  /** Includes the current tool turn but excludes the last correction submission. */
  correctionResearchTurns?: number;
  /** Post-compaction messages that will actually accompany this state. */
  visibleMessages?: readonly ChatMessage[];
  onSavings?: (chars: number) => void;
  /** Private compact pilots. The catalog sees exactly the messages sent with this state. */
  d5Catalog?: (store: EvidenceStore, visible: ReadonlySet<string>) => string;
}): string {
  const { intake, store, ledger, policy } = input;
  const memory = intake.research_variant === "d7" && autonomousResearch(intake);
  const sources = store.all().map((s) => {
    const state = s.fetch_status === "ok" && s.is_actual_document
      ? (s.origin === "user_document" ? "נטען, הכיסוי מפורט בנפרד" : "נקרא")
      : `לא שמיש (${s.not_document_reason ?? s.fetch_error ?? "?"})`;
    const ids = [
      s.identity_fields.dockets.slice(0, 2).join(","),
      s.identity_fields.statutes.slice(0, 2).join(","),
    ].filter(Boolean).join(" | ");
    const hint = memory && s.is_actual_document && s.fetch_status === "ok" &&
        !s.user_document && s.origin !== "user_document" ? d7ReadHint(ledger.readState(s.source_id)) : "";
    if (memory) return [s.source_id, state, s.title.slice(0, 90), ids, s.text_length + " תווים", hint].filter(Boolean).join(" | ");
    return `${s.source_id} | ${state} | ${s.title.slice(0, 90)}${ids ? ` | זיהוי: ${ids}` : ""} | ${s.text_length} תווים`;
  });

  const authorities = ledger.all().map((row) => {
    if (row.acquired_source_id) {
      return `${row.authority_key}: גוף קריא כבר קיים (${row.acquired_source_id}) — עבוד ממנו.`;
    }
    const failures = row.attempts.slice(-3).map((a) => `${hostOfUrl(a.url)} → ${a.reason}`).join("; ");
    return `${row.authority_key}: טרם הושג. נתיבים שנכשלו: ${failures || "(אין)"}`;
  });

  // Acquisition targets the agent itself opened and has not obtained. Only
  // CONCRETE untried candidates are listed (search / portal entries can never
  // yield a body), so the option survives context compaction and resume.
  // Informational only: no target has to be pursued.
  const openTargets = ledger.unresolvedTargets()
    .filter((t) => !t.exhausted)
    .map((t) => ({ t, untried: ledger.concreteUntried(t.authority_key) }))
    .filter((x) => x.untried.length > 0)
    .map(({ t, untried }) => {
      const list = untried.slice(0, 4)
        .map((c) =>
          `${c.result_id ?? "?"}${c.local_document_id ? " (קורפוס מקומי)" : ""}${
            c.url ? ` ${hostOfUrl(c.url)}` : ""
          }`
        )
        .join(", ");
      return `${t.authority_key}${t.label ? ` — ${t.label.slice(0, 60)}` : ""}: מועמדים קונקרטיים שטרם נוסו: ${list} (ניתן: acquire_authority({authority_key:"${t.authority_key}"}))`;
    });


  const autonomous = autonomousResearch(intake);
  const researchTurns = autonomous && input.correctionResearchTurns !== undefined
    ? Math.min(policy.researchStepsLeft, Math.max(0, input.correctionResearchTurns)) : policy.researchStepsLeft;
  const budgets = `תקציב שנותר: צעדי מחקר ${researchTurns}, search ${
    Math.max(0, intake.budgets.max_search_calls - policy.totalSearchCalls)
  }, fetch ${Math.max(0, intake.budgets.max_fetch_calls - policy.fetch_calls)}, lookup ${
    Math.max(0, intake.budgets.max_lookup_calls - policy.lookup_calls)
  }.`;

  const lean = autonomous && efficientD4(intake);
  // Only elide the reminder when the entire original question is already visible.
  const hasQuestion = lean && input.visibleMessages?.some(m =>
    m.role === "user" && m.content.startsWith(`שאלת המשתמש:\n${intake.question}`));
  const progress = documentProgress(intake);
  const parts = [
    CONTEXT.STATE_MARKER,
    ...(progress ? ["התקדמות הקריאה במסמכים באמצעות read_range", progress] : []),
    ...(hasQuestion ? [] : [`שאלה: ${intake.normalized_question.slice(0, 400)}`]),
    `מקורות בריצה זו (הטקסט הזמין שמור בצד השרת, ייתכן חילוץ חלקי):\n${
      sources.join("\n") || "(טרם נקראו מסמכים)"
    }`,
  ];
  // Literal excerpts already served this run. Old tool payloads are compacted
  // away, so without this block the agent would have no verbatim text left to
  // quote from and would reconstruct spans from memory — which the verifier
  // rejects. Full bodies still never enter the conversation.
  const pins = new Set(autonomous ? store.pinnedQuoteIds() : []);
  if (pins.size) parts.push("קטעים שבחרת לשמור בהקשר — " + [...pins].join(", "));
  const active = intake.agent_direct_provider?.provider === "anthropic" ? undefined : input.visibleMessages;
  const d5 = lean && compactPilot(intake) ? input.d5Catalog : undefined;
  const visible = active ? visibleQuotes(active, store, !!d5) : new Set<string>();
  if (d5) {
    const catalog = d5(store, visible);
    if (catalog) parts.push(catalog);
  } else {
    const allQuotes = store.servedQuotes();
    // Use the same number of slots. The agent may replace the oldest slots
    // with selected excerpts without duplicating them in the fresh tail.
    const quotes = pins.size ? [
      ...allQuotes.filter(q => pins.has(q.quote_id)),
      ...allQuotes.filter(q => !pins.has(q.quote_id)).slice(pins.size - QUOTE_LIMITS.STATE_QUOTES),
    ] : allQuotes.slice(-QUOTE_LIMITS.STATE_QUOTES);
    const literals = new Set(quotes.map(q => q.quote_id));
    let saved = 0;
    if (quotes.length) {
      parts.push(
        `קטעים מילוליים שכבר הוגשו לך (העתק מהם מילה במילה ב-quoted_span; אין לנסח מחדש):\n${
          quotes
            .map((q) => {
              const text = q.text.slice(0, QUOTE_LIMITS.STATE_CHARS);
              const key = `[${q.quote_id}] ${q.source_id}${q.issue ? ` — ${q.issue}` : ""}`;
              const original = `${key}:\n${text}`;
              if (!visible.has(q.quote_id)) return original;
              const pointer = `${key} (הטקסט בתוצאת הכלי)`;
              saved += original.length - pointer.length;
              return pointer;
            })
            .join("\n\n")
        }`,
      );
    }
    // Durable quote catalog (durable_quote_references_v1): every id, with a
    // preview unless the literal is already in this request. Any of them can be
    // cited in the memo as {source_id, quote_id} — no verbatim text needed.
    // Keep old previews and the full pin set. The newest literal rows above
    // already carry id + source + issue, so no second index entry is necessary.
    const catalog = allQuotes.slice(-QUOTE_LIMITS.CATALOG_MAX).filter(q => !lean || !literals.has(q.quote_id));
    if (catalog.length) {
      const bySource = new Map<string, string[]>();
      for (const q of catalog) {
        const preview = ` | "${q.text.slice(0, QUOTE_LIMITS.CATALOG_PREVIEW_CHARS)}…"`;
        const duplicate = active && (literals.has(q.quote_id) || visible.has(q.quote_id));
        const line = `${q.quote_id}${q.issue ? ` | ${q.issue.slice(0, 60)}` : ""}${duplicate ? "" : preview}`;
        if (duplicate) saved += preview.length;
        const list = bySource.get(q.source_id) ?? [];
        list.push(line);
        bySource.set(q.source_id, list);
      }
      parts.push(
        `קטעים מילוליים שמורים הזמינים לשימוש בתזכיר (הטקסט המלא שמור בצד השרת). ניתן לבסס טענה עליהם בלי לשלוח טקסט מילולי, באמצעות evidence: {source_id, quote_id, reason}:\n${
          [...bySource.entries()]
            .map(([sid, lines]) => `${sid}:\n${lines.map((l) => `  - ${l}`).join("\n")}`)
            .join("\n")
        }`,
      );
    }

    if (saved > 0) input.onSavings?.(saved);
  }
  if (authorities.length) parts.push(`מצב הבאת אסמכתאות:\n${authorities.join("\n")}`);
  if (openTargets.length) {
    parts.push(
      `יעדי השגה פתוחים (מידע בלבד — אין חובה להשיגם; אפשר acquire_authority({authority_key}), fetch({result_id}), חיפוש נתיב אחר עם for_authority, או ויתור ב-lookup_authority עם drop:true):\n${
        openTargets.join("\n")
      }`,
    );
  }

  parts.push(intake.task_plan?.search_scope === "corpus"
    ? `מחקר במאגר המקומי בלבד. צעדים שנותרו: ${policy.researchStepsLeft}, חיפושי corpus: ${Math.max(0, intake.budgets.max_search_calls - policy.totalSearchCalls)}, קריאות מקומיות: ${Math.max(0, intake.budgets.max_fetch_calls - policy.fetch_calls)}.`
    : intake.task_plan?.external_search === false ? `צעדי עבודה שנותרו: ${policy.researchStepsLeft}. השתמש בכלי המסמך בלבד.` : budgets);
  if (memory) {
    parts.push("יתרת raw_web_search " + Math.max(0, policy.rawSearchBudget - policy.raw_search_calls) +
      (researchTurns ? " | צעדי המחקר כוללים את התור הנוכחי. מועד ההגשה לבחירתך." : " | כעת הגשה בלבד."));
  } else if (autonomous) {
    parts.push(`יתרת raw_web_search היא ${Math.max(0, policy.rawSearchBudget - policy.raw_search_calls)}. ` +
      (researchTurns === 0 ? "נותרה הגשה או אישור בלבד." :
        "יתרת תורי המחקר כוללת את התור הנוכחי. אפשר להגיש כשיש מענה מבוסס או למצות את היתרה לפי הצורך."));
  } else if (input.directive) parts.push(input.directive);
  return parts.join("\n\n");
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 40);
  }
}

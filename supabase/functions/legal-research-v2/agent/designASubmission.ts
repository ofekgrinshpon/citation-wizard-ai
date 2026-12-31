// Private Design A only. Expand references before the ordinary memo, quote,
// temporal and support checks. No model call, source acquisition or editing.
import { AGENT_ANSWER_LIMITS as LIMIT } from "../drafting/draft.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { ToolSpec } from "../shared/model.ts";
import type { MemoEvidence } from "../types.ts";
import { anchored } from "../verification/d5Applications.ts";

export const DESIGN_A_WRITING_GUIDANCE = `כתוב את התשובה פעם אחת ב־answer_blocks עם מראי מקום גלויים. הביקורת תבדוק עותק בלבד.
לכל כלל צרף בפסקה bindings עם quote_ids מהקטלוג או spans עם source_id ו־quoted_span מדויק ורצוף מגוף המקור שקראת. אם כל הפסקה היא כלל יחיד, הטקסט שלה ישמש כטענה. כשיש כמה כללים או יישום, כתוב לכל כלל proposition מלא עם תנאיו וסייגיו. סמן current_state_claim לדין עדכני. לשימוש חוזר תן לכלל claim_id והפנה אליו מפסקה אחרת ב־claim_ids.
סמן יישום ב־purpose=analysis, קשר לכללים וצרף ב־question_excerpts קטעים מדויקים וייחודיים מהשאלה לעובדות הנתונות. נמק את ההסקה וסייג הנחות. ציין במפורש מה חסר ואיך זה משפיע על התוצאה, פרט ב־unresolved_questions וסמן research_complete=false כשנותר פער מהותי.`;

export function designASubmissionSpec(): ToolSpec {
  const strings = { type: "array", items: { type: "string" } };
  const binding = {
    type: "object", additionalProperties: false, description: "נדרש לפחות קטע אחד ב־quote_ids או ב־spans.",
    properties: {
      quote_ids: { ...strings, minItems: 1, description: "מזהי קטעים שכבר נקראו, כמו S2-q5" },
      spans: { type: "array", minItems: 1, items: {
        type: "object", additionalProperties: false, required: ["source_id", "quoted_span"],
        properties: { source_id: { type: "string" }, quoted_span: { type: "string" } },
      } },
      claim_id: { type: "string" }, proposition: { type: "string" },
      current_state_claim: { type: "boolean" }, importance: { type: "string", enum: ["core", "supporting"] },
    },
  };
  const block = {
    type: "object", additionalProperties: false, required: ["type", "text"],
    properties: {
      type: { type: "string", enum: ["heading", "paragraph", "list_item"] },
      text: { type: "string", maxLength: LIMIT.MAX_BLOCK_CHARS },
      purpose: { type: "string", enum: ["statement", "analysis", "proposal"] },
      bindings: { type: "array", items: binding, maxItems: LIMIT.MAX_CLAIM_REFS },
      claim_ids: { ...strings, maxItems: LIMIT.MAX_CLAIM_REFS },
      question_excerpts: { type: "array", minItems: 1, maxItems: 4,
        items: { type: "string", minLength: 5, maxLength: 280 } },
    },
  };
  return {
    name: "submit_research_memo", description: "הגשת התשובה הסופית עם קישור כל כלל לראיות בפסקה שלו.",
    parameters: {
      type: "object", additionalProperties: false,
      required: ["issue_summary", "answer_blocks", "research_complete", "unresolved_questions"],
      properties: {
        issue_summary: { type: "string" }, research_complete: { type: "boolean" },
        unresolved_questions: strings,
        answer_blocks: { type: "array", minItems: 1, maxItems: LIMIT.MAX_BLOCKS, items: block },
      },
    },
  };
}

type Row = Record<string, unknown>;
const row = (value: unknown, allowed: string[]): value is Row =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k));
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const id = (value: unknown): value is string => text(value) && value.trim() === value;
const ids = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(id) && new Set(value).size === value.length;
const flagsValid = (c: Row) =>
  (c.importance === undefined || c.importance === "core" || c.importance === "supporting") &&
  (c.current_state_claim === undefined || typeof c.current_state_claim === "boolean");

function publicSource(store: EvidenceStore, key: unknown): key is string {
  if (!id(key) || !/^S[1-9]\d*$/.test(key)) return false;
  const s = store.get(key);
  return s?.source_id === key && s.fetch_status === "ok" && s.is_actual_document &&
    !s.user_document && s.origin !== "user_document";
}

function publicQuote(store: EvidenceStore, handle: string) {
  const match = /^(S[1-9]\d*)-q[1-9]\d*$/.exec(handle);
  if (!match) return;
  const quote = store.quote(handle);
  if (quote?.quote_id === handle && quote.source_id === match[1] && text(quote.text) &&
      publicSource(store, match[1])) return quote;
}

// A full-form submission can still provide exact spans. Reject a contradictory
// pair before the regular resolver could silently prefer one representation.
function legacyEvidence(value: unknown, store: EvidenceStore) {
  if (!row(value, ["source_id", "quote_id", "quoted_span", "reason", "locator"]) || !publicSource(store, value.source_id) ||
      (value.reason !== undefined && typeof value.reason !== "string") ||
      (value.locator !== undefined && typeof value.locator !== "string")) return false;
  if (value.quote_id === undefined) return text(value.quoted_span);
  const q = id(value.quote_id) && publicQuote(store, value.quote_id);
  return !!q && q.source_id === value.source_id &&
    (value.quoted_span === undefined || value.quoted_span === q.text);
}

/** All-or-nothing. A rejected binding must never turn into unreferenced prose.
 * Question excerpts are premises for the reviewer, never source evidence. */
export function expandDesignASubmission(raw: unknown, store: EvidenceStore, question: string): Row | null {
  if (!row(raw, ["issue_summary", "answer_blocks", "claims", "research_complete", "unresolved_questions"]) ||
      typeof raw.issue_summary !== "string" || typeof raw.research_complete !== "boolean" ||
      !Array.isArray(raw.unresolved_questions) || !raw.unresolved_questions.every(text) ||
      !Array.isArray(raw.answer_blocks) || !raw.answer_blocks.length || raw.answer_blocks.length > LIMIT.MAX_BLOCKS) return null;

  const claims: Row[] = [];
  const known = new Set<string>();
  if (raw.claims !== undefined) {
    if (!Array.isArray(raw.claims)) return null;
    for (const c of raw.claims) {
      if (!row(c, ["claim_id", "proposition", "importance", "current_state_claim", "evidence"]) ||
          !id(c.claim_id) || known.has(c.claim_id) || !text(c.proposition) || !flagsValid(c) ||
          !Array.isArray(c.evidence) || !c.evidence.length || !c.evidence.every(e => legacyEvidence(e, store))) return null;
      known.add(c.claim_id);
      claims.push(c);
    }
  }

  const blocks: Array<Row & { claim_ids: string[] }> = [];
  for (const [i, b] of raw.answer_blocks.entries()) {
    if (!row(b, ["type", "text", "purpose", "bindings", "claim_ids", "question_excerpts", "source_ids"]) ||
        (b.type !== "heading" && b.type !== "paragraph" && b.type !== "list_item") ||
        !text(b.text) || b.text.length > LIMIT.MAX_BLOCK_CHARS ||
        (b.purpose !== undefined && b.purpose !== "statement" && b.purpose !== "analysis" && b.purpose !== "proposal") ||
        (b.source_ids !== undefined && (!ids(b.source_ids) || b.source_ids.length > LIMIT.MAX_CLAIM_REFS))) return null;
    const { bindings = [], claim_ids = [], question_excerpts: facts, ...block } = b;
    if (!Array.isArray(bindings) || !ids(claim_ids) || bindings.length + claim_ids.length > LIMIT.MAX_CLAIM_REFS ||
        (facts !== undefined && (!Array.isArray(facts) || !facts.length || facts.length > 4 ||
          !facts.every(f => anchored(question, f)) || new Set(facts).size !== facts.length))) return null;
    const links = [...claim_ids];
    const inference = b.purpose === "analysis" || b.purpose === "proposal";
    const whole = !inference && !facts && bindings.length === 1 && !links.length;
    for (const [j, binding] of bindings.entries()) {
      if (!row(binding, ["claim_id", "quote_ids", "spans", "proposition", "importance", "current_state_claim"]) ||
          !flagsValid(binding)) return null;
      const { claim_id = `B${i + 1}.${j + 1}`, quote_ids = [], spans = [],
        proposition = whole ? b.text : undefined, ...flags } = binding;
      if (!ids(quote_ids) || !Array.isArray(spans) || (!quote_ids.length && !spans.length)) return null;
      if (!id(claim_id) || known.has(claim_id) || links.includes(claim_id) || !text(proposition)) return null;
      const evidence: MemoEvidence[] = [];
      for (const quote_id of quote_ids) {
        const quote = publicQuote(store, quote_id);
        if (!quote) return null;
        evidence.push({ source_id: quote.source_id, quote_id, reason: "" });
      }
      for (const span of spans) {
        if (!row(span, ["source_id", "quoted_span"]) || !publicSource(store, span.source_id) ||
            !text(span.quoted_span)) return null;
        evidence.push({ source_id: span.source_id, quoted_span: span.quoted_span, reason: "" });
      }
      known.add(claim_id);
      links.push(claim_id);
      claims.push({ claim_id, proposition, importance: "core", ...flags, evidence });
    }
    if ((inference && !links.length) || (b.type === "heading" && (links.length || facts))) return null;
    if (b.type !== "heading" && !links.length && !facts &&
        (raw.research_complete || !raw.unresolved_questions.length)) return null;
    blocks.push({ ...block, claim_ids: links, ...(facts ? { question_excerpts: facts } : {}) });
  }
  if (blocks.every(b => b.type === "heading")) return null;
  // A conclusion can precede its legal basis. Resolve forward references last.
  if (blocks.some(b => b.claim_ids.some(k => !known.has(k)))) return null;
  return { ...raw, answer_blocks: blocks, claims };
}

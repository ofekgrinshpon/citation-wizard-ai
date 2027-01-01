// Private, D6-based experiment. "auto" is a request strategy, never a
// persisted billing scope. Delegation covers retrieval, not legal judgment.
import type { IndexStatus } from "../tools/designBCorpus.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { ToolSpec } from "../shared/model.ts";
import type { LookupCandidate, ResearchMemo } from "../types.ts";

export const DESIGN_B_GUIDANCE =
  "ב־search ברירת המחדל auto בודקת גם את המאגר. התאמה מדויקת יכולה לחסוך חיפוש חיצוני. " +
  "אפשר תמיד לבחור web לחיפוש חיצוני, official, academic או corpus למאגר בלבד. " +
  "במאגר אפשר לחפש מספר הליך או שם חוק עם שנת החקיקה וסעיף, גם סעיף קטן. אפשר להוסיף ״נכון ליום YYYY-MM-DD״ לאיתור נוסח שנבדק לתאריך. " +
  "שנת החוק אינה תאריך תחולה. שורות שסודרו מחדש מיועדות לאיתור בלבד. " +
  "לפרסום המקורי בלבד אפשר לחפש ״נוסח מקורי חוק ...״. אין להסיק ממנו לבדו מה בתוקף. " +
  "תוצאת איתור אינה ראיה. בדוק בגוף המקור את הזהות, התאריך, התחולה וההקשר. " +
  "ב־fetch אפשר לבקש כמה קטעים באותה קריאה, גם בפתיחה הראשונה. לדוגמה " +
  'passages:[{"locator":"סעיף 7"},{"query":"תחילה","occurrence":"last"},{"position":"end"}]. ' +
  "סוף הטקסט שחולץ עשוי להיות חלקי. קטע חסר אינו מוכיח היעדר הוראה. " +
  "בחר בעצמך אם להרחיב, להשוות גרסאות, לבקש מקור מנוגד או לסיים. צטט רק קטעים שהוצגו לך מהעותק שקראת.";

export function designBToolSpec(spec: ToolSpec): ToolSpec {
  if (spec.name !== "search" && spec.name !== "fetch") return spec;
  const properties = { ...spec.parameters.properties as Record<string, unknown> };
  if (spec.name === "search") {
    properties.scope = { type: "string", enum: ["auto", "web", "corpus", "official", "academic"] };
  } else {
    properties.passages = {
      type: "array", minItems: 1, maxItems: 3,
      description: "בכל פריט בחר אחד מבין query מדויק, locator (סעיף, פסקה או כותרת כגון דיון והכרעה) או position. אפשר לציין occurrence לחזרה.",
      items: {
        type: "object", additionalProperties: false,
        properties: {
          query: { type: "string", maxLength: 160 }, locator: { type: "string", maxLength: 160 },
          position: { type: "string", enum: ["start", "end"] },
          occurrence: { type: "string", enum: ["first", "last"] },
        },
      },
    };
  }
  return { ...spec, parameters: { ...spec.parameters, properties } };
}

export function designBLookupView(candidates: LookupCandidate[]) {
  return candidates.map(candidate => {
    const view = { ...candidate };
    delete view.local_document_id;
    delete view.local_body_sha256;
    delete view.corpus_stamp;
    return candidate.local_document_id ? { ...view, local_candidate: true } : view;
  });
}

// Literal spans are a legacy alternative to quote_id. A substring of a large
// indexed body is not evidence that the author saw it. The stored quote must
// belong to this run and this exact source. Content support is audited later.
export function hasUnseenCitation(memo: ResearchMemo | null, store: EvidenceStore): boolean {
  return !!memo?.claims.some(c => c.evidence?.some(e => {
    const source = store.get(e.source_id);
    if (!source?.is_actual_document || source.fetch_status !== "ok" ||
        source.origin === "user_document" || source.user_document) return true;
    if (e.quote_id) {
      const quote = store.quote(e.quote_id);
      return !quote || quote.source_id !== source.source_id || !source.extracted_text.includes(quote.text);
    }
    const span = e.quoted_span?.trim();
    return !span || !store.servedQuotes(source.source_id).some(q => q.text.includes(span));
  }));
}

export interface DesignBStats {
  /** Aggregate only. Never record the query, matched document or revision. */
  index_outcomes?: Partial<Record<IndexStatus, number>>;
  indexed_reads?: number;
  local_checks: number;
  local_only_hits: number;
  passage_requests: number;
  passages_with_quote: number;
  refused_citations: number;
}
export function noteIndexOutcome(stats: DesignBStats, outcome: IndexStatus | undefined) {
  if (!outcome) return;
  const counts = stats.index_outcomes ??= {};
  counts[outcome] = (counts[outcome] ?? 0) + 1;
}

export function newDesignBStats(): DesignBStats {
  return { local_checks: 0, local_only_hits: 0, passage_requests: 0, passages_with_quote: 0, refused_citations: 0 };
}

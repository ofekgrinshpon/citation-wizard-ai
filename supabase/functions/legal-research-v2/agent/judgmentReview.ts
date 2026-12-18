// Structural signals only. Neither recognizing a reasoning section nor
// retaining one of its excerpts makes that excerpt a verified holding.
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { judgmentIndex } from "../evidence/judgmentPassages.ts";
import type { ResearchMemo, VerifiedEvidencePack } from "../types.ts";

export function judgmentReview(store: EvidenceStore, memo: ResearchMemo | null,
  verified?: VerifiedEvidencePack, cited?: VerifiedEvidencePack) {
  const counts = { judgments: 0, reasoning_detected: 0, reasoning_retained: 0,
    reasoning_submitted: 0, reasoning_verified: 0, reasoning_cited: 0 };
  const opportunities: Array<{ source_id: string; quote_ids: string[]; reasoning_detected: boolean }> = [];
  for (const source of store.readable()) {
    if (source.user_document || source.origin === "user_document") continue;
    const index = judgmentIndex(source.extracted_text);
    if (!index.blocks.length) continue;
    counts.judgments++;
    const id = source.source_id;
    const reason = (span: string) => {
      const passage = index.forSpan(span);
      return passage?.role === "reasoning" && !passage.dissent;
    };
    const retained = store.servedQuotes(id).filter(q => reason(q.text));
    const submitted = memo?.claims.some(c => c.evidence.some(e =>
      e.source_id === id && e.quoted_span && reason(e.quoted_span)));
    const used = (pack?: VerifiedEvidencePack) => pack?.claims.some(c =>
      c.support_status === "supported" && c.sources.some(s =>
        s.source_id === id && s.support === "supports" && reason(s.verified_span)));
    if (index.hasReasoning) counts.reasoning_detected++;
    if (retained.length) counts.reasoning_retained++;
    if (submitted) counts.reasoning_submitted++;
    if (used(verified)) counts.reasoning_verified++;
    if (used(cited)) counts.reasoning_cited++;
    if (!submitted) opportunities.push({ source_id: id, quote_ids: retained.slice(-3).map(q => q.quote_id),
      reasoning_detected: index.hasReasoning });
  }
  // Hand off references only, never body text or additional fetch privileges.
  // The counters are per source at the current checkpoint. A quote may have
  // left the bounded catalog after it was served.
  return { counts, opportunities: opportunities.sort((a, b) =>
    b.quote_ids.length - a.quote_ids.length || Number(b.reasoning_detected) - Number(a.reasoning_detected)).slice(0, 4) };
}

export function judgmentReminder(store: EvidenceStore, memo: ResearchMemo | null, canRead: boolean) {
  const { opportunities } = judgmentReview(store, memo);
  if (!opportunities.length) return;
  return {
    candidates: opportunities,
    note: "אם דרושה הלכה, בדוק את הקטעים השמורים בנימוקים לפני אישור התזכיר. ודא דובר, מעמד, סייגים והתאמה לעובדות. הסיווג המבני אינו הכרעה." +
      (canRead ? " כשחסר קטע נסה קריאה ממוקדת באותו מקור. אם החילוץ חלקי בדוק אם אפשר לקרוא את ההמשך." : "") +
      " בהיעדר ביסוס ציין מה חסר ושמר את שאר המענה.",
  };
}

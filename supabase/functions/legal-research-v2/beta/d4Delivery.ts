import { buildOccurrenceFootnotes, toSuperscript, type CitationOccurrence } from "../../_shared/footnoteOccurrences.ts";
import type { GateResult } from "../drafting/draft.ts";
import { formatCitation } from "../drafting/render.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { isDiscoveryEndpointUrl } from "../shared/bibliographic.ts";
import { isSafeFetchUrl } from "../shared/urlSafety.ts";
import type { RenderedAnswer, ResearchMemo, VerifiedEvidencePack } from "../types.ts";
import { intactJointSupport } from "../verification/jointIntegrity.ts";
import { createSpanMatcher, normalizeForMatch } from "../verification/spanMatch.ts";
import { isTemporallySensitive } from "../verification/temporalValidity.ts";
import { uniqueById } from "../verification/uniqueById.ts";
import { checkBodyRead, checkIdentity, type ExpectedIdentity } from "../verification/verify.ts";
import type { FinalAnswerAudit } from "./finalAnswerAudit.ts";

interface DeliveryInput {
  memo: ResearchMemo;
  store: EvidenceStore;
  expected?: ExpectedIdentity;
  pack: VerifiedEvidencePack | null;
  gate: GateResult | null;
  coverage: FinalAnswerAudit | null;
  auditComplete: boolean;
}

interface Delivery extends RenderedAnswer {
  gaps: string[];
  completeness_status: "complete" | "partial" | "insufficient";
  research_complete: boolean;
}

function insufficient(): Delivery {
  return {
    answer_markdown: "לא ניתן היה להציג תשובה עם הפניות מבוססות למקורות. אפשר למקד את השאלה ולנסות שוב.",
    footnotes: [], cited_source_ids: [], invariant_errors: [],
    gaps: ["לא ניתן היה לקשר את נוסח התשובה למקורות שנקראו."],
    completeness_status: "insufficient", research_complete: false,
  };
}

// Author-supplied links, notes and internal IDs could be mistaken for citations
// created by the server, including after clipboard or Word export.
function unsafeMarkup(text: string): boolean {
  return /[⁰¹²³⁴⁵⁶⁷⁸⁹]|\[\s*(?:\^|\d+\s*\])|\]\s*\(|<\/?sup\b|https?:\/\/|\b[SCRQ]\d+(?:-q\d+)?\b/iu
    .test(text.replace(/\p{Cf}/gu, ""));
}

function publicDocument(url: string): boolean {
  if (!isSafeFetchUrl(url) || isDiscoveryEndpointUrl(url)) return false;
  const u = new URL(url);
  return !u.username && !u.password && !/\/storage\/v1\/object\/(?:sign|authenticated)\//i.test(u.pathname) &&
    ![...u.searchParams.keys()].some(k => /^(?:token|access_token|key|api_key|signature|sig|x-amz-.+|x-goog-.+)$/i.test(k));
}

// Use only the agent's original, already-resolved excerpts. No review output
// (including rejected pairs), model-supplied pinpoint or discovery snippet can
// create a reading note. A reading is not evidence of legal entailment.
function collectReadings({ memo, store, expected }: DeliveryInput) {
  const match = createSpanMatcher();
  const notes = new Map<string, CitationOccurrence>();
  const claims = uniqueById(memo.claims, c => c.claim_id);
  let incomplete = claims.size !== memo.claims.length;
  const referenced = new Set(memo.answer_blocks?.flatMap(b => b.type === "heading" ? [] : b.claim_ids));
  for (const c of claims.values()) {
    if (!referenced.has(c.claim_id)) { incomplete = true; continue; }
    if (!c.claim_id.trim() || !c.evidence.length) { incomplete = true; continue; }
    for (const e of c.evidence) {
      const source = store.get(e.source_id);
      if (!source || source.source_id !== e.source_id || source.user_document || source.origin === "user_document" ||
          !source.url || !publicDocument(source.url) || !checkBodyRead(source).ok ||
          (expected && !checkIdentity(source, expected).ok) || !e.quoted_span?.trim()) {
        incomplete = true;
        continue;
      }
      // Deleting all punctuation can make "1.5" match "15". Keep only exact
      // or presentation-normalized matches for an independent reading.
      const { status } = match(source.extracted_text, e.quoted_span);
      if (status !== "exact" && status !== "normalized") {
        incomplete = true;
        continue;
      }
      const title = formatCitation({ display_title: source.title });
      if (unsafeMarkup(title) || title === "מקור ללא כותרת") { incomplete = true; continue; }
      notes.set(source.source_id, {
        source_id: source.source_id, full_citation: "מקור שנקרא · " + title, url: source.url,
      });
    }
  }
  return { notes, incomplete };
}

// A positive verdict for narrowed, relinked or replacement prose cannot clear
// the warning for the original submission. This never changes the notes or text.
function fullySupported({ memo, pack, gate }: DeliveryInput, readings: Map<string, CitationOccurrence>): boolean {
  if (!pack || !gate || pack.unsupported_claims.length || gate.requires_repair.length ||
      gate.blocks.length !== memo.answer_blocks?.length || pack.claims.length !== memo.claims.length) return false;
  const verified = uniqueById(pack.claims, c => c.claim_id);
  if (!memo.claims.every(c => {
    const v = verified.get(c.claim_id);
    return v && c.proposition === v.proposition && v.support_status === "supported" &&
      v.temporal_status !== "contradicted" && v.temporal_status !== "unresolved" &&
      (!isTemporallySensitive(c) || v.temporal_status === "current_verified") &&
      v.sources.length && intactJointSupport(v.sources) &&
      v.sources.every(s => s.support === "supports" && s.verified_span.trim() &&
        s.support_provenance !== "authoritative_derivative" && readings.has(s.source_id)) &&
      c.evidence.every(e => v.sources.some(s => s.source_id === e.source_id &&
        normalizeForMatch(s.verified_span) === normalizeForMatch(e.quoted_span ?? "")));
  })) return false;
  const checked = uniqueById(gate.blocks, g => g.index);
  return gate.blocks.some(g => g.status === "accepted" && g.block.type !== "heading") &&
    memo.answer_blocks.every((b, i) => {
      const g = checked.get(i);
      return g && g.block.type === b.type && g.block.text === b.text && g.block.purpose === b.purpose &&
        !g.coverage_issue && !g.proposed_rebinding && !g.narrow_only && !g.before_narrowing && !g.exact_proposition &&
        !g.untrusted_source_ids.length && !g.failed_claim_ids.length && !g.unknown_claim_ids.length &&
        g.block.claim_ids.length === b.claim_ids.length && g.verified_claim_ids.length === b.claim_ids.length &&
        b.claim_ids.every((id, j) => verified.has(id) && id === g.block.claim_ids[j] && id === g.verified_claim_ids[j]) &&
        (b.claim_ids.length ? g.status === "accepted" : g.status === "framing");
    });
}

/** Internal admin chat only. Keep the original prose separate from a reading
 * appendix. Never promote a body match to a VerifiedClaim for renderAnswer. */
export function projectD4Delivery(input: DeliveryInput): Delivery {
  const { memo, coverage, auditComplete } = input;
  const blocks = memo.answer_blocks;
  if (!blocks?.some(b => b.type !== "heading" && /[\p{L}\p{N}]/u.test(b.text)) ||
      blocks.some(b => !b.text.trim() || unsafeMarkup(b.text))) return insufficient();
  const { notes, incomplete } = collectReadings(input);
  if (!notes.size) return insufficient();
  const footnotes = buildOccurrenceFootnotes([...notes.values()]);
  const answer = blocks.map(b => (b.type === "heading" ? "## " : b.type === "list_item" ? "- " : "") + b.text).join("\n\n");
  const references = footnotes.map(f => toSuperscript(f.index)).join(" · ");

  // Only fixed notices cross the job boundary. Reasons, rejected spans and
  // private unresolved questions remain in the restricted run.
  const gaps: string[] = [];
  if (incomplete || !fullySupported(input, notes) || !memo.research_complete || memo.unresolved_questions.length) {
    gaps.push("ההפניות מציינות מקורות שנקראו. חלק מהטענות דורשות בדיקה עצמאית.");
  }
  if (!auditComplete || coverage?.status !== "ok" || !coverage.preserves || !coverage.items.length) {
    gaps.push("הבדיקה החיצונית לא הושלמה. יש לבדוק את התשובה מול המקורות לפני השימוש בה.");
  } else if (coverage.missing.length || coverage.items.some(item => !item.covered)) {
    gaps.push("לא נמצא מענה מלא לכל חלקי השאלה.");
  }
  return {
    answer_markdown: answer + "\n\n**מקורות שנקראו** " + references,
    footnotes, cited_source_ids: [...notes.keys()], invariant_errors: [], gaps,
    completeness_status: gaps.length ? "partial" : "complete", research_complete: !gaps.length,
  };
}

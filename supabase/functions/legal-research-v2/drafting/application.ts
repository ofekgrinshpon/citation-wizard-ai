import { requiresApplication, type TaskPlan } from "../beta/taskPlan.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { VerifiedEvidencePack, VerifiedSourceRef } from "../types.ts";
import { uniqueById } from "../verification/uniqueById.ts";
import { hasStatuteHeading } from "../verification/locatedEvidence.ts";
import { intactJointSupport } from "../verification/jointIntegrity.ts";

// Origin is server-derived. A request for a mixed review never promotes the
// user's agreement, a case summary or the result of a case into a rule of law.
export function sourceBasis(ref: VerifiedSourceRef, store: EvidenceStore, claimSources: readonly VerifiedSourceRef[] = [ref]) {
  const source = store.get(ref.source_id);
  if (ref.support !== "supports" || !source?.is_actual_document || source.fetch_status !== "ok") return "unavailable";
  if (ref.joint_support !== undefined) {
    if (source.user_document || source.origin === "user_document" ||
        !claimSources.includes(ref) || !intactJointSupport(claimSources)) return "unavailable";
    const group = claimSources.filter(s => s.joint_support?.group_id === ref.joint_support!.group_id);
    // A concurrence can confirm a majority. It cannot itself supply the rule.
    if (group.some(s => s.judicial_basis !== undefined)) {
      return ref.judicial_basis === "holding" &&
          group.every(s => s.judicial_basis === "holding" || s.judicial_basis === "concurrence")
        ? "holding" : "context";
    }
    if (!group.every(s => /^סעיף [0-9]/u.test(s.locator ?? ""))) return "context";
  }
  if (source.user_document || source.origin === "user_document") return "document";
  if (ref.judicial_basis !== undefined) return ref.judicial_basis === "holding" ? "holding" : "context";
  const kind = ref.bibliographic?.source_kind ?? source.bibliographic?.source_kind;
  if (kind && kind !== "statute" && kind !== "other") return "context";
  // Title/URL classifications only assist discovery. Require statutory
  // form in the body and a pinpoint recovered from the verified text.
  if (hasStatuteHeading(source.extracted_text) && /^סעיף [0-9]/u.test(ref.locator ?? "")) return "statute";
  return "context";
}

export interface ApplicationPair {
  document_claim_id: string;
  rule_claim_id: string;
}

/** A proposed pair can only refer to independent verified claims in THIS
 * paragraph of the final, temporally filtered pack. Never trust source_ids
 * supplied by the writer, or borrow references from neighboring blocks. */
export function applicationSources(
  pair: ApplicationPair, ids: readonly string[], pack: VerifiedEvidencePack, store: EvidenceStore,
): [string, string] | undefined {
  const byId = uniqueById(pack.claims, c => c.claim_id);
  const { document_claim_id: fact, rule_claim_id: law } = pair;
  if (!fact || !law || fact === law || !ids.includes(fact) || !ids.includes(law)) return;
  const supported = (id: string) => {
    const c = byId.get(id);
    if (c?.support_status !== "supported" || c.temporal_status === "contradicted" ||
        c.temporal_status === "unresolved" || (c.current_state_claim && c.temporal_status !== "current_verified")) return [];
    if (!intactJointSupport(c.sources)) return [];
    return c.sources.filter(s => s.support === "supports" && s.verified_span.trim());
  };
  const document = supported(fact).find(s => sourceBasis(s, store) === "document");
  const rules = supported(law);
  const rule = rules.find(s => ["holding", "statute"].includes(sourceBasis(s, store, rules)));
  if (document && rule) return [document.source_id, rule.source_id];
}

export function applicationMissing(plan: TaskPlan | undefined,
  pairs: readonly [string, string][], renderedIds: readonly string[]): boolean {
  return requiresApplication(plan) && !pairs.some(([doc, rule]) => renderedIds.includes(doc) && renderedIds.includes(rule));
}

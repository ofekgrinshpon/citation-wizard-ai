/**
 * legal-research-v2 — verification forensics (evaluation/reporting only).
 *
 * Deterministic reconstruction of the per-claim verification chain from data
 * the run already produced: the memo the agent wrote and the verification
 * outcome that judged it. It makes NO judgement of its own, changes no
 * verdict, and is never shown to the end user.
 */

import type {
  MemoClaim, RejectedPair, ResearchMemo, SupportVerdict, VerificationOutcome, VerificationPairTrace, VerifiedClaim,
} from "../types.ts";
import { uniqueById } from "./uniqueById.ts";

export interface ForensicEvidenceRow {
  /** Stable within one verification pass, including pre-support failures. */
  pair_id: string;
  pair_outcome: "accepted" | "rejected" | "unknown";
  claim_id: string;
  proposition: string;
  importance: "core" | "supporting";
  source_id: string;
  quoted_span: string;
  locator: string | null;
  /** Deterministic stage outcomes, from the rejection stage when rejected. */
  body_read: "ok" | "failed" | "unknown";
  identity: "ok" | "failed" | "unknown";
  span: "ok" | "failed" | "unknown";
  /** The single excerpt and a joint review may have different verdicts. */
  support_verdict: SupportVerdict | "not_reached";
  joint_verdict?: SupportVerdict;
  joint_group_id?: string;
  support_reason: string;
  claim_outcome: "verified" | "partially_supported" | "rejected";
  rejection_reason?: string;
}

const STAGE_ORDER = ["readable", "identity", "span", "support", "temporal"] as const;

function stageOf(r: RejectedPair): string {
  if (r.stage) return r.stage;
  switch (r.reason) {
    case "unknown_source_id":
    case "fetch_failed":
    case "empty_body":
    case "not_actual_document":
      return "readable";
    case "identity_mismatch":
    case "user_document_not_legal_authority":
      return "identity";
    case "span_not_found":
    case "span_too_short":
      return "span";
    default:
      return "support";
  }
}

// Only older outcomes lack a per-pair trace. Never assign a rejection or
// accepted passage to several excerpts from the same document.
function legacyPair(
  claim: MemoClaim, sourceId: string, verified: VerifiedClaim | undefined, rejected: RejectedPair[],
): VerificationPairTrace | undefined {
  if (claim.evidence.filter(e => e.source_id === sourceId).length !== 1) return;
  const failures = rejected.filter(r => r.claim_id === claim.claim_id && r.source_id === sourceId);
  const accepted = verified?.sources.filter(s => s.source_id === sourceId) ?? [];
  if (failures.length + accepted.length !== 1) return;
  if (accepted.length) return {
    accepted: accepted[0],
    verdict: accepted[0].support ?? (verified?.support_status === "supported" ? "supports" : "supports_partially"),
  };
  const rejection = failures[0];
  if (rejection.reason !== "support_does_not_support") return { rejection };
  return { rejection, verdict: rejection.detail.startsWith("supports_partially:") ? "supports_partially" : "does_not_support" };
}

function mark(reached: number, stageIndex: number, failedAt: number | null) {
  if (failedAt !== null && failedAt === stageIndex) return "failed" as const;
  if (stageIndex < reached) return "ok" as const;
  return "unknown" as const;
}

export function buildVerificationForensics(
  memo: ResearchMemo | null | undefined,
  verification: VerificationOutcome | null | undefined,
): ForensicEvidenceRow[] {
  if (!memo || !verification) return [];
  const rows: ForensicEvidenceRow[] = [];
  const verified = uniqueById(verification.pack.claims, c => c.claim_id);
  const unambiguous = uniqueById(memo.claims, c => c.claim_id);

  for (const claim of memo.claims) {
    const v = verified.get(claim.claim_id);
    for (const ev of claim.evidence ?? []) {
      // Same absolute ordinal as verifyMemo, never the position in the
      // verifier response, where failed preliminary checks are absent.
      const pair_id = `${claim.claim_id}|${ev.source_id}|${rows.length + 1}`;
      const trace = verification.pair_trace instanceof Map ? verification.pair_trace.get(pair_id)
        : unambiguous.has(claim.claim_id) ? legacyPair(claim, ev.source_id, v, verification.rejected) : undefined;
      const rejection = trace?.rejection;
      const vSource = trace?.accepted;
      const failedAt = rejection ? STAGE_ORDER.indexOf(stageOf(rejection) as never) : -1;
      const reached = rejection ? failedAt : vSource ? 4 : 0;
      rows.push({
        pair_id,
        pair_outcome: rejection ? "rejected" : vSource ? "accepted" : "unknown",
        claim_id: claim.claim_id,
        proposition: claim.proposition,
        importance: claim.importance,
        source_id: ev.source_id,
        quoted_span: trace?.span ?? vSource?.verified_span ?? ev.quoted_span ?? "",
        locator: vSource?.locator ?? trace?.locator ?? null,
        body_read: !claim.claim_id.trim() || !unambiguous.has(claim.claim_id)
          ? "unknown" : mark(reached, 0, failedAt),
        identity: mark(reached, 1, failedAt),
        span: mark(reached, 2, failedAt),
        support_verdict: trace?.verdict ?? "not_reached",
        ...(trace?.joint_verdict ? { joint_verdict: trace.joint_verdict } : {}),
        ...(vSource?.joint_support ? { joint_group_id: vSource.joint_support.group_id } : {}),
        support_reason: rejection?.detail ?? (vSource
          ? trace?.joint_verdict === "supports" ? "accepted jointly" : "accepted by support verifier"
          : ""),
        claim_outcome: v
          ? (v.support_status === "supported" ? "verified" : "partially_supported")
          : "rejected",
        rejection_reason: rejection?.reason,
      });
    }
  }
  return rows;
}

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { toBetaResult } from "../../supabase/functions/legal-research-v2/beta/job.ts";
import { hasAmbiguousFailure } from "../../supabase/functions/_shared/legacyUsageRefund.ts";

describe("beta job verification telemetry", () => {
  it("keeps private evidence on the evaluation record while retaining job metrics", () => {
    const rows = Object.freeze({
      verification_forensics: [{ quoted_span: "PRIVATE-ORIGINAL" }],
      verification_forensics_repaired: [{ proposition: "PRIVATE-REPAIR" }],
      correction_forensics: [{ support_reason: "PRIVATE-CORRECTION" }],
    });
    const metrics = {
      final_answer_review: { attempted: true, outcome: "no_improvement", missing_after: 1 },
      joint_groups_checked: 2, joint_groups_accepted: 1, joint_batch_failed: 0,
      final_cited_claim_ids: ["C1", "C2"],
    };
    const chapter = Object.freeze({ ...rows, ...metrics });
    const telemetry = Object.freeze({ ...rows, ...metrics, last_chapter: chapter });
    const result = toBetaResult({ run_id: "r", telemetry, answer_markdown: "Verified answer" });

    expect(result.debug.telemetry).toEqual({ ...metrics, last_chapter: metrics });
    expect(JSON.stringify(result)).not.toContain("PRIVATE-");
    expect(hasAmbiguousFailure(result.debug)).toBe(false);
    expect(telemetry).toEqual({ ...rows, ...metrics, last_chapter: { ...rows, ...metrics } });
    expect(result.answer).toBe("Verified answer");
  });

  it("preserves uncertainty for refund decisions without storing the rejected reason", () => {
    const result = toBetaResult({ telemetry: { verification_forensics: [{
      support_reason: "model_error_504: network timeout PRIVATE-DETAIL",
    }] } });
    expect(hasAmbiguousFailure(result.debug)).toBe(true);
    expect(result.debug.telemetry).toEqual({});
    expect(JSON.stringify(result)).not.toContain("PRIVATE-");
  });

  it("keeps absent telemetry null and preserves non-forensic receipts", () => {
    expect(toBetaResult({}).debug.telemetry).toBeNull();
    const telemetry = { ordinary_direct_attempts: [{ outcome: "ok", input_tokens: 310 }], skipped: false };
    expect(toBetaResult({ telemetry }).debug.telemetry).toEqual(telemetry);
  });
});

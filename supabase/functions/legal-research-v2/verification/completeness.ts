import type { ResearchMemo, VerifiedEvidencePack } from "../types.ts";
import type { CoverageAssessment } from "./centralIssueCoverage.ts";

/** Completion of execution is separate from completeness of the requested answer. */
export function assessAnswerCompleteness(input: {
  memo: ResearchMemo | null;
  pack: VerifiedEvidencePack;
  coverage?: CoverageAssessment;
  reflectionCompleted: boolean;
  hasCitedAnswer: boolean;
  answerGaps: boolean;
  /** Positive only when a separate check covered all requested issues and document scope. */
  requirementsCovered?: boolean;
}): {
  research_complete: boolean | null;
  completeness_status: "complete" | "partial" | "unknown" | "insufficient";
  central_issue_covered: boolean | null;
} {
  const declared = typeof input.memo?.research_complete === "boolean"
    ? input.memo.research_complete : null;
  // The narrowing check is not a general semantic completeness certificate.
  const central = !input.pack.claims.length ? false
    : input.coverage?.assessed ? input.coverage.central_issue_covered : null;
  const partial = input.answerGaps || input.requirementsCovered === false ||
    declared === false || central === false ||
    !!input.memo?.unresolved_questions?.length ||
    input.pack.unsupported_claims.some((c) => c.importance === "core");
  return {
    research_complete: declared,
    completeness_status: !input.pack.claims.length || !input.hasCitedAnswer ? "insufficient"
      : partial ? "partial"
      : declared === true && input.reflectionCompleted &&
          (central === true || input.requirementsCovered === true) ? "complete" : "unknown",
    central_issue_covered: central,
  };
}

export const PARTIAL_ANSWER_NOTICE =
  "תשובה חלקית. לא ניתן היה לבסס את כל חלקי הבקשה. הממצאים שלהלן מתייחסים רק לחומר שנבדק.";

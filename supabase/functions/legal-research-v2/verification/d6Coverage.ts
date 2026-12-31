// Private, pass-local observations. The reviewer never supplies a key, message,
// identifier or excerpt to this record. "accepted" counts well-formed decisions,
// including negative decisions; it does not mean the paragraph is supported.
export type D6CoverageReason =
  | "conflicting_inputs" | "incomplete_evidence" | "provider_error" | "truncated"
  | "finish_reason" | "missing_tool" | "multiple_tools" | "wrong_tool"
  | "invalid_json" | "invalid_envelope" | "missing_rows" | "invalid_row"
  | "unexpected_field" | "duplicate_or_nested_key"
  | "missing_index" | "unknown_index" | "duplicate_index"
  | "invalid_coverage" | "invalid_reason" | "invalid_parts" | "invalid_claim_ids"
  | "invalid_finding" | "missing_finding" | "application_ineligible"
  | "application_reason" | "unexpected_excerpts" | "invalid_excerpts"
  | "duplicate_excerpt" | "excerpt_length" | "excerpt_missing" | "excerpt_ambiguous";

export interface D6CoveragePass {
  pass: "initial" | "recheck";
  requested: number;
  received: number;
  accepted: number;
  rejected: number;
  reasons: Partial<Record<D6CoverageReason, number>>;
}

/** Count the first failed check per target. An ambiguous batch invalidates every target. */
export function coverageTrace(pass: D6CoveragePass["pass"], requested: number,
  emit: (event: D6CoveragePass) => void) {
  let received = 0;
  const reasons: D6CoveragePass["reasons"] = {};
  return {
    received(count: number) { received = Math.min(count, 65535); },
    batch(reason: D6CoverageReason): undefined { reasons[reason] = requested; return undefined; },
    reject(reason: D6CoverageReason) { reasons[reason] = (reasons[reason] ?? 0) + 1; },
    finish(accepted: number) {
      try {
        emit({ pass, requested, received, accepted, rejected: requested - accepted, reasons });
      } catch {
        // A broken observer must not affect the verdict or trigger another call.
      }
    },
  };
}

export type D6CoverageTrace = ReturnType<typeof coverageTrace>;

// These are output-format constraints, never instructions to the author.
export const D6_COVERAGE_FORMAT = `
הפעל את report_block_coverage פעם אחת. כלול ב־results כל מספר block_index מקורי פעם אחת, גם כשהמספרים אינם רצופים. השמט שדות שאינם חלים, בלי null או מערך ריק.
לכל covered חובה לציין finding. הוסף question_excerpts רק עבור finding=application. במקרה זה נדרשים נימוק ב־reason וגם 1 עד 4 קטעים שונים, כל אחד בן 5 עד 280 תווים שמופיע בדיוק פעם אחת בשאלה. אל תשתמש ב־application בכותרת, בלי טענה מאומתת או כשחל narrow_only, relink או exact_proposition.`;

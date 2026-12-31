import { useGrowthPreference } from "@/lib/growthPreference";
import { useEffect, useMemo } from "react";
import { CITATION_EXAMPLES } from "@/data/citationExamples";
import { isRefusalResponse } from "@/lib/citationInputValidation";
import { extractCitationFromResponse } from "@/lib/citationUtils";
import { growthEnabled, newGrowthAction, trackGrowth } from "@/lib/growth";

type Origin = "example" | "own" | "unknown";
type Reply = {
  content: string;
  bookEditionChoice?: unknown;
  hebrewBookChoice?: unknown;
  countryQuestion?: unknown;
  foreignChoice?: unknown;
  completion?: { completeness: string };
};

function originOf(text: string): Origin {
  if (text.length > 256) return "own";
  const normalized = text.trim().replace(/\s+/g, " ").replace(/[״“”]/g, '"').toLowerCase();
  return CITATION_EXAMPLES.some(({ input }) => input.toLowerCase() === normalized) ? "example" : "own";
}

// A conservative proxy for a usable result, never an assertion of legal accuracy.
// Legacy answers have no typed status and can contain options, questions or warnings.
export function isReadyCitation(reply: Reply): boolean {
  if (typeof reply.content !== "string" || isRefusalResponse(reply.content)) return false;
  if (reply.bookEditionChoice || reply.hebrewBookChoice || reply.countryQuestion || reply.foreignChoice ||
      (reply.completion && reply.completion.completeness !== "complete")) return false;
  if (/⚠|\[(?:חסר|לא הושלם|missing)|<!--DATA:|^\s*\d+\.\s|נמצאו (?:כמה|מספר)|לא (?:נמצא|זוהה|ניתן|הצלחתי)|אירעה שגיאה|האם התכוונ|\?(?:\s|$)/im.test(reply.content)) return false;
  const line = extractCitationFromResponse(reply.content);
  return line.length >= 10 && !/^[\d\s.]+$|^(?:כלל:|Rule \d|Based on Rule)/.test(line);
}

type Action = { action: string; origin: Origin };

// Each action owns its callbacks across awaits and retries. The only association
// with content is object identity in memory. No metadata goes into chat, storage,
// provider payloads, history, cost telemetry or billing IDs.
function createObserver() {
  const results = new WeakMap<Reply, { fields: Action; ready: boolean; seen: boolean }>();
  let selectionOrigin: Origin | undefined;
  let appSeen = false;
  let quotaSeen = false;

  const observer = {
    active: false,
    ready(settled: boolean) {
      if (!appSeen) trackGrowth("app_ready");
      if (settled && !quotaSeen) trackGrowth("quota_ready");
      appSeen = true;
      quotaSeen ||= settled;
    },
    example() {
      selectionOrigin = undefined;
      trackGrowth("example_selected", { origin: "example" });
    },
    input(before: string, after: string) {
      selectionOrigin = undefined;
      if (after.trim() && (!before.trim() || (originOf(before) === "example" && originOf(after) === "own"))) {
        trackGrowth("input_started", { origin: originOf(after) });
      }
    },
    select(reply: Reply) {
      selectionOrigin = results.get(reply)?.fields.origin ?? "unknown";
    },
    start(text: string) {
      const action = newGrowthAction();
      if (!action) return;
      const origin = text.startsWith("[בחירת תוצאה]") ? selectionOrigin ?? "unknown" : originOf(text);
      selectionOrigin = undefined;
      const fields = { action, origin };
      const error = () => { if (observer.active) trackGrowth("citation_error", fields); };
      let refunded = false;
      trackGrowth("submit", fields);
      return {
        error,
        refunded() { refunded = true; error(); },
        partial() { if (observer.active) trackGrowth("result_partial", fields); },
        result(reply: Reply, status?: string) {
          if (!observer.active) return;
          const ready = !refunded && status !== "warning" && isReadyCitation(reply);
          results.set(reply, { fields, ready, seen: refunded });
        },
      };
    },
    // Wait for React to commit. A response can be rolled back in the same render.
    displayed(reply: Reply) {
      const result = results.get(reply);
      if (!observer.active || !result || result.seen) return;
      result.seen = true;
      trackGrowth(result.ready ? "result_ready" : "result_partial", result.fields);
    },
    copy(reply: Reply, ok: boolean) {
      if (!observer.active) return;
      const result = results.get(reply);
      observer.displayed(reply);
      // Restored and externally edited replies have no attributable action.
      if (ok && !(result?.ready ?? isReadyCitation(reply))) return;
      trackGrowth(ok ? "copy_ok" : "copy_failed", result?.fields ?? { origin: "unknown" });
    },
  };
  return observer;
}

export type CitationSubmission = ReturnType<ReturnType<typeof createObserver>["start"]>;

export function useCitationGrowth(accountId: string | undefined, projectId: string | undefined, quotaSettled: boolean, latest?: Reply) {
  // Discard associations when the user or project changes, even for identical text.
  useGrowthPreference();
  const scope = accountId && growthEnabled() ? JSON.stringify([accountId, projectId]) : undefined;
  const observer = useMemo(() => scope ? createObserver() : undefined, [scope]);
  useEffect(() => {
    if (!observer) return;
    observer.active = true;
    observer.ready(quotaSettled);
    return () => { observer.active = false; };
  }, [observer, quotaSettled]);
  useEffect(() => {
    if (latest) observer?.displayed(latest);
  }, [observer, latest]);
  return observer;
}

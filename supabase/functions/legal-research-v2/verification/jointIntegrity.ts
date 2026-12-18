import type { VerifiedSourceRef } from "../types.ts";

/**
 * Check one claim at a time. Group IDs are local to a verification pass.
 * A collectively supported proposition cannot survive a missing, duplicated
 * or cross-source member when a downstream stage projects its references.
 * This check never establishes entailment: only the verifier can do that.
 */
export function intactJointSupport(refs: readonly VerifiedSourceRef[]): boolean {
  const groups = new Map<string, { source: string; count: number; spans: Set<string> }>();
  const pairs = new Set<string>();
  for (const ref of refs) {
    const meta = ref.joint_support;
    if (meta === undefined) continue;
    if (!meta || typeof meta.group_id !== "string" || !meta.group_id.trim() ||
        typeof meta.pair_id !== "string" || !meta.pair_id.trim() || pairs.has(meta.pair_id) ||
        !Number.isSafeInteger(meta.count) || meta.count < 2 || meta.count > 4 || meta.individual !== "supports_partially" ||
        ref.support !== "supports" || typeof ref.source_id !== "string" || !ref.source_id.trim() ||
        typeof ref.verified_span !== "string" || !ref.verified_span.trim()) return false;
    const group = groups.get(meta.group_id) ?? { source: ref.source_id, count: meta.count, spans: new Set<string>() };
    const span = ref.verified_span.trim();
    if (group.source !== ref.source_id || group.count !== meta.count || group.spans.has(span)) return false;
    group.spans.add(span);
    pairs.add(meta.pair_id);
    groups.set(meta.group_id, group);
  }
  return [...groups.values()].every(g => g.spans.size === g.count);
}

import type { MessageRow } from "@/lib/researchConversation";

/** Carry the same limitations into the chat, clipboard and local exports.
 * The server also embeds a partial-paper warning for legacy clients. */
export function researchWarnings({ content, metadata }: Pick<MessageRow, "content" | "metadata">) {
  const gaps = new Set<string>();
  const coverage = metadata?.document_coverage as { notice?: unknown } | undefined;
  if (typeof coverage?.notice === "string" && coverage.notice.trim()) gaps.add(coverage.notice);
  if (Array.isArray(metadata?.gaps)) {
    for (const gap of metadata.gaps) if (typeof gap === "string" && gap.trim()) gaps.add(gap);
  }
  const missing = [...gaps].filter(g => !content.includes(g));
  const insufficient = metadata?.completeness_status === "insufficient";
  const partial = metadata?.completeness_status === "partial";
  const visible = missing.length > 0 || insufficient || (partial && !content.includes("טיוטה חלקית"));
  return {
    title: !visible ? "" : insufficient ? "חסר ביסוס מספיק" : "הבדיקה חלקית",
    missing,
  };
}

import type { JobState, MessageRow } from "@/lib/researchConversation";

type Reply = Pick<MessageRow, "content" | "metadata">;

/** Never expose a raw provider error, suggest an immediate retry of a cap,
 * or infer a charge/refund from a failure. */
export function researchFailureNotice(job: Pick<JobState, "status" | "error">): string | null {
  if (job.status === "timed_out") return "זמן הבדיקה הסתיים לפני שהתקבלה תשובה. אפשר לצמצם את הבקשה או לצרף מקור חלופי.";
  if (job.status !== "error") return null;
  const reason = job.error?.split(":").at(-1);
  if (reason === "ordinary_spend_day_cap") return "המחקר נעצר כי תקציב המחקר היומי של השירות אינו מספיק להמשך. אפשר לנסות שוב לאחר חידוש התקציב.";
  if (reason === "ordinary_spend_run_cap") return "המחקר נעצר במגבלת העלות לבקשה זו. אפשר למקד את השאלה או לפצל אותה לכמה חלקים.";
  return null;
}

/** Older partial answers can contain headings left behind when verification
 * removed a paragraph. Preserve parent headings, note anchors and full answers. */
export function researchContent({ content, metadata }: Reply) {
  if (metadata?.completeness_status !== "partial" && metadata?.completeness_status !== "insufficient") return content;
  if (metadata?.task_kind === "outline") return content;
  const lines = content.split(/\r?\n/);
  let nextDepth = 0;
  let removed = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const depth = /^(#{1,6})\s+/.exec(line)?.[1].length;
    if (depth && nextDepth <= depth && !/(?:\[\^\d+\]|[⁰¹²³⁴⁵⁶⁷⁸⁹])/.test(line)) {
      lines[i] = "";
      removed = true;
    } else {
      nextDepth = depth ?? 7;
    }
  }
  return removed ? lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() : content;
}

type Coverage = {
  notice?: string;
  documents?: Array<{ file_name?: string; kind?: string; unreadable_units?: number[] }>;
};

/** Show the same limitations in chat, clipboard and Word. Coverage is
 * independent of the short diagnostic summary so a missing page stays visible. */
export function researchWarnings({ content, metadata }: Reply) {
  const coverage = metadata?.document_coverage as Coverage | undefined;
  const missing = new Set<string>();
  const notice = typeof coverage?.notice === "string" ? coverage.notice.trim() : "";
  if (notice) {
    if (!content.includes(notice)) missing.add(notice);
  } else if (Array.isArray(coverage?.documents)) {
    for (const doc of coverage.documents) {
      if (!Array.isArray(doc?.unreadable_units) || !doc.unreadable_units.length) continue;
      const units = doc.kind === "pdf" ? "עמודים" : "מקטעים";
      missing.add([doc.file_name, units + " שלא פוענחו " + doc.unreadable_units.join(", ")].filter(Boolean).join(" · "));
    }
  }

  let omitted = false;
  let summaries = 0;
  if (Array.isArray(metadata?.gaps)) {
    for (const raw of metadata.gaps) {
      const gap = typeof raw === "string" ? raw.trim() : "";
      if (!gap || missing.has(gap) || content.includes(gap)) continue;
      // Tool traces and copied planning instructions are not useful warnings.
      if (summaries >= 2 || gap.length > 160 || /^לא נמצא בתשובה מענה מבוסס לדרישה/.test(gap) ||
        /\b(?:[SRQC]\d+(?:-q\d+)?|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\b/i.test(gap)) {
        omitted = true;
        continue;
      }
      missing.add(gap);
      summaries++;
    }
  }
  if (omitted) missing.add("לא כל חלקי הבקשה אומתו. יש לבדוק את הנקודות החסרות לפני שימוש בתשובה.");
  const insufficient = metadata?.completeness_status === "insufficient";
  const partial = metadata?.completeness_status === "partial";
  const visible = missing.size > 0 || insufficient || (partial && !content.includes("טיוטה חלקית"));
  return {
    title: !visible ? "" : insufficient ? "חסר ביסוס מספיק" : "הבדיקה חלקית",
    missing: [...missing],
  };
}

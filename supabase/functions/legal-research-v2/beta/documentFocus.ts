import type { Intake } from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";

/**
 * Seed a single bounded local lookup for a numbered provision. Never paste
 * document text into an instruction. A hit is a lead and cannot satisfy the
 * read/coverage gates. The model still has to read the context and cite it.
 */
export function initialResearchHint(intake: Intake, store: EvidenceStore): string | undefined {
  const plan = intake.task_plan;
  if (!plan || !intake.research_profile || intake.research_profile === "standard") return;
  const finish = "עם ביסוס הדרישות הגש את התזכיר. אין צורך למצות את מכסת הצעדים. אם חסר ביסוס ציין במפורש מה חסר.";
  if (intake.research_profile !== "document") return finish;
  const docs = intake.attachment_manifest ?? [];
  if (docs.length !== 1 || plan.external_search || plan.document_scope !== "targeted" || plan.kind !== "answer") return;
  const clause = /סעיף\s+(\d{1,4}(?:\.\d{1,3})*)(?!\d)/u.exec(intake.question);
  if (!clause) return finish;
  const doc = store.get(docs[0].source_id);
  if (doc?.origin !== "user_document" || !doc.user_document) return finish;
  // Return physical locations only. Nothing has been shown to the agent yet,
  // so do not issue quote ids, consume quote capacity or record reviewed units.
  const units: number[] = [];
  for (const { page, start, end } of doc.user_document.page_map) {
    const body = doc.extracted_text.slice(start, end).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
    for (const match of body.matchAll(/סעיף\s+(\d+(?:\.\d+)*)/gu)) {
      if (match[1] === clause[1] || match[1].startsWith(clause[1] + ".")) {
        units.push(page);
        break;
      }
    }
  }
  if (!units.length) return "לא נמצאה הפניה מילולית מדויקת. בדוק מספור חלופי ונספחים במסמך. " + finish;
  return [
    "בחיפוש מקומי נמצאו הפניות אפשריות לסעיף " + clause[1] +
      (docs[0].kind === "pdf" ? " בעמודים " : " במקטעים ") + units.join(", ") + ".",
    ...(units.length > 1 && units.length <= 4 ? ["אם הטווחים דרושים ואינם תלויים זה בזה, בקש אותם באותו תור בקריאות read_range נפרדות עם start=end למספר היחידה."] : []),
    "אלו רמזים בלבד. קרא ב־read_range את ההוראה וההפניות, בדוק מספור, תנאים, סייגים ונספחים. בסס בנפרד את הכלל ואת החריג.",
    finish,
  ].filter(Boolean).join(" ");
}

import type { Intake, ToolBudgets } from "../types.ts";
import type { TaskPlan } from "./taskPlan.ts";

export type ResearchProfile = "document" | "brief" | "review" | "standard";

// These are planning ceilings, not a spend authorization. The ledger gates each
// request independently, including recovery, under the existing run/day caps.
const LIMITS: Record<Exclude<ResearchProfile, "standard">, ToolBudgets> = {
  document: { max_agent_steps: 8, max_search_calls: 0, max_fetch_calls: 0, max_lookup_calls: 0, max_raw_search_calls: 0 },
  brief: { max_agent_steps: 14, max_search_calls: 4, max_fetch_calls: 6, max_lookup_calls: 3, max_raw_search_calls: 1 },
  review: { max_agent_steps: 18, max_search_calls: 5, max_fetch_calls: 8, max_lookup_calls: 4, max_raw_search_calls: 2 },
};

export function profileFor(intake: Intake): ResearchProfile {
  const plan = intake.task_plan;
  if (!plan || intake.academic_context || intake.paper || intake.output_mode === "sources" ||
      plan.kind === "paper" || plan.search_scope || plan.jurisdictions.length > 1 ||
      (plan.target_words ?? 0) > 500 || plan.depth === "extended") return "standard";
  const docs = intake.attachment_manifest ?? [];
  if (docs.length === 1 && intake.attachments?.length === 1 && !docs[0].error &&
      !!docs[0].source_id && !docs[0].truncated && !docs[0].unreadable_units?.length && !docs[0].partial_units?.length &&
      docs[0].page_count > 0 && docs[0].page_count <= 24 && (docs[0].total_units ?? docs[0].page_count) === docs[0].page_count) {
    if (plan.kind === "answer" && !plan.external_search && plan.document_scope === "targeted" && plan.requirements.length <= 4) return "document";
    if (plan.kind === "review" && plan.external_search && plan.requirements.length <= 6) return "review";
  }
  if (docs.length || intake.attachments?.length || intake.attachment_text || plan.document_scope !== "none" ||
      plan.kind !== "answer" || !plan.external_search || plan.requirements.length > 5 ||
      intake.docket_obligations.length + intake.statute_obligations.length > 1) return "standard";
  if (plan.depth === "brief" || /בקצרה|תשובה קצרה|בתמצית|במשפט אחד|\b(?:briefly|short answer)\b/iu.test(intake.question)) return "brief";
  return "standard";
}

/** Apply once after file extraction. Resuming never refreshes spent capacity. */
export function applyResearchBudget(intake: Intake): void {
  const profile = profileFor(intake);
  if (profile === "standard") return;
  const limits = LIMITS[profile];
  const budgets = { ...intake.budgets };
  for (const key of Object.keys(limits) as (keyof ToolBudgets)[]) {
    budgets[key] = Math.min(budgets[key], limits[key]);
  }
  intake.budgets = budgets;
  intake.research_profile = profile;
}

// Only a single, self-contained textual follow-up with a definite document
// reference qualifies. A new legal question must retain its authority tools.
export function isClauseReading(question: string): boolean {
  const plain = question.trim().replace(/[?!.؟]+$/u, "").trim().replace(/\s+/gu, " ");
  return /^(?:ו?מה (?:אומר |כתוב ב־?|המשמעות של |משמעות )|ו?(?:תסביר|הסבר)(?: לי)? (?:את )?)(?:(?:החריג|ההסתייגות|התנאי|הכלל|האמור|הוראות|הוראת|הנוסח|הסייג) (?:ש?[בלמ]־?)?)?סעיף\s+\d{1,4}(?:\.\d{1,3})*(?:\([א-ת0-9]{1,3}\))? (?:ב(?:אותו )?|של (?:אותו )?)(?:ה?חוזה|ה?הסכם|ה?מסמך|ה?קובץ|ה?נספח)(?: המצורף| שצירפתי| הזה)?$/u.test(plain);
}

export function constrainDocumentQuestion(plan: TaskPlan, question: string): void {
  if (plan.kind !== "answer" || plan.search_scope || plan.as_of || !isClauseReading(question)) return;
  plan.document_scope = "targeted";
  plan.external_search = false;
  plan.public_terms = [];
  plan.requirements = [
    "הסבר את לשון ההוראה המבוקשת מתוך המסמך שנבחר. הפנה לעמוד ולסעיף.",
    "בדוק הפניות, סייגים ונספחים. אם נמצא חריג, פרט בנפרד את הכלל, תנאי החריג וההשלכה המעשית, עם הפניה לכל הוראה. ציין כל פער קריאה רלוונטי.",
  ];
}

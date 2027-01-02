import type { ToolSpec } from "../shared/model.ts";
import { RESEARCH_VARIANTS, type Intake, type ResearchVariant } from "../types.ts";
import { MAX_PINNED_QUOTES } from "../evidence/quotable.ts";
import { eligibleD4Chat } from "../beta/d4Pilot.ts";
import { hasPrivateInputs } from "./planTools.ts";

export const isResearchVariant = (value: unknown): value is ResearchVariant =>
  RESEARCH_VARIANTS.some(variant => variant === value);
// A chat job must never be treated as an internal experiment by launch,
// billing or delivery. Only the author, reader and audit share this policy.
export const usesDesignB = (i: Intake) =>
  i.d4_chat === "design_b" ? i.research_variant === undefined :
    i.d4_chat === undefined && i.research_variant === "design_b";
export const compactPilot = (i: Intake) =>
  i.research_variant === "d5" || i.research_variant === "d6" || i.research_variant === "d7" || usesDesignB(i);
export const efficientD4 = (i: Intake) => i.research_variant === "d4_fast" || compactPilot(i) || i.d4_chat === "v1";
export const independentAuthor = (i: Intake) => i.research_variant === "d4" || efficientD4(i);

// The handler validates enrolled chat separately before research and on resume.
// Only internal launches may choose an experiment. Nothing in a user question,
// model tool call, document, or resume request can select an experiment arm.
export function autonomousResearch(intake: Intake): boolean {
  if (intake.d4_chat !== undefined) return (intake.d4_chat === "v1" || usesDesignB(intake)) && eligibleD4Chat(intake);
  return (intake.research_variant === "d3" || independentAuthor(intake)) &&
    !!intake.agent_authored_answer &&
    !intake.task_plan && !intake.agent_direct_provider && !intake.agent_transport &&
    !intake.academic_context && !intake.paper && !hasPrivateInputs(intake) &&
    intake.output_mode !== "sources";
}

export const PIN_QUOTES: ToolSpec = {
  name: "pin_quotes",
  description: `בחירה אופציונלית של עד ${MAX_PINNED_QUOTES} קטעים שכבר קראת לשמירה בהקשר גם אחרי קריאות נוספות. שלח את כל המזהים שברצונך לשמור. רשימה ריקה משחררת את הבחירה. אפשר לשלב עם חיפוש או קריאה. הבחירה אינה אימות.`,
  parameters: {
    type: "object", additionalProperties: false, required: ["quote_ids"],
    properties: { quote_ids: { type: "array", maxItems: MAX_PINNED_QUOTES, items: { type: "string" } } },
  },
};

// Preserve existing intake/tool permissions and validators. A failed URL
// does not authorize spending search capacity on another copy by default.
export function autonomySpec(spec: ToolSpec): ToolSpec {
  if (spec.name !== "fetch") return spec;
  return { ...spec, parameters: { ...spec.parameters, properties: {
    ...(spec.parameters.properties as Record<string, unknown>),
    recover_same_work: { type: "boolean", description:
      "אם הקריאה תיכשל, האם לנסות למצוא עותק נוסף של אותו מקור מתוך יתרת החיפושים והקריאות? ברירת המחדל היא להחזיר את הכשל להחלטתך." },
  } } };
}

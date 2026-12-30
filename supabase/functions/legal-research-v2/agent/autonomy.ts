import type { ToolSpec } from "../shared/model.ts";
import type { Intake } from "../types.ts";
import { MAX_PINNED_QUOTES } from "../evidence/quotable.ts";
import { hasPrivateInputs } from "./planTools.ts";

// Opt in only at an authenticated internal launch. Nothing in a user question,
// model tool call, document, or resume request can select an experiment arm.
export function autonomousResearch(intake: Intake): boolean {
  return (intake.research_variant === "d3" || intake.research_variant === "d4") &&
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

import { authorityNumber } from "../shared/authorityNumber.ts";
import type { Intake, SearchResult } from "../types.ts";
import { isCorpusRead, type CorpusStore } from "../tools/corpusHandle.ts";

export const corpusOnlyPlan = (intake: Intake): boolean => intake.task_plan?.search_scope === "corpus";

/** Capabilities are fixed by the authenticated intake, never by model arguments. */
export function hasPrivateInputs(intake: Intake): boolean {
  return !!(intake.attachments?.length || intake.attachment_manifest?.length || intake.attachment_text ||
    (intake.task_plan && intake.task_plan.document_scope !== "none"));
}

const retrieval = new Set(["search", "raw_web_search", "lookup_authority", "acquire_authority", "fetch"]);

export function permittedTool(intake: Intake, name: string): boolean {
  if (name === "research_plan") return intake.research_variant === "design_a" &&
    !!intake.agent_authored_answer && intake.output_mode === "answer" && !intake.task_plan &&
    !intake.agent_direct_provider && !intake.agent_transport && !hasPrivateInputs(intake) &&
    !intake.academic_context && !intake.paper && intake.d4_chat === undefined;
  if (["map_document", "find_in_document", "read_range"].includes(name)) return hasPrivateInputs(intake);
  if (!retrieval.has(name)) return true;
  if (corpusOnlyPlan(intake)) return name === "search" || name === "fetch";
  return intake.task_plan?.external_search !== false;
}

// A model-provided "public" label is not sufficient. Restrict private-document
// runs to a server vocabulary, plus strictly shaped public docket references
// already present in the question or in server-discovered legal sources.
const legalWords = new Set(`
חוק חוקים חקיקה תקנות תיקון סעיף סעיפים תקנה הלכה הלכות בית משפט המחוזי העליון הדין פסק דין פסקי פסיקה פסקי־דין ערעור
עא רעא תא עע עעמ עפ בגץ נבו בישראל ישראל הדין חוקי משפטי עדכנית מנחה מאמר ספרות משפטית הלכת
דיני חוזים חוזה החוזים הסכם ההסכם חלק כללי אחיד אחידים מקפח מקפחים תנאי תנאים תום לב משא ומתן הטעיה טעות כפייה כפיה עושק פגם בכריתה
הפרה הפרת תרופות פיצויים פיצוי מוסכמים מוסכם ביטול אכיפה הודעה מוקדמת סיום הודעה מראש תקופת הארכה אוטומטית יציאה זכות
קיזוז ויתור פטור אחריות הגבלת הגבלה הגבלות הגנת הצרכן ביטוח שיפוי נזיקין נזק רשלנות חובת זהירות ראיות נטל הוכחה
עבודה יחסי עובד מעביד מעסיק עובדים זכויות שכר פיטורים שימוע סודיות סוד מסחרי סודות מסחריים תחרות אי אי-תחרות עיסוק קניין רוחני
זכויות יוצרים יוצרים הגנה יצירה שימוש הוגן סימני מסחר גניבת עין פרטיות הפרטיות מידע אישי אבטחת מאגר הגנת הפרה
שכירות שוכר משכיר שכירות והשאילה מקרקעין דירה מכר ערבות בטוחה תשלום תשלומים ריבית הצמדה איחור פינוי תיקונים ליקויים
תאגידים חברות שותפות שותפים ניירות ערך הון השקעה מניות בעלי סמכות שיפוט מקומית ברירת בוררות גישור יישוב סכסוכים
משפט משווה קנדה ארצות הברית אנגליה בריטניה האיחוד האירופי האירופי תקדימים תקדים ערכאות מנהלי פלילי ציבורי חוקתי יסוד
חירות כבוד האדם וחירותו צו ירושה צוואה משפחה עונשין סדר אזרחי התיישנות שליחות המחאת חיובים מכרזים
נוסח מעודכן תיקונים תקנות פקודת פקודה סעיפי הוראות הוראת תחולה תוקף תחילת תיקון רשומות הנחיות פרשנות
שלום מחוזי עליון ארצי אזורי שיפוטית הליכים הליך תביעה תביעות תובענה תובענות ייצוגית בקשה בקשות החלטה החלטות
תיק פסקי-דין רעפ ברע תצ תפ סעש פשר עבל עמנ עמש תמש עמ פלילית אזרחית שיפוטי
ללא בלתי קצוב קצובה לתקופה זמן סיום מועד הודיע להודיע הודיעו מסר נמסרה חודשים ימים מראש בכתב
תוקפה תקפו חוזית חוזי חוזיים משפטים בחינת מסחרי מסחריים ההסכם החוזה להסכם חוזים התחייבות צדדי
הודעה הודעות הודעת הודעות מוקדמת מוקדם מתן תניה תניית מחלוקת סכסוך פרשנות פירוש פרשנותו הפסקתו
צדדים צד חד חד-צדדי מזכה ביטולו אכיפות סבירות סביר סבירה מועד תקופה דרישה מסירה הפסקה הפסקת התקשרות
מתמשכת מתמשך קצובה מוגבלת מוגדר הגבלת פגם יסודית יסודי הפרות השבה הסתמכות קיום מסוימות גמירות דעת פגמים
כריתה כריתת קבלנות שירותים הסכמי אספקה הפצה סוכנות זכיינות סוכן מסחרית רשות רישיון הודעת סיום התראה
משפטית חובה חיוב חוזית סעד סעדים נזקים ניהול הוצאות החזר הארכת התיישנות שיהוי עילת עילה עילות ויתור פשרה
שוויון הפליה אפליה הטרדה מינית זכאות התפטרות ולהתפטרות פיצויי פיצוים זכויות עבודה לחופשה חופשה שעות מנוחה
מידע מאגרי נתונים מאגר המידע הסכמה הפרט הסכמה מדעת חסיון חיסיון חקירה הודאה ראיה קבילות נטל פלילית עצמית
עשיית עושר שלא במשפט התעשרות כדין חוקיות השכירות השאילה שאלה שימוש שטר ערבות ערבים הדדית הפרדה
סימן פטנטים עוולות זכויות יוצרים לשון הרע פרסום סעד זמני מניעה פירוק שיתוף נייר ניירות חדלות פירעון
reasonable advance prior notice period early contract breach cancellation case law judgment judgments statutory section
law case statute precedent enforcement notice clause penalty contract terms unfair contracts liability damages termination
privacy data protection employment competition non compete confidentiality copyright trademark trade secret insurance
commercial consumer lease rental landlord tenant court supreme appeal opinion israel canada uk usa us eu gdpr legal research
`.trim().toLowerCase().split(/\s+/));

function publicDocket(value: string, intake: Intake, found: ReadonlyMap<string, SearchResult>): boolean {
  const number = authorityNumber(value);
  if (!number || number.literal !== value || !/^\d{1,6}(?:-\d\d-\d\d|\/\d\d)$/.test(number.canonical)) return false;
  const known = (s?: string) => authorityNumber(s)?.canonical === number.canonical;
  return intake.docket_obligations?.some(d => known(d.display)) ||
    Array.from(found.values()).some(r => known(r.possible_docket));
}

function publicPhrase(raw: string, intake: Intake, found: ReadonlyMap<string, SearchResult>): boolean {
  // Parentheticals are common in statute names and sections. Only recognized
  // words and a bounded subsection survive the same whole-query policy.
  if (raw.length > 145 || !/^[א-תa-zA-Z0-9 "'״׳/()־\-]+$/u.test(raw)) return false;
  const text = raw.replace(/(\d{1,3})\(([א-ת])\)/gu, "$1$2")
    .replace(/\(([^()]+)\)/gu, " $1 ").replace(/־/gu, "-");
  const words = text.trim().split(/ +/);
  if (words.length > 15 || words.filter(word => /\d/.test(word) && !publicDocket(word, intake, found)).length > 1) return false;
  return words.every(word => {
    const token = word.toLowerCase().replace(/["'״׳]/g, "");
    return legalWords.has(token) || legalWords.has(token.replace(/^[בהולמכ]/u, "")) ||
      /^\d{1,3}[א-ת]?$/.test(word) || publicDocket(word, intake, found);
  });
}

// Only for an explicit local search in a mixed private run. Do not echo
// arbitrary text, identifiers, party names, plan terms or free-form hints.
// Reconstruct from server tokens, then run the ordinary policy again.
const generic = new Set("חוק חוקים בית משפט הדין דין פסק פסקי פסיקה הלכה הלכות ישראל בישראל עליון מחוזי שלום ערעור תביעה תביעות תיק סעיף הסכם חוזה סעיפים תקנה חוקי משפטי משפטית תקנות נוסח law court case terms legal".split(" "));
export function privateCorpusQuery(
  intake: Intake, name: string, args: Record<string, unknown>, discovered: ReadonlyMap<string, SearchResult>,
): string | null {
  const raw = args.query;
  if (name !== "search" || args.scope !== "corpus" || corpusOnlyPlan(intake) ||
    !hasPrivateInputs(intake) || !permittedTool(intake, name) ||
    typeof raw !== "string" || raw.length > 220 || publicPhrase(raw, intake, discovered)) return null;
  const terms = new Set<string>();
  for (const word of raw.trim().toLowerCase().split(/\s+/u)) {
    if (!/^[א-תa-z-]{2,24}$/u.test(word)) continue;
    const term = legalWords.has(word) ? word : word.replace(/^[בהולמכ]/u, "");
    if (legalWords.has(term)) terms.add(term);
  }
  const selected = [...terms].slice(0, 12);
  if (selected.length < 2 || !selected.some(t => !generic.has(t))) return null;
  const safe = selected.join(" ");
  return publicPhrase(safe, intake, discovered) ? safe : null;
}

function containsIdentifier(value: string): boolean {
  // Ordinary searches may include Israeli court docket numbers.
  const screened = value.replace(/(^|\s)\d{1,6}-(?:0[1-9]|1[0-2])-\d{2}(?=\s|$)/g, "#");
  return /@|(?:\d[\s.()-]*){8}|\b(?:authorization|token|password|signature|api[_-]?key)\s*[:=]/i.test(screened);
}

export function checkResearchAction(intake: Intake, name: string, args: Record<string, unknown>,
  discovered: ReadonlyMap<string, SearchResult>, store?: CorpusStore): string | null {
  if (!permittedTool(intake, name)) return "tool_outside_plan";
  if (!retrieval.has(name)) return null;
  if (corpusOnlyPlan(intake)) {
    if (name === "fetch") return isCorpusRead(args, discovered, store) ? null : "corpus_handle_required";
    if (name !== "search" || args.scope !== "corpus") return "corpus_scope_required";
    // This query only reaches the internal SQL RPC. No outward fallback.
    return typeof args.query === "string" && args.query.trim() ? null : "empty_query";
  }
  const restricted = hasPrivateInputs(intake);
  if (name === "fetch") {
    if (args.url !== undefined && args.url !== null) {
      if (typeof args.url !== "string" || restricted) return "use_result_id";
      let decoded = args.url;
      try { decoded = decodeURIComponent(decoded); } catch { return "use_result_id"; }
      if (containsIdentifier(decoded) && !Array.from(discovered.values()).some(r => r.url === args.url)) return "use_result_id";
    }
    return null;
  }
  if (name === "acquire_authority" || (name === "lookup_authority" && args.drop === true)) return null;
  if (name === "search" && args.scope != null && (typeof args.scope !== "string" || !["web","official","corpus","academic"].includes(args.scope))) return "invalid_search_scope";
  if (name === "raw_web_search" && Array.isArray(args.domain_filter) && args.domain_filter.length &&
    (restricted || args.domain_filter.some(d => typeof d !== "string" || containsIdentifier(d)))) return "omit_domain_filter";
  const fields = name === "lookup_authority" ? [args.docket, args.title_hint, args.statute, args.section] : [args.query];
  for (const entry of fields) {
    if (entry === undefined || entry === null || entry === "") continue;
    if (typeof entry !== "string" || (restricted ? !publicPhrase(entry, intake, discovered) : containsIdentifier(entry))) {
      return "public_legal_terms_only";
    }
  }
  return null;
}

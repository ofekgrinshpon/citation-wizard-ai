/** Pure plan parsing. Model decisions describe work; server policy controls access and billing. */
import type { AttachmentInput } from "../../_shared/userDocumentsCore.ts";

import { constrainDocumentQuestion, isClauseReading } from "./researchBudget.ts";

const KINDS = ["edit", "draft", "answer", "sources", "review", "paper"] as const;
type Kind = typeof KINDS[number];
export interface TaskPlan {
  version: 1;
  kind: Kind;
  requirements: string[];
  jurisdictions: string[];
  as_of: string | null;
  document_scope: "none" | "targeted" | "full";
  external_search: boolean;
  /** A review of the selected document against law, not two unrelated requests. */
  apply_law_to_document?: boolean;
  depth?: "brief" | "extended";
  public_terms: string[];
  chapters: string[];
  target_words?: number;
  word_limit?: "max" | "min" | "target";
  count_footnotes?: boolean;
  edit_sections?: number[];
  search_scope?: "corpus";
  /** Authenticated answers to in-run questions, separate from the original requirements. */
  clarifications?: string[];
  edit_section?: number;
  order?: number[];
}

export interface PlannedTurn {
  plan: TaskPlan;
  action: "chat" | "research" | "out_of_scope" | "clarify";
  attachments: AttachmentInput[];
  clarification?: string;
}

export function plannerEnabled(userId: string, allowlist: string | undefined): boolean {
  return !!userId && !!allowlist?.split(",").some((id) => id.trim() === userId);
}

function strings(x: unknown, limit: number, length = 230): string[] {
  return Array.isArray(x) ? [...new Set(x.filter((v): v is string =>
    typeof v === "string" && !!v.trim()).map(v => v.trim().slice(0, length)))].slice(0, limit) : [];
}
function indices(xs: unknown, max: number): number[] | null {
  if (!Array.isArray(xs) || xs.length > max || xs.some(i => !Number.isSafeInteger(i) || i < 1 || i > max)) return null;
  return new Set(xs).size === xs.length ? xs : null;
}

export function localCorpusOnly(question: string): boolean {
  return /(?:ב?מאגר (?:המקומי|הפנימי|של רילקס) בלבד|רק (?:ב|מ)מאגר (?:המקומי|הפנימי)|(?:local|internal) (?:corpus|database) only)/iu.test(question);
}

// A closed version comparison or a facts-only drafting request can be
// mislabeled as public research. Keep distinct requests for legal work open.
function closedDocumentWork(question: string): boolean {
  const text = unquotedRequest(question);
  const compare = /(?:השווה|תשווה|להשוות|השוואה) (?:אך ורק|רק) בין ה?(?:חוזה|הסכם|גרסה|מסמך|טיוטה|נוסח|קובץ)(?: ה?(?:מקורי|מקורית|קודם|קודמת|ראשון|ראשונה))? (?:ל|ו)ה?(?:גרסה|נוסח|טיוטה|מסמך|הסכם|חוזה|קובץ) ה?(?:מתוקנת|מתוקן|חדשה?|שניה|שנייה|שני|מעודכנת|מעודכן)(?=$|[\s.!?,])/u.test(text);
  const draft = /(?:נסח|ניסוח|כתוב|כתיבת|הכן) .{0,70}(?:לפי|על סמך|בהתבסס על) ה?עובדות/u.test(text) &&
    /(?:אל תוסיף|אין להוסיף|בלי להוסיף) (?:חוקים|אסמכתאות|מקורות) (?:או |ו)עובדות/u.test(text);
  return (compare || draft) &&
    !/(?:חפש|בדוק|בחן|אתר|מצא|הבא|השווה|נתח|הסבר|הוסף).{0,70}(?:פסיקה|פסק[י]? ה?דין|חקיקה|הדין|החוק|מקורות חיצוניים)/u.test(text);
}

export function restrictsExternalSearch(question: string): boolean {
  return closedDocumentWork(question) || /(?:בלי|ללא|אין לבצע|אל תבצע|אסור לבצע)\s+מחקר חיצוני|(?:רק|אך ורק)\s+(?:על|לפי|מתוך|על סמך)\s+(?:החוזה|ההסכם|הנספח|המסמך|הקובץ|הטקסט)(?=$|[\s.,!?])/u.test(question)
    || /(?:בלי|ללא|אל|אין לבצע|לא|אסור)\s+(?:לחפש|תחפש|תגלוש|לגלוש|חיפוש|לצאת לרשת|אינטרנט|מקורות חיצוניים)|(?:רק|בלבד)\s+(?:מתוך|לפי|על סמך)\s+(?:המסמך|הקובץ|הטקסט)|(?:המסמך|הקובץ|הטקסט)\s+בלבד|(?:do not|don't|no)\s+(?:browse|search|web|internet|external)/iu.test(question)
    || /(?:אין|לא|אל|בלי|ללא|אסור)\s+(?:להשתמש|תשתמש|להסתמך|תסתמך|שימוש)\s+ב?(?:רשת|אינטרנט|מקורות חיצוניים)|(?:רק|אך ורק)\s+(?:מהמסמך|מהקובץ|מהטקסט)|(?:based on|use) (?:the )?(?:uploaded )?(?:files?|document|text) only/iu.test(question);
}

// Editing can accompany a factual question whose answer must cite the
// selected file. A question inside quoted text being edited is not a request.
function asksAboutDocument(question: string): boolean {
  if (isClauseReading(question)) return true;
  const text = question.replace(/"[^"\n]+"|״[^״\n]+״|“[^”\n]+”/gu, " ").replace(/\s+/gu, " ");
  if (!/(?:סעיף|עמוד|בחוזה|החוזה|בהסכם|ההסכם|מסמך|קובץ|נספח|\b(?:clause|section|page|agreement|contract|document)\b)/iu.test(text)) return false;
  return text.split(/[.!?؟\n]/u).some(part => {
    if (/(?:נסח|תרגם|קצר|ערוך|תקן|שכתב).{0,24}(?:שאלה|משפט|כותרת)|\b(?:rewrite|translate|edit) (?:the |this )?question\b/iu.test(part)) return false;
    return /(?:^|[\s,:])ו?(?:כמה (?!מילים|תווים)|מתי |האם (?!תוכל|אפשר (?:לנסח|לתרגם|לערוך|לקצר)|אתה יכול)|מי (?:חייב|זכאי|אחראי)|מה(?:ו|י|ם|ן)? (?:הכלל|החריג|המשמעות|משמעות|נדרש|נקבע|קובע|אומר|כתוב|תקופת|משך|גובה|המועד|ההבדל)|אילו (?:תנאים|חובות|זכויות|חריגים)|(?:תסביר|הסבר) (?:את )?(?:הכלל|החריג|משמעות|המשמעות|ההבדל)|(?:what|when|how many|how much)\b)/iu.test(part);
  });
}

// Only tighten coverage for explicit requests in the user's own words.
// Neither this hint nor a model's review label grants access to a file or search.
function unquotedRequest(question: string): string {
  return question.replace(/(^|[\s:])(?:"[^"\n]+"|״[^״\n]+״|“[^”\n]+”)/gu, " ").replace(/\s+/gu, " ");
}

function documentRequest(question: string) {
  const text = unquotedRequest(question);
  const readAll = /(?:קרא|לקרוא|עבור|סקור|בדוק) (?:את |על )?(?:כל (?:\d+ )?ה?(?:עמודי|מקטעי|מסמך|חוזה|הסכם|קובץ)|ה?(?:מסמך|חוזה|הסכם|קובץ) (?:כולו|במלואו))/u;
  const readAllEn = /\b(?:read|review) (?:all (?:\d+ )?pages|the (?:whole|entire) (?:document|contract|agreement))\b/iu;
  const skipRead = /(?:אל|לא|אין צורך) (?:ת?קרא|לקרוא|ת?עבור|תסקור|תבדוק)|\b(?:do not|don't|no need to) (?:read|review)\b/iu;
  const full = !skipRead.test(text) && (readAll.test(text) || readAllEn.test(text));
  const privateFile = /חוזה|הסכם|צוואה|טיוטה|מסמך|קובץ|שצירפתי|שהעליתי|\b(?:contract|agreement|uploaded|attached)\b/iu.test(text);
  const judgmentOnly = /(?:פסק(?:י)? ה?דין|פס["״]ד|החלטה) (?:ה?מצור|שצירפ|שהעל|ששלח)|(?:צירפתי|העליתי) (?:את )?פסק דין|\b(?:uploaded|attached) judgment\b/iu.test(text)
    && !/(?:חוזה|הסכם|טיוטה|צוואה|\b(?:contract|agreement)\b)/iu.test(text);
  const secondaryOnly = /(?:מאמרים|ספרות(?: משפטית)?|מקורות משניים) בלבד|רק (?:על סמך |לפי |מ)?(?:מאמרים|ספרות|מקורות משניים)|\bsecondary sources only\b/iu;
  const noApplication = /(?:אל|אין צורך|בלי|ללא|לא) (?:ת?בדוק|לבדוק|ת?בחן|לבחון|ליישם|יישום|מחקר|ניתוח משפטי)|\b(?:do not apply|no legal (?:review|analysis))\b/iu;
  const excludesApplication = judgmentOnly || secondaryOnly.test(text) || noApplication.test(text);
  const application = text.split(/[.!?;]\s+/u).some(part => {
    if (!/(?:מסמך|הסכם|חוזה|צוואה|סעיף|טיוטה|הסדר|תנאי|הוראה|קובץ|\b(?:document|contract|agreement|clause|will)\b)/iu.test(part)) return false;
    return /(?:בדוק|בחן|השווה|נתח|הערך|מה המשמעות|האם).{0,100}(?:לפי |על פי |מול |לאור |בראי |בהתאם ל|תואמ(?:ת|ים|ות)? ל?)ה?(?:הלכה|פסיק[הת]|חקיקה|חוק|דין|תקנות|פסק(?:י)? ה?דין)(?=$|[\s.,?!])/u.test(part)
      || /(?:יישם|החל) (?:את )?ה?(?:הלכה|פסיקה|חוק|דין).{0,35} על /u.test(part)
      || /\b(?:assess|check|review|evaluate).{0,80}\b(?:under|against|in light of) .{0,30}\b(?:law|judgments?|legislation|statute|precedents?)\b/iu.test(part);
  });
  return { full, privateFile, excludesApplication, application };
}

export function parseTurn(raw: unknown, question: string, current: AttachmentInput[], prior: AttachmentInput[]): PlannedTurn | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  let kind = v.kind as Kind;
  if (!KINDS.includes(kind) || typeof v.external_search !== "boolean" ||
      typeof v.document_scope !== "string" || !["none","targeted","full"].includes(v.document_scope) ||
      typeof v.intent !== "string" || !["perform","clarify","out_of_scope"].includes(v.intent)) return null;
  const refs = indices(v.prior_documents ?? [], prior.length);
  const order = indices(v.order ?? [], 12);
  if (!refs || !order) return null;
  const attachments = [...current, ...refs.map(n => prior[n - 1])];
  if (attachments.length > 5 || new Set(attachments.map(a => a.storage_path)).size !== attachments.length) return null;
  const requirements = strings(v.requirements, 12);
  if (!requirements.length || !Array.isArray(v.requirements) || v.requirements.length > 12 ||
    v.requirements.some(r => typeof r !== "string" || !r.trim() || r.trim().length > 230)) return null;
  // An explicit user restriction takes precedence over the proposed plan.
  const restricted = restrictsExternalSearch(question);
  const corpus = (localCorpusOnly(question) || v.search_scope === "corpus") && !restricted;
  const external = v.external_search && !restricted && !corpus;
  // Change the evidence route only. Never select a file or enable search.
  if (v.intent === "perform" && attachments.length && (kind === "edit" || kind === "draft") &&
      asksAboutDocument(question)) kind = "answer";
  const request = documentRequest(question);
  const applyLaw = v.intent === "perform" && attachments.length > 0 && (external || corpus) &&
    !request.excludesApplication && kind !== "sources" && kind !== "paper" &&
    (request.application || (kind === "review" && v.apply_law_to_document === true));
  if (applyLaw) kind = "review";
  const isEdit = kind === "edit" || kind === "draft";
  const plan: TaskPlan = {
    version: 1, kind, requirements, ...(corpus ? { search_scope: "corpus" } : {}), jurisdictions: strings(v.jurisdictions, 6, 70),
    as_of: typeof v.as_of === "string" ? v.as_of.trim().slice(0, 80) || null : null,
    document_scope: attachments.length ? (v.document_scope === "targeted" && !request.full ? "targeted" : "full") : "none",
    ...(applyLaw ? { apply_law_to_document: true } : {}),
    external_search: external, public_terms: external ? strings(v.public_terms, 12, 70) : [],
    chapters: kind === "paper" ? strings(v.chapters, 8, 140) : [],
  };
  if (v.depth === "brief" || v.depth === "extended") plan.depth = v.depth;
  if (v.intent === "perform" && attachments.length === 1) constrainDocumentQuestion(plan, question);
  if (Number.isSafeInteger(v.target_words) && Number(v.target_words) > 0) plan.target_words = Number(v.target_words);
  if (typeof v.word_limit === "string" && ["min", "max", "target"].includes(v.word_limit)) plan.word_limit = v.word_limit as TaskPlan["word_limit"];
  if (typeof v.count_footnotes === "boolean") plan.count_footnotes = v.count_footnotes;
  if (kind === "paper") {
    const edits = indices(v.edit_sections ?? [], 12);
    if (!edits) return null;
    if (edits.length) plan.edit_sections = edits;
    if (order.length) plan.order = order;
    if (v.edit_section != null && v.edit_section !== 0) {
      if (!indices([v.edit_section], 12)) return null;
      plan.edit_section = Number(v.edit_section);
    }
  }
  // A public statute is a research source, even if the planner called
  // its sections "targeted". Never opt into a search, select a file,
  // or override a request for clarification on the model's behalf.
  const statuteOnly = v.intent === "perform" && kind === "answer" && (external || corpus) &&
    v.document_scope === "targeted" && prior.length === 0 &&
    /(?:^|\s)(?:[בלמהו]{0,2})(?:חוק|פקודת|תקנות)\s+[א-ת]{2,}/u.test(question) &&
    !/(?:מסמך|קובץ|קבצים|מצור|צירפ|צרפתי|העליתי|נספח|טיוט|עמוד|הסכם|חוזה|גרסה|מכתב|הטקסט|שהבאתי|ששלחתי|\b(?:attached|uploaded|pdf|docx?|file|document)\b)/iu.test(question);
  const needsDocument = !attachments.length && ((v.document_scope !== "none" && !statuteOnly) ||
    (request.full && request.privateFile) || isClauseReading(question));
  const needsPermission = !external && !corpus && !attachments.length && !isEdit &&
    !(kind === "paper" && order.length && !plan.edit_section && !plan.edit_sections?.length);
  let action: PlannedTurn["action"] = isEdit && !external && !corpus ? "chat" : "research";
  if (v.intent === "out_of_scope") action = "out_of_scope";
  else if (v.intent === "clarify" || needsDocument || needsPermission) action = "clarify";
  const clarification = needsDocument ? "אנא צרף את המסמך שתרצה שאבדוק, או ציין לאיזו גרסה בשיחה התכוונת."
    : needsPermission ? "כדי לבסס את התשובה דרוש מקור. אפשר לצרף אותו או לאפשר חיפוש במקורות משפטיים."
    : strings([v.clarification], 1, 300)[0] ?? "איזה מסמך או נושא משפטי תרצה שאבדוק?";
  return { plan, attachments, action, ...(action === "clarify" ? { clarification } : {}) };
}

/** IDs are minted here, after rendering. The model cannot invent an extra paragraph. */
export function deliveryParagraphs(text: string) {
  return text.split(/\r?\n[ \t]*\r?\n/u).map(s => s.trim()).filter(Boolean)
    .map((body, i) => ({ id: i + 1, text: body }));
}

function visibleText(s: string): string {
  return s.normalize("NFC").replace(/^#{1,6}\s+.*$/gmu, "")
    .replace(/[*_`\u200e\u200f\u2066-\u2069]/gu, "")
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, "").replace(/\s+/gu, " ").trim();
}

export function checkRequirements(plan: TaskPlan, verdict: unknown, text: string): string[] {
  const rows = Array.isArray(verdict) ? verdict : [];
  if (rows.some(r => !Number.isSafeInteger(r?.id) || r.id < 1 || r.id > plan.requirements.length)) {
    return plan.requirements;
  }
  const bodies = deliveryParagraphs(text).map(p => visibleText(p.text));
  return plan.requirements.filter((_, i) => {
    const matches = rows.filter(r => r && r.id === i + 1);
    const [row] = matches;
    if (matches.length !== 1 || row.covered !== true) return true;
    if ("paragraph_ids" in row) {
      const cited = indices(row.paragraph_ids, bodies.length);
      return !cited?.length || cited.some(id => !/[\p{L}\p{N}]/u.test(bodies[id - 1]));
    }
    // Compatibility for older verdicts only. Never fall back from invalid supplied IDs.
    const excerpt = typeof row.excerpt === "string" ? visibleText(row.excerpt) : "";
    return !/[\p{L}\p{N}]/u.test(excerpt) || !bodies.some(p => p.includes(excerpt));
  });
}

export function requiresApplication(plan?: TaskPlan): boolean {
  return !!plan?.apply_law_to_document && plan.document_scope !== "none" &&
    (plan.external_search || plan.search_scope === "corpus");
}

// These independent checks survive a router that collapses multiple requests
// into one label. They do not count against the planner's 12 original tasks.
export function applicationChecks(plan: TaskPlan): string[] {
  if (!requiresApplication(plan)) return [];
  return [
    "מה קובע המסמך בסוגיה, כולל תנאים וחריגים מהותיים עם הפניה למקומם במסמך.",
    "יישום הדין על ההוראות שנמצאו, עם אסמכתה משפטית והסבר לגבולות ההשוואה. בפסיקה נדרשת תמיכה בהנמקה, מעבר לתקציר או לתוצאה.",
  ];
}

export function planBrief(plan: TaskPlan): string {
  return [
    "דרישות התוצר המחייבות. שמור כל דרישה גם אם נדרשת החלפת כלי. אין להסיק עובדות מתכנית העבודה.",
    JSON.stringify({ kind: plan.kind, requirements: plan.requirements, jurisdictions: plan.jurisdictions,
      as_of: plan.as_of, documents: plan.document_scope, target_words: plan.target_words,
      word_limit: plan.word_limit, count_footnotes: plan.count_footnotes }),
    ...applicationChecks(plan),
    ...(plan.clarifications?.length ? ["עדכוני המשתמש לבקשה, לפי סדר מסירתם", JSON.stringify(plan.clarifications)] : []),
    "בכל סבב זהה את הפער המהותי הבא וסגור אותו. אם נותר פער, ציין אותו במפורש. אל תסמן השלמה כאשר חסר תוצר.",
    "הפרד בין עובדה במסמך, כלל משפטי, טענה של בעל דין, דעת מיעוט ויישום למקרה. בדוק חריגים ותוקף למועד שהתבקש.",
    plan.external_search || plan.search_scope
      ? "בציטוט פסיקה זהה החלטה וערכאה, מה נפסק והיכן. חפש גם פסיקה מאוחרת או מבחינה כשנדרש. בחקיקה בדוק תחילה, תיקונים והוראות מעבר."
      : "הסבר מה עולה מהמסמך ללא קביעה על הדין או על תוקף ההסדר. הבא בסיס נפרד לכל הוראה לפני שילובן.",
    plan.search_scope === "corpus" ? "חפש במאגר המקומי בלבד, ללא גישה לרשת." :
    plan.external_search ? "" : "הסתמך רק על הקבצים שסופקו. אין להשתמש במקורות חיצוניים.",
  ].filter(Boolean).join("\n");
}

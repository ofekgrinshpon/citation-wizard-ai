/** A model-supplied pinpoint is a search hint, never a verified citation. */
import { judgmentIndex, type JudgmentPassage } from "../evidence/judgmentPassages.ts";
import type { BibliographicMetadata } from "../shared/bibliographic.ts";
import { canonicalDocketIdsOf } from "../shared/primitives.ts";
import { denseForm, type SpanMatchResult } from "./spanMatch.ts";

export const JUDICIAL_BASES = [
  "holding", "obiter", "dissent", "argument", "order", "background", "quoted_precedent", "summary", "unknown",
];
export interface LocatedEvidence {
  span: string;
  locator?: string;
  context?: string;
  judgment?: Pick<JudgmentPassage, "role" | "judge" | "dissent"> & {
    bound: boolean; caption?: BibliographicMetadata["judgment"];
  };
}

/**
 * Re-bind a span which passed the existing PDF noise check. Recover source
 * punctuation (including decimal points) and line breaks before checking
 * support. Never choose the first of several occurrences for attribution.
 */
function bodySlice(body: string, match: SpanMatchResult): string | undefined {
  const quote = match.verified_span;
  if (match.status === "exact") return quote;
  const needle = denseForm(quote);
  if (!needle) return undefined;
  const dense = denseForm(body);
  const at = dense.indexOf(needle);
  if (at < 0 || dense.indexOf(needle, at + 1) !== -1) return undefined;
  let start = -1, cursor = 0;
  // Map UTF-16 offsets back to the original text. If normalization expanded
  // a ligature or combined marks, the final equality check still must pass.
  for (const m of body.matchAll(/[\p{L}\p{N}]/gu)) {
    if (cursor === at) start = m.index;
    cursor += m[0].length;
    if (cursor >= at + needle.length) {
      const candidate = body.slice(start, m.index + m[0].length);
      return start >= 0 && denseForm(candidate) === needle ? candidate : undefined;
    }
  }
  return undefined;
}

// Only printed headings can establish the location of a statutory quote.
// A citation to another section in continuous text is not a heading.
const HEADING = /^[ \t]*(?:סעיף[ \t]+(\d{1,3}[א-ת]?)(?=[ \t]*(?:[.:(]|$))|(\d{1,3}[א-ת]?)(?=[ \t]*(?:\.(?!\d)|\()))/gmu;
export function hasStatuteHeading(body: string): boolean {
  return /^[ \t]*(?:חוק|פקודת|תקנות|צו)[ \t־-]/mu.test(body.slice(0, 1400));
}
function statuteLocator(body: string, start: number, end: number): string | undefined {
  if (!hasStatuteHeading(body)) return;
  const lo = Math.max(0, start - 3000);
  const region = body.slice(lo, end);
  const last = [...region.matchAll(HEADING)].at(-1);
  if (!last || (lo && last.index === 0) || lo + last.index! > start) return;
  const section = last[1] ?? last[2];
  const afterNumber = last.index! + last[0].length;
  const subs = [...region.slice(afterNumber).matchAll(/(?:^\s*\.?|\n|\.\s+)\s*\(\s*([א-ת]{1,2})\s*\)/gu)];
  const sub = subs.at(-1);
  // A quotation spanning multiple subsections is pinned to its parent only.
  const within = sub && lo + afterNumber + sub.index! + sub[0].indexOf("(") <= start + 1;
  return "סעיף " + section + (within ? "(" + sub[1] + ")" : "");
}

export function locateEvidence(
  body: string, match: SpanMatchResult, index = judgmentIndex(body),
): LocatedEvidence | null {
  const recovered = bodySlice(body, match);
  // A punctuation-insensitive match must not turn 1.5 into 15. Use the
  // exact body wording for support or request a less ambiguous excerpt.
  if (!recovered && match.status === "dense") return null;
  const span = recovered ?? match.verified_span;
  const at = body.indexOf(span);
  const unique = at >= 0 && body.indexOf(span, at + 1) < 0;
  const judicial = index.blocks.length > 0;
  const passage = judicial && unique ? index.forSpan(span) : undefined;
  const end = at + span.length;
  return {
    span,
    context: unique ? body.slice(Math.max(0, at - 400), end + 400).slice(0, 1200) : undefined,
    locator: judicial ? passage?.locator : unique ? statuteLocator(body, at, end) : undefined,
    judgment: judicial
      ? { bound: !!passage, role: passage?.role ?? "unknown", judge: passage?.judge, dissent: passage?.dissent }
      : undefined,
  };
}

// Separate a claim about a court's rule from a report about one litigant,
// a minority opinion, a quoted precedent, or the disposition of one appeal.
const ATTRIBUTED = /(?:טענ[תהו]|טען|טוע[נן]|גרס[תוה]?|לשיטת|לגישת|דעת (?:ה)?מיעוט|בדעת מיעוט|(?:השופט|הנשיא)ת? [^.!?]{1,35}(?:סבר|ציי[נן]|הציע)|בדעת[וה] החולקת|אמרת אגב|למעלה מן הצורך|ציטט|צוטט|בתקציר|בתמצית|במיני[־ -]רציו)/u;
const RULING = /(?:הלכ[הת]|כלל (?:ה)?משפטי|הדין (?:קובע|מחייב)|(?:קבע[הו]?|נקבע|פסק[הו]?|נפסק|הכריע[הו]?)\s+(?:כי|ש)|הפסיקה מחייבת|יש חובה|(?:חובה|נדרש|יש) ל(?:תת|מסור|הודיע)|\b(?:held that|holding|binding precedent)\b)/iu;
const RESULT = /(?:הערעור|העתירה|התביעה|הבקשה|הערר)(?:ים|ות)? (?:נדח|התקבל|נמחק)|(?:דח[הו]|קיבל[הו]?) את (?:הערעור|העתירה|התביעה|הבקשה)/u;

/** Guard against an overly permissive positive verdict, not a replacement
 * for the semantic check. Structural role markers can veto, never promote. */
export function attributionFailure(
  evidence: LocatedEvidence,
  proposition: string,
  basis: string | undefined,
): string | undefined {
  const role = evidence.judgment;
  if (!role) return;
  // A precedent quoted in the reasons of a different judgment is not a
  // holding of that precedent proved by direct access to its text.
  if (basis === "holding" && role.caption) {
    const attributed = canonicalDocketIdsOf(proposition.split(/(?:נקבע|נפסק|הוכרע|קבע בית המשפט)/u)[0]);
    const actual = role.caption.dockets.flatMap(canonicalDocketIdsOf);
    if (attributed.length && actual.length && !attributed.some(id => actual.includes(id))) {
      return "ההליך המיוחס להכרעה שונה מההליך המזוהה בכותרת. יש לייחס את הציטוט למקור שבו נקרא.";
    }
  }
  const holding = RULING.test(proposition) && !ATTRIBUTED.test(proposition) && !RESULT.test(proposition);
  if ((role.role === "argument" || role.role === "headnote" || role.dissent) &&
      !ATTRIBUTED.test(proposition) && !RESULT.test(proposition)) {
    return "הקטע דורש ייחוס מפורש לטענת הצד, לתמצית או לעמדת המיעוט.";
  }
  if (holding && (basis !== "holding" || !evidence.context)) {
    return "לא אומתה הלכה בהנמקה מזוהה. יש להציג קטע ייחודי מהנימוקים או לדייק את הייחוס.";
  }
  if (basis === "holding" && (!role.bound || role.dissent || !["reasoning", "unknown"].includes(role.role))) {
    return "הקטע מדעת מיעוט, תמצית, טענות, רקע או תוצאה בלבד. אינו מבסס הלכה של בית המשפט.";
  }
}

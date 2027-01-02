/**
 * Structural hints from the acquired judgment itself. A role describes WHERE
 * a span occurs. It does not identify a holding, a majority, or a precedent.
 * Offsets refer to the same canonical body the verifier reads. No index is
 * shared between documents, persisted, or used as an authority identity.
 */
import { QUOTE_LIMITS } from "./quotable.ts";
import { stripHebrewPrefix } from "../vendor/hebrewFts.ts";

export type JudgmentRole = "reasoning" | "headnote" | "argument" | "background" | "order" | "unknown";
export interface JudgmentPassage {
  start: number;
  end: number;
  role: JudgmentRole;
  judge?: string;
  paragraph?: string;
  locator?: string;
  dissent?: boolean;
}

const DECISION = /^פ\s*ס\s*ק[\s־–-]*ד\s*י\s*ן(?:\s*[.:]|$)/u;
const JUDGE = /^(?:כבוד\s+)?((?:השופטת?|הנשיא(?:ה)?|המשנה לנשיא(?:ה)?|סג(?:ן|נית) הנשיא(?:ה)?)\s+(?:\(בדימ['׳]?\)\s+)?[א-ת'׳"״‘’ .־-]{2,55}?)(?:\s*\(ב?(?:דעת )?מיעוט\))?\s*:?$/u;
const DISSENT = /^(?:ב?דעת מיעוט|חוות דעת מיעוט)(?:\s*[:.-]|$)/u;
const REASONS = /^(?:דיון(?: והכרעה| משפטי| לגופו של עניין)?|הכרעה|ניתוח משפטי|הנמקה|המסגרת (?:הנורמטיבית|המשפטית)|מן הכלל (?:אל ה|ל)פרט|יישום|נימוקי(?:ם| ההכרעה| פסק הדין))(?:\s*[:–.-]|$)/u;
const HEADNOTE = /^(?:מיני[\s־–-]*רציו|תקציר(?: פסק הדין)?|תמצית פסק הדין|ראשי פרקים|הלכות שנפסקו)(?:\s*[:–.-]|$)/u;
const ARGUMENTS = /^(?:(?:עיקרי |תמצית )?טענות (?:בעלי הדין|הצדדים|המערער\S*|המשיב\S*|העותר\S*|המבקש\S*|התובע\S*|הנתבע\S*)(?: בהליך (?:הראשון|הנוכחי|השני))?|טענות בערעור)(?:\s*[:–.-]|$)/u;
const BACKGROUND = /^(?:רקע(?: עובדתי| והליכים קודמים)?|העובדות|עיקרי העובדות|ההליכים הקודמים|(?:פסק הדין|הערעור) (?:הראשון|השני)|פסק דינו של בית משפט קמא|השתלשלות העניינים)(?:\s*[:–.-]|$)/u;
const ORDER = /^(?:סוף (?:דבר|פסוק)|אשר על כן|התוצאה|סיכום ותוצאה|הוחלט (?:כאמור|כמוצע|פה אחד)|ניתן היום|(?:הערעור|הבקשה|העתירה|התביעה) (?:נדח[הת]|מתקבל[ת]?)|.{0,65}אציע לחבר(?:י|יי|ותיי) (?:לקבל|לדחות|כי))(?:[.,:\s]|$)/u;

/** Strip presentation markup only for recognizing headings, never the quote. */
function structuralLine(raw: string) {
  const s = raw.trim();
  if (s.length > 160) return s;
  return s.replace(/^#{1,6}\s*/u, "").replace(/^(?:\*\*|__)\s*(.+?)\s*(?:\*\*|__)$/u, "$1").trim();
}

function judgeHeading(line: string): string | undefined {
  if (line.length > 90 || line.endsWith(".") || / (?:פסק|קבע|אמר|ציין|דחה|סבר|הציע|כתב|חלק)/u.test(line)) return;
  return JUDGE.exec(line)?.[1].trim();
}

export function looksLikeJudgment(body: string): boolean {
  const head = body.slice(0, 16_000);
  const court = /(?:^|\n)\s*ב?בית (?:ה?משפט (?:העליון|המחוזי|השלום|לענייני|לתעבורה)|הדין (?:הארצי|האזורי|לעבודה))/u.test(head);
  const docket = /(?:^|\s)\d{1,6}[/-](?:\d\d-)?\d{2,4}(?!\d)/u.test(head);
  const lines = head.split("\n").map(structuralLine);
  const decision = lines.some(s => DECISION.test(s));
  const opinion = lines.some(s => judgeHeading(s));
  return (court && docket && (decision || opinion || lines.some(s => REASONS.test(s) || HEADNOTE.test(s)))) ||
    (decision && (opinion || (docket && lines.some(s => REASONS.test(s)))));
}

// Hebrew numerals, with typographic or ASCII punctuation. A date, docket,
// stray page number or a word ending a sentence is not a paragraph heading.
const MARKER = /^(?:פסקה\s+)?(?:\(([א-ת\d׳'״"“”]{1,5})\)|([א-ת\d׳'״"“”]{1,5})\s*[.)])(?:\s+|(?=[א-ת])|$)/u;
function paragraphLabel(raw: string): string | undefined {
  if (/^[1-9]\d{0,3}$/.test(raw)) return raw;
  const letters = raw.replace(/[׳'״"“”]/gu, "");
  if (!letters || !/^[קרשת]?(?:ט[וז]|[יכלמנסעפצ]?[א-ט]?)$/u.test(letters)) return;
  return letters.length > 1 ? letters.slice(0, -1) + "״" + letters.slice(-1) : letters;
}

function blockRole(line: string, section: JudgmentRole): JudgmentRole {
  if (section === "headnote") return section;
  if (ORDER.test(line)) return "order";
  if (/^ערעור על פסק /u.test(line)) return "background";
  if (/^(?:לטענת |נטען,? כי |(?:לשיטת|מטעם|לגרסת) (?:המערער|המשיב|העותר|המבקש|התובע|הנתבע)|(?:המערער|המשיב|העותר|המבקש|התובע|הנתבע)\S* (?:טענ|טוע|גרס|סבור))/u.test(line)) return "argument";
  if (/^(?:לאחר (?:שעיינתי|שבחנתי)|לדעתי|מסקנתי היא|אני סבור|סבורני|דין הערעור |בענייננו,|איני מקבל)/u.test(line)) return "reasoning";
  return section;
}

function sectionRole(s: string): JudgmentRole | undefined {
  if (REASONS.test(s)) return "reasoning";
  if (ARGUMENTS.test(s)) return "argument";
  if (BACKGROUND.test(s)) return "background";
  if (ORDER.test(s)) return "order";
}

function passages(body: string): JudgmentPassage[] {
  const out: JudgmentPassage[] = [];
  let section: JudgmentRole = "unknown";
  let judge: string | undefined, dissent: boolean | undefined;
  let inDecision = false;
  let pendingMarker = false;
  function open(start: number, role: JudgmentRole, paragraph?: string) {
    if (out.length) out[out.length - 1].end = start;
    out.push({ start, end: body.length, role, paragraph, judge, dissent });
  }
  for (const match of body.matchAll(/[^\n]+/g)) {
    const line = structuralLine(match[0]);
    if (!line) continue;
    const start = match.index!;
    const name = judgeHeading(line);
    const afterMarker = pendingMarker;
    pendingMarker = false;
    if (DECISION.test(line) || HEADNOTE.test(line)) {
      inDecision = DECISION.test(line);
      judge = undefined;
      dissent = undefined;
      section = inDecision ? "unknown" : "headnote";
      open(start, section);
      continue;
    }
    if (name && (inDecision || line.endsWith(":"))) {
      inDecision = true;
      judge = name;
      dissent = line.includes("מיעוט") || undefined;
      section = "unknown";
      open(start, section);
      continue;
    }
    if (section === "headnote") continue;
    const mark = MARKER.exec(line);
    const bareNumeral = /^[א-ת]{1,2}["״][א-ת]$/u.test(line);
    const paragraph = mark ? paragraphLabel(mark[1] || mark[2]) : bareNumeral ? paragraphLabel(line) : undefined;
    const content = paragraph ? line.slice(mark?.[0].length ?? line.length) : line;
    const heading = sectionRole(content);
    if (DISSENT.test(content)) dissent = true;
    if (heading) {
      inDecision = true;
      section = heading;
    }
    const role = blockRole(content, section);
    if (mark?.[1] && /^[א-ת]/u.test(mark[1]) && /^\d/.test(out.at(-1)?.paragraph ?? "")) {
      // (א) inside a numbered paragraph is a sub-item, not a new opinion paragraph.
      continue;
    }
    if (paragraph) {
      // Numeric party lists in the caption are not judicial paragraphs.
      open(start, role, inDecision ? paragraph : undefined);
      pendingMarker = !content;
    } else if (afterMarker) {
      // PDF/HTML often place the marker on a line by itself.
      const p = out[out.length - 1];
      p.role = role;
      p.dissent = dissent;
    } else if (heading || DISSENT.test(content) || !out.length) {
      open(start, role);
    } else if (role !== section && role !== out[out.length - 1].role) {
      // Keep a newly introduced party submission separate from the
      // preceding court analysis even without a numbered heading.
      open(start, role);
    }
  }
  // Numbering often restarts with each opinion. Never invent a unique
  // locator when the same number appears twice under one judge.
  const count = new Map<string, number>();
  const key = (p: JudgmentPassage) => [p.judge, p.paragraph].join("|");
  for (const p of out) if (p.paragraph) count.set(key(p), (count.get(key(p)) ?? 0) + 1);
  for (const p of out) {
    if (p.paragraph && count.get(key(p)) === 1) {
      p.locator = "פסקה " + p.paragraph + (p.judge ? " (" + p.judge + ")" : "");
    }
  }
  return out;
}

export function judgmentIndex(body: string) {
  const blocks = looksLikeJudgment(body) ? passages(body) : [];
  return {
    hasReasoning: blocks.some(p => p.role === "reasoning" && !p.dissent && p.end - p.start >= 40),
    forSpan(verbatim: string): JudgmentPassage | undefined {
      const text = verbatim.trim();
      if (!text || !blocks.length) return;
      const at = body.indexOf(text);
      if (at < 0 || body.indexOf(text, at + 1) >= 0) return;
      return blocks.find(p => at >= p.start && at + text.length <= p.end);
    },
    blocks,
  };
}

export function hasJudgmentReasoning(body: string): boolean {
  return judgmentIndex(body).hasReasoning;
}

export function judgmentPassageForSpan(body: string, verbatim: string): JudgmentPassage | undefined {
  return judgmentIndex(body).forSpan(verbatim);
}

function dense(s: string): string {
  return s.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

// Route explicit paragraph requests separately from statute section numbers.
// Accept both the displayed locator and common short forms like פס׳ כ"ד.
export function paragraphRequest(locator?: string) {
  const s = locator?.trim();
  if (!s) return;
  const match = /^(?:(?:פסקה|פסקת|פס[׳']?)\s+)?\(?([א-ת\d׳'״"“”]{1,5})[.)]?(?:\s+(.+))?$/u.exec(s);
  if (!match) return;
  const paragraph = paragraphLabel(match[1]);
  if (!paragraph) return;
  const judge = match[2]?.replace(/^(?:לפסק (?:דינ[וה] של |הדין של )?|של )?\(?/u, "").replace(/\)$/, "");
  return { paragraph, judge };
}

export function judgmentLocator(input: { locator?: string; query?: string; find?: string[] }) {
  if (input.locator) return input.locator;
  const single = input.query || (input.find?.length === 1 && input.find[0]);
  return typeof single === "string" && /^(?:פסקה|פס[׳']?)\s+/u.test(single.trim()) && paragraphRequest(single) ? single : undefined;
}

export function judgmentLocatorKey(locator?: string): string | undefined {
  const p = paragraphRequest(locator);
  if (p) return "paragraph:" + p.paragraph + "|" + dense(p.judge || "");
}

export function judgeMatches(name: string | undefined, requested: string) {
  // "לוי" is a surname, not the suffix of "הלוי".
  const words = (name ?? "").split(/\s+/u);
  return words.some((_, i) => dense(words.slice(i).join(" ")) === dense(requested));
}

function termsForSearch(terms: string[]) {
  const queries = terms.slice(0, 8).map(s => String(s ?? "").trim().slice(0, 240)).filter(Boolean);
  const phrases = [...new Set(queries.map(dense).filter(t => t.length >= 2))];
  const words = [...new Set(queries.flatMap(s => s.split(/[^\p{L}\p{N}]+/u))
    .map(stripHebrewPrefix).filter(w => w.length >= 3 && !/^(?:הדין|דין|בית|משפט|פסק|לפי|האם|בין|שלו)$/u.test(w)))].slice(0, 20);
  return { phrases, words };
}

interface WindowOptions { window?: number; max?: number; locator?: string; served?: string[] }

/**
 * Scan the bounded body, not just the first occurrence of each term. A
 * candidate cannot cross a paragraph/role boundary and never exceeds the
 * stored quote ceiling. Overlap catches phrases near the edge of a window.
 * Undefined delegates to ordinary retrieval. [] is an explicit miss.
 */
export function judgmentWindows(body: string, terms: string[], opts: WindowOptions = {}): string[] | undefined {
  const { blocks } = judgmentIndex(body);
  if (!blocks.length) return;
  const request = paragraphRequest(judgmentLocator({ locator: opts.locator, find: terms }));
  const role = terms.length === 1 ? sectionRole(String(terms[0] ?? "").trim()) : undefined;
  const { phrases, words } = termsForSearch(terms);
  const width = Math.min(opts.window ?? QUOTE_LIMITS.MAX_CHARS, QUOTE_LIMITS.MAX_CHARS);
  const step = Math.max(1, Math.floor(width * 0.75));
  const candidates: { text: string; score: number; start: number; block: JudgmentPassage }[] = [];
  const prior = new Set(opts.served);
  for (const p of blocks) {
    if (role && p.role !== role) continue;
    if (request && (request.paragraph !== p.paragraph || !p.locator ||
      (request.judge && !judgeMatches(p.judge, request.judge)))) continue;
    const roleScore = p.role === "reasoning" && !p.dissent ? 100 : p.role === "unknown" ? 8 : 0;
    for (let i = p.start; i < p.end && width >= 40; i += step) {
      const end = Math.min(i + width, p.end);
      let text = body.slice(i, end);
      if (i > p.start && !/\s/.test(body[i - 1])) text = text.replace(/^\S+/, "");
      if (end < p.end && !/\s/.test(body[end])) text = text.replace(/\S+$/, "");
      text = text.trim();
      if (text.length >= 40) {
        const compact = dense(text);
        const hits = phrases.filter(s => compact.includes(s)).length;
        const partial = words.filter(s => compact.includes(s)).length;
        if (request || role || !phrases.length || hits || partial) {
          const score = roleScore + (hits ? 40 : 0) + 3 * hits + partial + (prior.has(text) ? 0 : 2);
          candidates.push({ text, score, start: i, block: p });
        }
      }
      if (end === p.end) break;
    }
  }
  const rank = (a: typeof candidates[number], b: typeof candidates[number]) =>
    b.score - a.score || a.start - b.start;
  // Prefer the best hit from each distinct paragraph before further
  // windows from the same one, without promoting submissions over reasons.
  const seen = new Set<JudgmentPassage>();
  for (const candidate of candidates.sort(rank)) {
    if (seen.has(candidate.block)) candidate.score -= 35;
    seen.add(candidate.block);
  }
  candidates.sort(rank);
  const chosen: typeof candidates = [];
  const fingerprints = new Set<string>();
  for (const candidate of candidates) {
    const key = dense(candidate.text.replace(MARKER, ""));
    if (fingerprints.has(key) || chosen.some(prev =>
      prev.block === candidate.block && Math.abs(candidate.start - prev.start) < width)) continue;
    fingerprints.add(key);
    chosen.push(candidate);
    if (chosen.length >= (opts.max ?? 3)) break;
  }
  if (!chosen.length && !request && !phrases.length) return;
  return chosen.map(c => c.text);
}

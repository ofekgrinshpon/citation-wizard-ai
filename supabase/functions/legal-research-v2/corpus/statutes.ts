/**
 * Statute navigation over the stored text, including single-line imports.
 * Offsets are half-open UTF-16 ranges in that exact revision. No rewriting,
 * date inference or claim of legal effect. Keep ambiguous keys out of lookup.
 */
export type Provision = { section: string; subsection: string; start: number; end: number };
type Heading = { section: string; start: number; after: number };
type OnAmbiguity = (section: string, subsection: string) => void;

/** Share the exact target syntax between the index lookup and the body reader. */
export function provisionKey(section: string, sub = ""): [string, string] {
  const m = /^(?:סעיף\s+)?([1-9]\d{0,2}(?:[א-ת]{1,2}\d{0,2})?)((?:\s*\([א-ת\d]{1,5}\)){0,2})$/u.exec(section.trim());
  if (!m || (m[2] && sub)) throw new Error("Invalid section");
  const path = m[2] ? [...m[2].matchAll(/\(([א-ת\d]+)\)/gu)].map(t => t[1]).join("/") : sub.trim();
  if (path && !/^[א-ת\d]{1,5}(?:\/[א-ת\d]{1,5})?$/u.test(path)) throw new Error("Invalid subsection");
  return [m[1], path];
}

// No year, decimal or range. A dot is mandatory inside a flattened line.
const HEADING = /(?:^|\s)([1-9]\d{0,2}(?:[א-ת]{1,2}\d{0,2})?)[ \t]*(?:(\.)(?=\s|\()|(?=\(|[:–]))/gu;
const ITEM = /\([ \t]*((?:[א-ת]|[יכלמנסעפצ][א-ט]|ט[וז])\d{0,2}|[1-9]\d{0,2}[א-ת]?)\s*\)/gu;
// Distinguish a sentence ending in a reference from the next heading.
const REFERENCE = /(?:^|[\s(,;:])ו?[ובכלמשה]{0,3}(?:סעי[ףפ](?:ים|י)?|תקנ(?:ה|ות|ת)|פרט(?:ים)?|פסק(?:ה|אות|ת)|כלל|סימן|חלק|פרק|עמוד|עמ[׳']|מספר|מס[׳']|תיקון|נספח|תוספת|טופס|לוח|טבלה|גיל|יום|עד|לפי|ראו|להלן)(?:[\s־–-]+קט(?:ן|נה|נים|נות))?(?:\s+\d{1,3}[א-ת]{0,2})?[\s־–-]*$/u;
const RANGE = /(?:סעיפים|תקנות|פרטים|פסקאות)\s+[\d,א-ת\s()–־-]{1,80}(?:[,–־-]|\sאו)\s*$/u;
// In flattened imports, the last gazette page before the body or contents
// can look like a section. Require a Hebrew year and page-list syntax.
const GAZETTE = /(?:^|\s)ה?ת[א-ת״"׳']{2,6}\s*,\s*(?:\d{1,4}[א-ת]?\s*,\s*){0,6}$/u;
const DIVISION = /(?:[.;\]]\s{1,12}|\n[ \t]{0,12})(?:פרק|חלק|סימן)\s+[א-ת](?:[״"]?[א-ת])?[׳']?\s*:\s*(?=[א-ת])/u;
const LIST = /(?:כדלקמן|כמפורט להלן|כל אלה|מאלה|הבאים|הבאות|האלה|להלן|המסמכים|הפרטים)\s*[:–-]\s*$/u;
const AMENDMENT = /(?:יבואו?|ייווסף|יתווסף|תיווסף|יוחלף)\s*[:–-]/u;
const APPENDIX = /(?:^|[.;\n]\s{0,8})(?:(?:\[תיקון:[^\]\n]{1,90}\]\s*)?תוספת(?:\s+(?:ראשונה|שנייה|שניה|שלישית|רביעית|חמישית))?(?=\s*(?:\(|\n|:))|(?:נתקבל|התקבל) בכנסת ביום|הערות שוליים|קישורים חיצוניים|אזהרה\s*:\s*המידע בוויקיטקסט|אוחזר מתוך)/u;

function trimEndAt(text: string, end: number, floor: number): number {
  while (end > floor && /\s/u.test(text[end - 1])) end--;
  return end;
}

function sectionHeadings(text: string, warnings: Set<string>): Heading[] {
  const heads: Heading[] = [];
  let listNumber: number | undefined;
  for (const m of text.matchAll(HEADING)) {
    const start = m.index! + (m[0].startsWith(m[1]) ? 0 : 1);
    const after = m.index! + m[0].length;
    const before = text.slice(Math.max(0, start - 120), start);
    const lineStart = /(?:^|\n)[ \t]*(?:סעיף[ \t]+)?$/u.test(before);
    if (!lineStart && !m[2]) continue;
    const tail = text.slice(after, after + 100).trimStart();
    if (!/^(?:[א-ת״׳([\p{Quotation_Mark}]|[:–]\s*[א-ת])/u.test(tail)) continue;
    const label = lineStart && /סעיף[ \t]+$/u.exec(before);
    if (!label && (REFERENCE.test(before) || RANGE.test(before) || GAZETTE.test(before))) continue;
    if (/(?:יבואו?|ייווסף|יתווסף|תיווסף|יוחלף)\s*[:–-]\s*$/u.test(before)) {
      warnings.add("embedded_amendment");
      continue;
    }
    if (LIST.test(before) || (listNumber !== undefined && Number(m[1]) === listNumber + 1 && !label)) {
      listNumber = Number(m[1]);
      warnings.add("numbered_list");
      continue;
    }
    listNumber = undefined;
    heads.push({ section: m[1], start: label ? start - label[0].length : start, after });
    if (heads.length > 10_000) {
      warnings.add("too_many_sections");
      return [];
    }
  }

  // A contents list may repeat real headings. Require an actual restart
  // rather than selecting the last occurrence of every duplicated number.
  const toc = /תוכן (?:ה)?עניינים/u.exec(text.slice(0, Math.min(10_000, heads[0]?.start ?? 0)));
  if (toc && heads.length) {
    warnings.add("table_of_contents");
    const restart = heads.findIndex((h, i) => i > 0 && h.section === heads[0].section);
    if (restart >= 0) return heads.slice(restart);
    if (!/(?:פרק|חלק|סימן)\s+[א-ת]/u.test(text.slice(toc.index, heads[0].start))) return [];
  }
  return heads;
}

type Marker = { key: string; start: number; numeric: boolean; before: string };

// The schema indexes two levels. Keep a third-level list in its containing
// passage without promoting (א)(1)(ב) to (ב). Require a list introduction,
// consecutive labels starting at one, and a return to the child numbering.
function ordinal(key: string) {
  if (/^\d+$/u.test(key)) return Number(key);
  return key.length === 1 ? "אבגדהוזחטי".indexOf(key) + 1 : 0;
}

function nestedListEnd(marks: Marker[], at: number, childKey: string): number | null {
  if (!/[:–—-]\s*$/u.test(marks[at].before) || ordinal(marks[at].key) !== 1) return at;
  let i = at;
  while (i < marks.length && marks[i].numeric === marks[at].numeric &&
      ordinal(marks[i].key) === i - at + 1) i++;
  if (i - at < 2 || !ordinal(childKey) || i === marks.length ||
      marks[i].numeric === marks[at].numeric || ordinal(marks[i].key) !== ordinal(childKey) + 1) return null;
  return i;
}

function items(text: string, head: Heading, end: number, warnings: Set<string>, ambiguous?: OnAmbiguity): Provision[] {
  const body = text.slice(head.after, end);
  if (AMENDMENT.test(body)) {
    warnings.add("embedded_amendment");
    return [];
  }
  const marks: Marker[] = [];
  let previousEnd: number | undefined;
  for (const m of body.matchAll(ITEM)) {
    const start = head.after + m.index!;
    const after = start + m[0].length;
    if (m.index && previousEnd !== start && !/[\s\]]/u.test(text[start - 1])) continue;
    const before = text.slice(Math.max(head.after, start - 96), start);
    if (REFERENCE.test(before) || /(?:[א-ת]\d*|\d+[א-ת]*)\)\s*[-–־]\s*$/u.test(before)) continue;
    // Punctuation or end-of-section immediately after a marker is normally
    // a citation. A child list, quoted definition or repeal is valid content.
    if (!/^[א-ת\d׳״([\p{Quotation_Mark}\p{Extended_Pictographic}]/u.test(text.slice(after, Math.min(end, after + 100)).trimStart())) continue;
    const key = m[1];
    const numeric = /^\d/u.test(key);
    marks.push({ key, start, numeric, before });
    if (marks.length > 2_000) {
      warnings.add("too_many_subsections");
      return [];
    }
    previousEnd = after;
  }
  const spans: Provision[] = [];
  let parent: Provision | undefined;
  let child: Provision | undefined;
  let numericParent = false;
  for (let i = 0; i < marks.length; i++) {
    const { key, start, numeric, before } = marks[i];
    if (!parent) numericParent = numeric;
    const nested = parent !== undefined && numeric !== numericParent;
    // A numeric parenthesis inside prose can simply repeat a quantity.
    if (numeric && (!parent || (nested && !child)) && !/^1[א-ת]?$/u.test(key) &&
      !/(?:^|\n)[ \t]*$/u.test(before)) continue;
    if (!nested && child) {
      const next = nestedListEnd(marks, i, child.subsection.split("/")[1]);
      if (next === null) {
        warnings.add("ambiguous_nested_list");
        ambiguous?.(head.section, "");
        return [];
      }
      if (next > i) {
        i = next - 1;
        continue;
      }
    }
    if (child) child.end = trimEndAt(text, start, child.start);
    if (!nested && parent) parent.end = trimEndAt(text, start, parent.start);
    const subsection = nested ? parent!.subsection + "/" + key : key;
    const span = { section: head.section, subsection, start, end };
    spans.push(span);
    if (nested) child = span;
    else {
      parent = span;
      child = undefined;
    }
  }
  const duplicates = repeated(spans.map(s => s.subsection));
  if (!duplicates.size) return spans;
  warnings.add("duplicate_subsection");
  for (const key of duplicates) ambiguous?.(head.section, key);
  return spans.filter(s => !duplicates.has(s.subsection) && !duplicates.has(s.subsection.split("/")[0]));
}

function repeated(keys: string[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const k of keys) {
    if (seen.has(k)) duplicates.add(k);
    seen.add(k);
  }
  return duplicates;
}

/** The optional listener describes rejected paths so a caller can distinguish
 * missing from ambiguous. It never reintroduces rejected spans into the index. */
export function indexProvisions(raw: string, ambiguous?: OnAmbiguity): { spans: Provision[]; warnings: string[] } {
  const spans: Provision[] = [];
  const warnings = new Set<string>();
  // Length-preserving parse view. Always slice the original for display.
  const view = raw.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u00a0]/gu, " ").replace(/\r/gu, "\n");
  const appendix = APPENDIX.exec(view);
  const text = appendix ? view.slice(0, appendix.index + 1) : view;
  const heads = sectionHeadings(text, warnings);
  const duplicates = repeated(heads.map(h => h.section));
  if (duplicates.size) warnings.add("duplicate_section");
  for (const section of duplicates) ambiguous?.(section, "");
  for (const [i, head] of heads.entries()) {
    if (duplicates.has(head.section)) continue;
    const next = heads[i + 1]?.start ?? text.length;
    const division = DIVISION.exec(text.slice(head.after, next));
    const end = trimEndAt(text, division ? head.after + division.index + 1 : next, head.after);
    spans.push({ section: head.section, subsection: "", start: head.start, end });
    spans.push(...items(text, head, end, warnings, ambiguous));
  }
  if (!spans.length) warnings.add("no_sections");
  return { spans, warnings: [...warnings] };
}

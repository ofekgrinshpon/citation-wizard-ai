/** Derived discovery keys, never proof that a particular authority was read.
 * The original caption, citation and dates remain untouched. */
import { CASE_TYPE_PREFIXES } from "../../_shared/caseTypePrefixes.ts";
import { PREFIX_TABLE } from "../vendor/docketDetection.ts";

type Docket = { number: string; proceeding: string };
interface JudgmentRow {
  title: string;
  citation?: string | null;
  case_number?: string | null;
  decision_date?: string | null;
  content: string;
}

function clean(value: string) {
  return value.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "")
    .replace(/[‐‑‒–—−־]/gu, "-").replace(/["'״׳‘’“”]+/gu, '"')
    .replace(/(\d)\s*([/-])\s*(?=\d)/gu, "$1$2").trim();
}

const letters = (s: string) => s.replace(/[\s"׳״']/gu, "").toLowerCase();
const types = new Map(CASE_TYPE_PREFIXES.map(p => [letters(p), letters(p)]));
for (const p of PREFIX_TABLE) {
  for (const name of [...p.he, ...(p.en ?? [])]) types.set(letters(name), letters(p.canonicalHe));
}

function serial(raw: string): string | null {
  const m = /^(\d{1,6})([/-])(?:(\d{1,2})\2)?(\d{2}|\d{4})$/u.exec(raw);
  if (!m || !+m[1] || (m[3] && (+m[3] < 1 || +m[3] > 12))) return null;
  if (m[4].length === 4 && (+m[4] < 1948 || +m[4] > new Date().getUTCFullYear())) return null;
  const year = m[4].slice(-2);
  return m[3] ? [+m[1], m[3].padStart(2, "0"), year].join("-") : +m[1] + "/" + year;
}

// Require the entire lookup key. A malformed file number or a cited case
// embedded in an unrelated phrase must not become a shorter matching key.
const typed = /^([א-ת]{1,6}(?:\s*"\s*[א-ת]{1,5})?|[a-z]{1,12})\s*(?:\([^()\d]{1,45}\)\s*)?(\d[\d/-]*)(?=$|[\s,;:])/iu;
function parseKey(raw: string): Docket | null {
  if (raw.length > 160) return null;
  const key = clean(raw);
  const hit = typed.exec(key);
  if (hit && hit[0] !== key) return null;
  const proceeding = hit ? types.get(letters(hit[1])) : "";
  const number = serial(hit ? hit[2] : key);
  return number && proceeding !== undefined ? { number, proceeding } : null;
}

export function docketKey(raw: string): string | null {
  return parseKey(raw)?.number ?? null;
}

export function proceedingKey(raw: string): string {
  if (raw.length > 160) return "";
  return parseKey(raw)?.proceeding || types.get(letters(clean(raw))) || "";
}

// PDF extraction can place the number first and flip the prefix around
// the gershayim. Only recognise dictionary entries, never reverse prose.
function caption(line: string, fromBody: boolean): Docket[] {
  line = line.replace(/^ב?בית המשפט העליון\s+/u, "").replace(/^פסק[- ]דין (?:בתיק )?/u, "");
  const prefix = typed.exec(line);
  const reverse = fromBody && !prefix
    ? /^(\d[\d/-]*)\s*([א-ת]{1,5})\s*"\s*([א-ת]{1,5})(?=$|[\s,;:])/u.exec(line) : null;
  if (!prefix && !reverse) return [];
  const number = serial(prefix ? prefix[2] : reverse![1]);
  if (!number) return [];
  const names: string[] = prefix ? [letters(prefix[1])] :
    [reverse![2] + reverse![3], reverse![3] + reverse![2], [...(reverse![2] + reverse![3])].reverse().join("")];
  const keys = new Set(names.map(n => types.get(n)).filter((v): v is string => !!v));
  const matches = [...keys].map(proceeding => ({ number, proceeding }));
  // An explicit list in a single caption must not silently collapse to its first case.
  const rest = line.slice((prefix || reverse)![0].length);
  const next = rest.match(/^\s*(?:[,;&+]|\sו-?)\s*(?:ו-?)?\s*(.+)$/u)?.[1];
  if (next && matches.length) {
    const extra = typed.exec(next);
    const additional = extra ? parseKey(extra[0]) : parseKey(next.split(/\s/u)[0]);
    if (additional) matches.push({ number: additional.number, proceeding: additional.proceeding || matches[0].proceeding });
  }
  return matches;
}

function headerDockets(raw: string): Docket[] {
  const matches: Docket[] = [];
  for (const rawLine of raw.slice(0, 1200).split(/\r?\n/u).slice(0, 15)) {
    const line = clean(rawLine);
    if (!line) continue;
    const current = caption(line, true);
    if (!current.length && /^(?:ב?בית (?:ה?משפט|ה?דין)|בשבתו כבית|.*?העליון המשפט בבית$)/u.test(line)) continue;
    if (!current.length) break;
    matches.push(...current);
  }
  return matches;
}

function yearOf(input: string): number | null {
  const years = (input.length === 4 ? [+input] : [1900 + +input, 2000 + +input])
    .filter(y => y >= 1948 && y <= new Date().getUTCFullYear());
  return years.length === 1 ? years[0] : null;
}

function dayKey(raw: string): string | null {
  const parts = /^(\d{1,2})\s*([./-])\s*(\d{1,2})\s*\2\s*(\d{4}|\d{2})$/u.exec(raw);
  if (!parts) return null;
  const year = yearOf(parts[4]);
  if (!year) return null;
  const day = +parts[1], month = +parts[3];
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.getUTCMonth() === month - 1 && value.getUTCDate() === day && value.getTime() <= Date.now()
    ? value.toISOString().slice(0, 10) : null;
}

function signedDay(row: JudgmentRow, docket: Docket | undefined, warnings: string[]): string | null {
  // Only isolated signing lines in the closing block can supply a date.
  // A footer, hearing date or the appealed decision is not a fallback.
  const tail = row.content.slice(-2500);
  const lines = (row.content.length > tail.length ? tail.slice(tail.indexOf("\n") + 1) : tail)
    .split(/\r?\n/u).map(clean);
  const signature = /^(?:נית(?:ן|נה|נו)(?: והודע[הו]?)?,?\s+(?:היום|ביום)|היום,?\s+נית(?:ן|נה|נו))(?=[\s,:.]|$)|היום,?\s+נית(?:ן|נה|נו)[.\s]*$/u;
  const anchors = lines.filter(line => signature.test(line));
  if (!anchors.length) { warnings.push("missing_decision_date"); return null; }
  const dates = anchors[0].match(/(?<!\d)\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*(?:\d{4}|\d{2})(?!\d|[./-]\d)/gu) ?? [];
  if (anchors.length > 1 || dates.length > 1) { warnings.push("ambiguous_decision_date"); return null; }
  const date = dates[0];
  if (!date) { warnings.push("invalid_decision_date"); return null; }
  const iso = dayKey(date);
  // Between the date and the signature only allow punctuation and a short
  // Hebrew calendar date. Do not borrow a nearby appeal deadline.
  const bridge = anchors[0].replace(signature, "").split(date);
  const reversed = signature.exec(anchors[0])!.index !== 0;
  const hebrew = bridge[reversed ? 1 : 0].replace(/[,()[\].":\s-]+/gu, " ").trim();
  const month = /(?:^| )ב?(?:תשרי|(?:מר)?חשו?ון|כסלו|טבת|שבט|אדר|ניסן|אייר|סיון|סיוון|תמוז|אב|אלול)(?: |$)/u;
  if (!iso || (reversed && /[א-ת0-9]/u.test(bridge[0])) ||
      (hebrew && (!/^[א-ת ]{2,32}$/u.test(hebrew) || !month.test(hebrew)))) {
    warnings.push("invalid_decision_date");
    return null;
  }
  const segments = docket?.number.split(/[/-]/u);
  if (segments) {
    const filed = yearOf(segments[segments.length - 1]);
    const year = +iso.slice(0, 4);
    if (filed && (filed > year || (filed === year && segments.length === 3 && +segments[1] > +iso.slice(5, 7)))) {
      warnings.push("date_before_filing");
      return null;
    }
  }
  const supplied = row.decision_date?.trim();
  const titleDate = row.title.match(/\((\d{1,2}[./-]\d{1,2}[./-]\d{4})\)\s*$/u)?.[1];
  if ((supplied && supplied !== iso && dayKey(supplied) !== iso) || (titleDate && dayKey(titleDate) !== iso)) {
    warnings.push("decision_date_conflict");
  }
  return iso;
}

export function judgmentFacts(row: JudgmentRow): { dockets: Docket[]; decisionDate: string | null; warnings: string[] } {
  const warnings: string[] = [];
  const field = row.case_number && parseKey(row.case_number);
  if (row.case_number && !field) warnings.push("invalid_case_number");
  const header = headerDockets(row.content);
  const candidates = [
    ...header,
    ...caption(clean(row.title.slice(0, 400)), false),
    ...caption(clean(row.citation?.slice(0, 400) ?? ""), false),
    ...(field ? [field] : []),
  ];
  const numbers = new Set(candidates.map(d => d.number));
  const proceedings = new Set(candidates.map(d => d.proceeding).filter(Boolean));
  const dockets: Docket[] = [];
  if (!numbers.size) warnings.push("missing_docket");
  else if (numbers.size > 1 || proceedings.size > 1) warnings.push("ambiguous_docket");
  else {
    dockets.push({ number: candidates[0].number, proceeding: [...proceedings][0] || "" });
    if (!header.length) warnings.push("docket_from_metadata_only");
    if (!proceedings.size) warnings.push("unknown_proceeding");
  }
  return { dockets, decisionDate: signedDay(row, dockets[0], warnings), warnings };
}

/** Court qualifiers are part of a query. Keep a strict caption match and
 * decline a conflicting qualifier instead of falling back to a bare number. */
export function courtQualifier(label: string): string | null {
  const match = clean(label).match(/^[א-תa-z" ]{1,16}\(([^()\d]{1,45})\)\s*\d/iu);
  return match ? match[1].replace(/"/gu, "").replace(/\s+/gu, " ").trim() : null;
}

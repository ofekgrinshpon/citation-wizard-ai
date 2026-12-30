/**
 * Quick citation preflight only. Both hosts use the same original text and
 * UTF-16 offsets. No classification, lookup, normalization or billing here.
 */
import { CASE_TYPE_PREFIX_RE } from "./caseTypePrefixes.ts";
import { extractLocationChains } from "./citationPure/caseLocations.ts";
import { extractCountryChains } from "./citationPure/countryLookup.ts";

export const QUICK_MAX_LENGTH = 32_000;
export const QUICK_MAX_PARTS = 100;

export type QuickPart = { text: string; kind: "source" | "ibid" | "supra" | "unknown" };

// Compare Word's typographic punctuation without rewriting the user's text
// or moving the UTF-16 boundaries sent for confirmation.
const stripCue = (text: string) => text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
  .replace(/[’‘]/gu, "'").replace(/[“”]/gu, '"')
  .replace(/^\s*(?:(?:ראו(?: גם)?|השוו|see(?: also)?)[:\s]+)?/iu, "");

// The slash in an explicitly identified EU instrument is not a court docket.
// A year/number alone or an article discussing the GDPR is not such evidence.
export function isEuRegulation(text: string): boolean {
  return /^(?:(?:(?:commission|council|delegated|implementing)\s+)*regulation\s*\((?:EU|EC|EEC|EU,?\s*Euratom)\)|(?:general data protection regulation|GDPR)(?=\s*(?:$|[.,(]|art(?:icle)?s?\b|regulation\b|סעיף|ס['׳]))|תקנ[תה]\s+(?:האיחוד האירופי|\(EU\)|ה[-־]?GDPR)(?:\s|$))/iu.test(stripCue(text));
}

const IBID = /^(?:שם(?=$|[.,:]|\s+(?:\d|[בכל]?(?:סע?['׳]|סעי[ףפ]|פס['׳]|פיסק|פסק|עמ['׳]|עמוד|תקנ|פרק|חלק|ה["״]ש)|at\b))|ibid(?:em)?\b|id\.(?=$|[\s,]))/iu;
const SUPRA = /(?:^|[,\s])(?:לעיל\s+(?:ה["״׳']?ש|הערה)(?=$|[\s,.:\d])|(?:supra|infra)\s+(?:note\b|n\.))/iu;
const beginsReference = (text: string) => IBID.test(text) || text.search(SUPRA) === 0;
const SEMI = /[;؛]/u;
const LETTER = /[\p{L}\p{N}]/u;
const brackets: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const quotes: Record<string, string> = {
  '"': '"', "״": "״", "׳": "׳", "“": "”", "„": "”", "«": "»", "'": "'", "‘": "’",
};

type Gap = { start: number; end: number; semicolon: boolean; line: boolean; uncertain: boolean };

// Semicolons are field separators in labelled book, chapter and journal
// input. A repeated field starts a new block. A following unlabelled item
// (e.g. a law, a case caption or a short reference) is outside the block.
const FIELD = /^(authors?|book(?: title)?|title|chapter(?: title)?|article(?: title)?|journal|editors?|translators?|collection|in|edition|volume|publisher(?: status)?|(?:original )?year|pages?|first page|pinpoint|section|paragraph)\s*:\s*\S/iu;
const WORK_FIELD = /^(?:book|title|chapter|article|journal|collection|in)$/;

function keepStructuredSpans(text: string, gaps: Gap[]): Gap[] {
  const separators = gaps.filter(g => g.semicolon || g.line);
  if (!separators.length) return gaps;
  const protectedAt = new Uint8Array(text.length);
  if (text.includes(":")) {
    const keys = new Set<string>();
    let start = 0, end = 0;
    const flush = () => {
      if (keys.size >= 2 && [...keys].some(key => WORK_FIELD.test(key))) protectedAt.fill(1, start, end);
      keys.clear();
    };
    for (let i = 0; i <= separators.length; i++) {
      const at = separators[i - 1]?.end ?? 0;
      const until = separators[i]?.start ?? text.length;
      const key = FIELD.exec(text.slice(at, until))?.[1].toLowerCase()
        .replace(/^(author|editor|translator|page)s$/u, "$1").replace(/ title$/u, "");
      if (!key || keys.has(key)) flush();
      if (!key) continue;
      if (!keys.size) start = at;
      keys.add(key);
      end = until;
    }
    flush();
  }
  // Reuse the existing report-chain readers. Parallel locations of a
  // single decision do not create additional work or billable positions.
  if (/\d/u.test(text) && /[a-z]/iu.test(text)) {
    for (const country of ["US", "UK"] as const) {
      for (const chain of extractLocationChains(text, country)) {
        if (chain.locations.length + Number(!!chain.neutral) > 1) protectedAt.fill(1, chain.start, chain.end);
      }
    }
    for (const country of ["AU", "CA"] as const) {
      for (const chain of extractCountryChains(text, country)) {
        if (chain.tokens.length > 1 && chain.tokens.filter(t => t.type === "neutral").length <= 1)
          protectedAt.fill(1, chain.start, chain.end);
      }
    }
  }
  return gaps.filter(g => !protectedAt[g.start]);
}

/** Protect balanced spans, including nested groups. An unfinished group cannot
 * hide a fresh line containing a stand-alone reference in a pasted PDF. */
function scan(text: string) {
  const depth = new Int32Array(text.length + 1);
  const stack: { index: number; close: string; quote: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = stack[stack.length - 1];
    // Do not read the punctuation in בג״ץ, ה"ש, O'Neil or נ' as delimiters.
    const prevWord = LETTER.test(text[i - 1] ?? "");
    const nextWord = LETTER.test(text[i + 1] ?? "");
    if (top?.quote) {
      if (c !== top.close || (prevWord && nextWord) || text[i - 1] === "\\") continue;
    } else if (quotes[c] && !prevWord && text[i - 1] !== "\\") {
      stack.push({ index: i, close: quotes[c], quote: true });
      continue;
    } else if (brackets[c]) {
      stack.push({ index: i, close: brackets[c], quote: false });
      continue;
    } else if (c !== top?.close) {
      continue;
    }
    depth[top.index]++;
    depth[i + 1]--;
    stack.pop();
  }
  // Preserve matrix parameters and entity escapes in a copied hyperlink.
  for (const link of text.matchAll(/https?:\/\/\S*[^\s;؛]/giu)) {
    depth[link.index]++;
    depth[link.index + link[0].length]--;
  }
  let visible = "";
  for (let i = 0; i < text.length; i++) {
    if (i) depth[i] += depth[i - 1];
    visible += depth[i] ? " " : text[i];
  }
  const gaps: Gap[] = [];
  for (const match of text.matchAll(/[;؛\s]+/gu)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!start || end === text.length || depth[start]) continue;
    const line = /[\r\n\u2028\u2029]/u.test(match[0]);
    const semicolon = SEMI.test(match[0]);
    const uncertain = stack.length > 0 && stack[0].index < start;
    gaps.push({ start, end, semicolon, line, uncertain });
  }
  return { gaps: keepStructuredSpans(text, gaps), visible };
}

/** Recompute the kind after a manual edit. An unknown may be kept for review
 * without calling a formatter, but an existing backlink cannot be made paid. */
export function classifyQuickPart(text: string): QuickPart["kind"] {
  const clean = stripCue(text).trim();
  if (!LETTER.test(clean)) return "unknown";
  if (IBID.test(clean)) return "ibid";
  if (SUPRA.test(clean) && SUPRA.test(scan(clean).visible)) return "supra";
  return "source";
}

const LEGAL_START = /^(?:(?:הצעת\s+)?חוק(?:[־–-]יסוד)?|פקודת|תקנות|צו|אמנה|פסק[־ -]דין|מאמר|ספר|עניין|(?:ס['׳]|סעיף)\s*\d[^;\n]{0,40}ל(?:חוק|פקוד[תה])|(?:\d+\s+)?U\.S\.C\.|\[\d{4}\]\s+[A-Z]{2,}|https?:\/\/\S+)(?=\s|:|$)/iu;
const DOCKET_START = new RegExp(`^(?:${CASE_TYPE_PREFIX_RE.source})\\s*(?:\\([^)]+\\)\\s*)?\\d+[/-]\\d+`, "u");
const CAPTION = /\s(?:נ['׳]|נגד|vs?\.?)\s+\p{L}/iu;
const YEAR = /(?:^|[\s,(־–-])(?:18|19|20)\d\d(?=[\s.,)]|$)/u;
const CONTINUATION = /^(?:[,(]|\d+\s*(?:[.,]|$)|(?:ב?(?:ס['׳]|סעיף|פס['׳]|פסקה|עמ['׳]|עמוד)|כרך|volume|vol\.|chapter|number|no\.|art\.|at|p\.)\s)/iu;

function evidence(text: string) {
  const clean = stripCue(text);
  const kind = classifyQuickPart(clean);
  const reference = kind === "ibid" || kind === "supra";
  const docket = DOCKET_START.test(clean);
  const caption = CAPTION.test(clean);
  const labelled = FIELD.test(clean) && /[;؛\r\n]/u.test(clean);
  const legal = isEuRegulation(clean) || LEGAL_START.test(clean) || docket || caption || labelled;
  const year = YEAR.test(clean);
  const title = /(?:^|\s)["״“«][^"״”»]+["״”»]/u.test(clean);
  return { reference, legal, year, title, caption, docket, strong: reference || legal || year || title };
}

type Span = { start: number; end: number; part: QuickPart };
function suggest(raw: string, gaps: Gap[]): Span[] {
  const dividers = gaps.filter((g) => {
    if (g.semicolon || g.line) return true;
    // A sentence can end right before or after a short reference. Do not
    // split at the period in a reporter abbreviation or an author initial.
    if (raw[g.start - 1] !== ".") return false;
    const after = stripCue(raw.slice(g.end, g.end + 80));
    const before = stripCue(raw.slice(Math.max(0, g.start - 120), g.start).split(/[;؛\n]/u).pop()!.trim());
    const beginsSource = LEGAL_START.test(after) || DOCKET_START.test(after) || isEuRegulation(after);
    return beginsReference(after) || (beginsSource && (IBID.test(before) || SUPRA.test(before)));
  });
  const spans: Span[] = [];
  let start = 0;
  let ambiguous = false;
  let recovered = false;
  const finish = (end: number) => {
    const text = raw.slice(start, end);
    const type = classifyQuickPart(text);
    spans.push({ start, end, part: { text, kind: ambiguous && type === "source" ? "unknown" : type } });
    ambiguous = false;
  };
  let left = evidence(raw.slice(0, dividers[0]?.start));
  for (let i = 0; i < dividers.length; i++) {
    const gap = dividers[i];
    const next = raw.slice(gap.end, dividers[i + 1]?.start);
    const right = evidence(next);
    const wrappedCaption = !gap.semicolon && left.docket && !left.caption && right.caption && !right.docket;
    const decisionLabel = gap.line && !gap.semicolon && (left.docket || left.caption) && /^פסק[־ -]דין[.:]?$/u.test(next);
    const continuation = wrappedCaption || decisionLabel || (!right.reference && !right.legal && CONTINUATION.test(next));
    const repeat = left.reference || right.reference;
    // A new author/title ending in a parenthesised year after a statute is
    // stronger evidence than a statute's own wrapped year or gazette details.
    const separateWork = gap.line && left.legal && right.year &&
      /^\p{L}{2,}\s+\p{L}{2,}\s+.+\((?:18|19|20)\d{2}\)\.?$/u.test(next.trim());
    // A line wrap in a title, author block, statute or journal cover isn't
    // a boundary. A semicolon is stronger, but still needs evidence.
    const split = gap.uncertain && !recovered
      ? gap.line && right.reference
      : !continuation && (repeat || separateWork ||
        (left.strong && right.strong && (gap.semicolon || right.legal || (left.year && right.year))) ||
        (gap.semicolon && (left.legal || right.legal)));
    if (split) {
      if (gap.uncertain && right.reference) recovered = true;
      if (!left.strong && !repeat) ambiguous = true;
      finish(gap.start);
      start = gap.end;
      left = right;
      ambiguous = !right.strong && !repeat;
    } else {
      // Don't silently route two possible sources as a single paid item.
      if (gap.semicolon || (!continuation && (right.legal || (left.legal && right.year && right.title)))) ambiguous = true;
      if (!left.strong || right.year) left = right;
    }
  }
  if (raw.length) finish(raw.length);
  return spans;
}

function cleanInput(raw: string) {
  let start = 0, end = raw.length;
  while (start < end && /[;؛\s]/u.test(raw[start])) start++;
  while (end > start && /[;؛\s]/u.test(raw[end - 1])) end--;
  return raw.slice(start, end);
}

export function splitQuickInput(raw: string): QuickPart[] {
  const text = cleanInput(raw);
  return suggest(text, scan(text).gaps).map((s) => s.part);
}

export function isQuickReview(raw: string, parts: QuickPart[]): boolean {
  return parts.length > 1 || (parts.length === 1 && (parts[0].kind !== "source" || isEuRegulation(cleanInput(raw))));
}

/** Exact source order and coverage. Ignore only the original inter-item
 * whitespace and semicolons. A repeat cannot be split or merged into a source. */
export function validateQuickParts(raw: string, parts: QuickPart[]): boolean {
  if (typeof raw !== "string" || raw.length > QUICK_MAX_LENGTH || !Array.isArray(parts) ||
      !parts.length || parts.length > QUICK_MAX_PARTS) return false;
  const text = cleanInput(raw);
  const { gaps } = scan(text);
  const byStart = new Map(gaps.map((g) => [g.start, g]));
  const refs = new Map<number, number>();
  let start = 0;
  for (const part of parts) {
    if (!part || typeof part.text !== "string" || !part.text || !text.startsWith(part.text, start)) return false;
    const kind = classifyQuickPart(part.text);
    if (part.kind !== kind && !(part.kind === "unknown" && kind === "source")) return false;
    const end = start + part.text.length;
    if (kind === "ibid" || kind === "supra") refs.set(start, end);
    if (end === text.length) start = end;
    else {
      const gap = byStart.get(end);
      if (!gap) return false;
      start = gap.end;
    }
  }
  if (start !== text.length) return false;
  return suggest(text, gaps).every(({ part, start, end }) =>
    (part.kind !== "ibid" && part.kind !== "supra") || refs.get(start) === end);
}

/** Suggested manual cuts are in the caller's input coordinate space. */
export function quickCutPoints(text: string): Array<{ start: number; end: number }> {
  const { gaps } = scan(text);
  const refs = suggest(text, gaps).filter(({ part }) => part.kind === "ibid" || part.kind === "supra");
  let index = 0;
  return gaps.filter(({ start, uncertain, line }) => {
    while (refs[index]?.end <= start) index++;
    return (!uncertain || line) && !(refs[index]?.start < start);
  }).map(({ start, end }) => ({ start, end }));
}

/** An optional proposal contains only the starts of later items in the exact
 * raw string. Ignore invalid offsets rather than using text authored by AI. */
export function quickPartsAtOffsets(raw: string, offsets: number[]): QuickPart[] | null {
  if (!Array.isArray(offsets) || offsets.length >= QUICK_MAX_PARTS) return null;
  const text = cleanInput(raw);
  const base = raw.indexOf(text);
  const gaps = new Map(scan(text).gaps.map((g) => [g.end + base, g]));
  const parts: QuickPart[] = [];
  let start = 0;
  for (const offset of offsets) {
    const gap = gaps.get(offset);
    if (!gap || gap.start <= start || gap.uncertain && !gap.line) return null;
    const slice = text.slice(start, gap.start);
    parts.push({ text: slice, kind: classifyQuickPart(slice) });
    start = gap.end;
  }
  const last = text.slice(start);
  parts.push({ text: last, kind: classifyQuickPart(last) });
  return validateQuickParts(raw, parts) ? parts : null;
}

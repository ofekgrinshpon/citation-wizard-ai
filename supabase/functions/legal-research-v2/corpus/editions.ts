/** A document's form is distinct from the period for which its text was
 * checked. No date in a filename, title or scrape record determines coverage. */
export const editions = ["original", "historical", "consolidated", "amendment", "unknown"] as const;
export type Edition = typeof editions[number];
const amendment = /\s*\(\s*תיקון(?:\s+[^()]*)?\s*\)\s*$/u;
const amending = /^(?:חוק\s+לתיקון|תיקון)\s+/u;
const consolidated = /\s*[[(]\s*נוסח\s+(?:משולב|מעודכן)\s*[\])]\s*$/u;
const historical = /\s*[[(]\s*נוסח\s+(?:היסטורי|ליום\s+\d{1,4}[-./]\d{1,2}[-./]\d{1,4})\s*[\])]\s*$/u;
const original = /\s*[[(]\s*נוסח\s+מקורי\s*[\])]\s*$/u;

function normalize(title: string): string {
  return title.normalize("NFC")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[\u05be\u2010-\u2015]/gu, "-")
    .replace(/\s+/gu, " ").trim();
}

function cleanTitle(title: string): string {
  return normalize(title).replace(/(?:,\s*|\s+)(?:ה?ת[א-ת"'׳״]{2,6}\s*-\s*)?(?:18|19|20)\d{2}\s*[*]?$/u, "").trim();
}

/** Preserve meaningful qualifiers, e.g. חוק החוזים (חלק כללי). */
export function lawKey(title: string): string {
  let key = cleanTitle(title);
  for (const tag of [historical, consolidated, original, amendment, amending]) key = key.replace(tag, "");
  return cleanTitle(key).replace(/['"׳״]/gu, "").replace(/\s*-\s*/gu, "-").trim();
}

export function classifyEdition(title: string, sourceUrl?: string | null): {
  lawKey: string | null; edition: Edition; warnings: string[];
} {
  const label = cleanTitle(title);
  const key = lawKey(title);
  const warnings: string[] = [];
  const usable = key.length >= 4 && key.length <= 500 && /[א-ת]/u.test(key);
  if (!usable) warnings.push("unidentified_law");
  let edition: Edition = "unknown";
  if (amendment.test(label) || amending.test(label) || /\(\s*תיקון(?:\s|\))/u.test(label)) {
    edition = "amendment";
  } else if (historical.test(label)) {
    edition = "historical";
  } else if (original.test(label)) {
    edition = "original";
  } else if (consolidated.test(label) || /^https:\/\/he\.wikisource\.org\/wiki\//u.test(sourceUrl ?? "")) {
    edition = "consolidated";
  } else if (/^https:\/\/fs\.knesset\.gov\.il\/(\d{1,2})\/law\/\1_lsr_\d+\.[Pp][Dd][Ff](?:#page=\d+)?$/u.test(sourceUrl ?? "")
      && /^(?:חוק|פקודת|תקנות)(?:[-\s])/u.test(label)) {
    edition = "original";
  }
  if (edition === "unknown") warnings.push("edition_unknown");
  if (edition === "amendment") warnings.push("separate_amending_text");
  return { lawKey: usable ? key : null, edition, warnings };
}

export function requireDate(date: string): string {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) throw new Error("Expected YYYY-MM-DD");
  const parsed = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("Invalid calendar date");
  }
  return date;
}

/** Keep specific amendment numbers and version dates in addition to the
 * broad family key. "תיקון" alone intentionally requests the whole family. */
export function editionDetail(title: string): string | null {
  const cleaned = cleanTitle(title).replace(/['"׳״]/gu, "");
  const id = cleaned.match(/\(\s*תיקון\s+([^()]+)\s*\)/u)?.[1];
  if (id) return "amendment/" + id.trim().replace(/^מס(?:פר)?\.?\s+/u, "");
  const day = cleaned.match(/נוסח\s+ליום\s+(\d{1,4}[-./]\d{1,2}[-./]\d{1,4})/u)?.[1];
  return day ? "copy/" + day.replace(/[./]/gu, "-") : null;
}

/** A year identifies the act, never its period of effect. A date inside a
 * version qualifier or a date mentioned in the body isn't a title year. */
export function titleYear(label: string): number | null {
  // A printed version qualifier may follow a dated act. Strip only
  // version labels, never an amendment or an unrelated parenthesis.
  const title = normalize(label).replace(historical, "").replace(consolidated, "").replace(original, "").trim();
  const bare = cleanTitle(title);
  const suffix = title.slice(bare.length);
  return suffix ? Number(suffix.match(/(?:18|19|20)\d{2}/u)?.[0]) || null : null;
}

function comparable(label: string) {
  // Unlike lawKey, retain ALL edition labels and amendment numbers.
  return cleanTitle(label).replace(/["'׳״]/gu, "").replace(/\s*-\s*/gu, "-");
}

export type YearBasis = "catalogue" | "heading" | "corroborated" | "conflict" | "unknown";

/** Match the opening title, including any qualifier. On Wikisource there
 * are two labels on the same line: page name and the document heading.
 * Do not search the body for years, citations or later references. */
export function identifyTitle(title: string, content: string) {
  const supplied = titleYear(title);
  const original = normalize(title);
  const key = comparable(title);
  const prefix = normalize(content.slice(0, 1200));
  const wiki = /^(?:class="mw-parser-output">\s*)?הורדה מתוך ויקיטקסט, מאגר הטקסטים החופשי\s+(.{1,500}?)\s+מתוך\s+(.+)$/u.exec(prefix);
  const start = wiki?.[2] ?? prefix;
  const heading = /^(.{2,500}?(?:,\s*|\s+)(?:ה?ת[א-ת"'׳״]{2,6}\s*-\s*)?(?:18|19|20)\d{2})(?=\s|\*|$)/u.exec(start)?.[1];
  const samePage = !wiki || (comparable(wiki[1]) === key && titleYear(wiki[1]) === supplied);
  const matches = !!heading && !!key && samePage && comparable(heading) === key;
  const fromBody = matches ? titleYear(heading) : null;
  let basis: YearBasis = "unknown";
  if (supplied && fromBody && supplied !== fromBody) basis = "conflict";
  else if (supplied && fromBody) basis = "corroborated";
  else if (supplied) basis = "catalogue";
  else if (fromBody) basis = "heading";
  const warnings: string[] = [];
  if (wiki && (!samePage || (heading && !matches))) warnings.push("unmatched_page_heading");
  if (basis === "conflict") warnings.push("title_year_conflict");
  return {
    fullTitle: matches && basis !== "conflict" ? heading : original,
    year: basis === "conflict" ? null : supplied ?? fromBody,
    basis, warnings,
  };
}

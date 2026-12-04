/** Pure article parsing shared by the client and edge lookup. No I/O or formatting. */
import { extractWorkIdentifiers, normalizeDoi, normalizeWorkUrl } from "./workIdentifiers.ts";
import { authorNameParts, compatiblePersonNames } from "./citationPure/authorNames.ts";
export type ArticleFields = Record<string, string>;
export interface ArticleRecord {
  fields: ArticleFields;
  structured: boolean;
}

const YEAR = /\b(?:1[6-9]|20)\d{2}\b/;
const NAME = /^[\p{Lu}][\p{L}.'’-]*(?:\s+(?:[\p{Lu}][\p{L}.'’-]*|and|&|de|del|van|von|da|di|la|le|et|al\.)){0,18}$/u;
const TUPLE = /^(\d{1,4})\s+([A-Z][A-Za-z.&'’ -]+?)\s+(\d{1,5})(?:\s*[-–]\s*\d+)?(?:\s*,\s*(\d+(?:\s*[-–]\s*\d+)?))?\s*\(((?:1[6-9]|20)\d{2})\)/;

export function articleKey(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function clean(value: string): string {
  return value.trim().replace(/^["“”]+|["“”.,;]+$/g, "").trim();
}

function plausibleJournal(value: string): boolean {
  return /[A-Za-z]{2,}/.test(value) && /\.|Law|Journal|Rev|Stud|Econ|Legal/i.test(value);
}

function isAuthorList(value: string): boolean {
  return value.split(/,\s*/).every((name) => NAME.test(name.replace(/^(?:and|&)\s+/, "")));
}

/**
 * Recognize a copied journal cover, not generic multiline prose or a decision.
 * Require a journal heading (possibly clipped), volume, issue and a standalone
 * publication date, followed by an unambiguous one-line title and byline.
 * The clipped heading is not safe to bind as the journal's authoritative name.
 */
export function parseForeignJournalCover(raw: string): ArticleFields | null {
  const lines = raw.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 6 || lines.length > 12 ||
      !/^[A-Za-z][A-Za-z &'’.:-]{1,100}\b(?:Law Review|Law Journal|Journal|Review|Quarterly)$/i.test(lines[0])) return null;
  const volume = /^Vol(?:ume)?\.?[ \t]+([1-9]\d{0,3})$/i.exec(lines[1]);
  if (!volume || !/^(?:Number|Issue|No\.)[ \t]+[1-9]\d{0,2}(?:[ \t].*)?$/i.test(lines[2])) return null;
  const date = /^(\d{1,2})[-–/](\d{1,2})[-–/]((?:1[6-9]|20)\d{2})$/.exec(lines[lines.length - 3]);
  if (!date || Math.min(+date[1], +date[2]) < 1 || Math.min(+date[1], +date[2]) > 12 ||
      Math.max(+date[1], +date[2]) > 31) return null;
  const title = clean(lines[lines.length - 2]);
  const authors = clean(lines[lines.length - 1].replace(/^by[ \t]+/i, ""));
  if (title.length > 220 || !/^[A-Z]/i.test(title) ||
      !/[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(title) ||
      !authors.includes(" ") || authors.length > 160 || !isAuthorList(authors) ||
      articleKey(authors) === articleKey(title)) return null;
  return { articleTitle: title, authors, volume: volume[1], year: date[3] };
}

/** Preserve explicit fields even when the complete Bluebook parser declines. */
export function parseForeignArticleInput(raw: string): ArticleFields {
  const identifiers = extractWorkIdentifiers(raw);
  const fields: ArticleFields = {
    ...(identifiers.doi ? { doi: identifiers.doi } : {}),
    ...(identifiers.sourceUrl ? { sourceUrl: identifiers.sourceUrl } : {}),
  };
  const cover = parseForeignJournalCover(raw);
  if (cover) return { ...fields, ...cover };
  let text = identifiers.text;
  const pin = text.match(/(?:,?\s+)(?:at\s+)?\b(?:pp?\.?|pages?)\s*(\d+(?:\s*[-–]\s*\d+)?)(?=\s*(?:[.,;]|\(|$))/i);
  if (pin) {
    fields.pinpoint = pin[1].replace(/\s*[-–]\s*/g, "–");
    text = text.slice(0, pin.index) + text.slice((pin.index ?? 0) + pin[0].length);
  }
  // A terminal publication year is explicit; a year embedded in a title is not.
  const year = text.match(/(?:\(\s*|,\s*)((?:1[6-9]|20)\d{2})\s*\)?[.,;\s]*$/);
  if (year) fields.year = year[1];
  // Full or partial publication coordinates after the title. Tolerate one
  // stray period at the volume/journal boundary in user input only.
  const publication = text.match(/,\s*(\d{1,4})(?:\s*\.\s*|\s+)([A-Z][A-Za-z.&'’ -]+?)\s+(\d{1,5})(?:\s*[-–]\s*\d+)?(?:\s*,\s*(\d+(?:\s*[-–]\s*\d+)?))?\s*(?:\(((?:1[6-9]|20)\d{2})\))?[.\s]*$/);
  if (publication && plausibleJournal(publication[2])) {
    fields.volume = publication[1];
    fields.journal = publication[2].trim();
    fields.firstPage = publication[3];
    if (publication[4]) fields.pinpoint = publication[4].replace(/\s*[-–]\s*/g, "–");
    if (publication[5]) fields.year = publication[5];
    text = text.slice(0, publication.index);
  } else if (year) {
    text = text.slice(0, year.index);
  }
  if (!fields.journal) {
    const journalVolume = text.match(/,\s*([A-Z][A-Za-z.&'’ -]{2,100}),?\s+vol(?:ume)?\.?\s*(\d{1,4})[.\s]*$/i);
    if (journalVolume && plausibleJournal(journalVolume[1])) {
      fields.journal = journalVolume[1].trim();
      fields.volume = journalVolume[2];
      text = text.slice(0, journalVolume.index);
    }
    const partialPublication = !fields.journal && text.match(/,\s*(?:(\d{1,4})\s+)?([A-Z][A-Za-z.&'’ -]{2,100})[.\s]*$/);
    if (partialPublication && /\b(?:Journal|Review|Quarterly)\b|\b(?:J|L|Rev|Q)\./.test(partialPublication[2])) {
      fields.journal = partialPublication[2].trim();
      if (partialPublication[1]) fields.volume = partialPublication[1];
      text = text.slice(0, partialPublication.index);
    }
  }
  const quoted = text.match(/["“]([^"”]{3,220})["”]/);
  if (quoted) {
    fields.articleTitle = clean(quoted[1]);
    const before = clean(text.slice(0, quoted.index));
    const after = clean(text.slice((quoted.index ?? 0) + quoted[0].length).replace(/^\s*by\s+/i, ""));
    if (isAuthorList(before)) fields.authors = before;
    else if (isAuthorList(after)) fields.authors = after;
  } else {
    const by = text.match(/^(.{3,220}?)\s+by\s+(.+)$/i);
    const comma = text.indexOf(",");
    if (by && isAuthorList(clean(by[2]))) {
      fields.articleTitle = clean(by[1]);
      fields.authors = clean(by[2]);
    } else if (comma > 0 && NAME.test(text.slice(0, comma).trim())) {
      const parts = text.split(",").map((part) => part.trim());
      let titleAt = 1;
      while (titleAt < parts.length - 1 && parts[titleAt].split(/\s+/).length > 1 && NAME.test(parts[titleAt].replace(/^(?:and|&)\s+/, ""))) titleAt++;
      fields.authors = parts.slice(0, titleAt).join(", ");
      fields.articleTitle = clean(parts.slice(titleAt).join(", "));
    } else {
      fields.articleTitle = clean(text);
    }
  }
  if (!fields.articleTitle || !/[A-Za-z]/.test(fields.articleTitle) || fields.articleTitle.length > 240) delete fields.articleTitle;
  return fields;
}

function surnames(authors: string): string[] {
  return authors.replace(/\s+et al\.?$/i, "").split(/\s+(?:and|&)\s+|\s*;\s*|,\s*(?=[A-Z])/)
    .map((name) => articleKey(name).split(" ").filter((word) => !["jr", "sr", "ii", "iii", "iv"].includes(word)).pop() ?? "")
    .filter(Boolean);
}

export function articleAuthorsMatch(evidence: string, authors?: string): boolean {
  if (!authors) return true;
  const tokens = new Set(articleKey(evidence).split(" "));
  return surnames(authors).every((name) => tokens.has(name));
}

/** A result heading must describe this work, not merely contain its words. */
export function articleHeadingMatches(heading: string, title: string): boolean {
  const titleKey = articleKey(title);
  if (!titleKey) return false;
  return articleKey(heading) === titleKey || heading.split(/\s+[—–|]\s+|\s+-\s+/).some((part) => articleKey(part) === titleKey);
}

function titlePattern(title: string): RegExp {
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\p{P}]*")}(?![\\p{L}\\p{N}])`, "giu");
}

function romanNumber(value: string): string {
  if (/^\d+$/.test(value)) return value;
  const digits: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  return String([...value.toUpperCase()].reduce((sum, char, i, all) => sum + ((digits[all[i + 1]] ?? 0) > digits[char] ? -digits[char] : digits[char]), 0));
}

function publicationAtStart(text: string): ArticleFields | null {
  const start = text.replace(/^[\s,;.:"”'’—–|*-]+/, "");
  const tuple = start.match(TUPLE);
  if (tuple && plausibleJournal(tuple[2])) return { volume: tuple[1], journal: tuple[2].trim(), firstPage: tuple[3], year: tuple[5] };
  // Date and issue belong to this immediately adjacent publication line.
  // Do not search later prose for a year (e.g. deposited/indexed metadata).
  const month = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
  const season = "(?:Spring|Summer|Autumn|Fall|Winter)";
  const year = "(?:1[6-9]|20)\\d{2}";
  const day = "(?:0?[1-9]|[12]\\d|3[01])";
  const date = `(?:(?:${month}(?:\\s+${day},?)?|${day}\\s+${month}|${season})\\s+)?${year}(?:[-/](?:0?[1-9]|1[0-2])[-/]${day})?`;
  const publisher = start.match(new RegExp(`^([A-Z][A-Za-z.&'’ -]{1,159}?),?\\s+Vol(?:ume)?\\.?\\s+([IVXLCDM]+|\\d{1,4})(?:,?\\s+(?:No\\.?|Issue)\\s+\\d{1,4}\\.?)?[,\\s]+(?:\\((${date})\\)|(${date})),?\\s+(?:pp?\\.?|Pages)\\s*(\\d{1,5})(?:\\s*(?:--?|[–—])\\s*(\\d{1,5}))?(?=$|[\\s.,;])`, "i"));
  if (publisher && plausibleJournal(publisher[1]) && !/(?:\.{3}|…)/.test(publisher[1])
    && (!publisher[6] || Number(publisher[6]) >= Number(publisher[5]))) {
    return { journal: publisher[1].trim(), volume: romanNumber(publisher[2]), year: (publisher[3] ?? publisher[4]).match(YEAR)![0], firstPage: publisher[5] };
  }
  return null;
}

const MAX_RECORD_TEXT = 16_384;
const MAX_BIBTEX_ENTRY = 8_192;
const MAX_BIBTEX_DEPTH = 16;

/** Find a whole BibTeX entry before interpreting any of its fields. */
function bibtexEnd(text: string, start: number): number | null {
  const braced = text[start] === "{";
  const base = braced ? 1 : 0;
  let depth = base, quoted = false;
  for (let i = start + 1; i < Math.min(text.length, start + MAX_BIBTEX_ENTRY); i++) {
    const char = text[i];
    if (char === "\\") { i++; continue; }
    if (char === '"' && depth === base) quoted = !quoted;
    else if (char === "{") { if (++depth > MAX_BIBTEX_DEPTH) return null; }
    else if (char === "}") {
      if (braced && depth === base && !quoted) return i + 1;
      if (--depth < base) return null;
    } else if (char === ")" && !braced && depth === 0 && !quoted) return i + 1;
  }
  return null;
}

function bibtexLiteral(raw: string): string | null {
  let value = "";
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char === "\\") {
      const escaped = raw[++i];
      // Unknown macros/TeX commands are not facts we can safely reconstruct.
      if (!escaped || !/[{}&%_$#"\\]/.test(escaped)) return null;
      value += escaped;
    } else if (char !== "{" && char !== "}") value += char === "~" ? " " : char;
  }
  return value.replace(/\s+/g, " ").trim();
}

function bibtexFields(body: string): Map<string, string> | null {
  const key = body.match(/^\s*[\w:.+/-]{1,160}\s*,\s*/);
  if (!key) return null;
  const fields = new Map<string, string>();
  let cursor = key[0].length;
  while (cursor < body.length) {
    const field = body.slice(cursor).match(/^([A-Za-z][\w-]{0,63})\s*=\s*/);
    if (!field || fields.size >= 32) return null;
    const name = field[1].toLowerCase();
    if (fields.has(name)) return null; // Even identical duplicates are ambiguous input.
    cursor += field[0].length;
    const start = cursor;
    let raw: string;
    if (body[cursor] === "{" || body[cursor] === '"') {
      const close = body[cursor] === "{" ? "}" : '"';
      let depth = 0;
      cursor++;
      for (; cursor < body.length; cursor++) {
        if (body[cursor] === "\\") { cursor++; continue; }
        if (body[cursor] === close && depth === 0) break;
        if (body[cursor] === "{" && ++depth > MAX_BIBTEX_DEPTH) return null;
        if (body[cursor] === "}" && --depth < 0) return null;
      }
      if (cursor >= body.length || depth !== 0) return null;
      raw = body.slice(start + 1, cursor++);
    } else {
      const number = body.slice(cursor).match(/^\d{1,8}(?=\s*(?:,|$))/);
      if (!number) return null; // No macros, concatenation, or bare prose values.
      raw = number[0];
      cursor += raw.length;
    }
    const value = bibtexLiteral(raw);
    if (value === null) return null;
    fields.set(name, value);
    const delimiter = body.slice(cursor).match(/^\s*(?:,\s*|$)/);
    if (!delimiter) return null;
    cursor += delimiter[0].length;
  }
  return fields;
}

function bibtexAuthors(value: string): string | null {
  const names = value.split(/\s+and\s+/i);
  if (!names.length || names.length > 16) return null;
  const normalized: string[] = [];
  for (const name of names) {
    const parts = name.split(",").map((part) => part.trim());
    const suffix = /^(?:Jr\.?|Sr\.?|II|III|IV)$/i;
    const direct = parts.length === 1 ? parts[0]
      // Some publishers export a literal natural-order byline, including the
      // comma directly before a generational suffix. Do not make it a given name.
      : parts.length === 2 && suffix.test(parts[1]) ? (parts[0].includes(" ") ? `${parts[0]} ${parts[1]}` : "")
      : parts.length === 2 ? `${parts[1]} ${parts[0]}`
      : parts.length === 3 && suffix.test(parts[1]) ? `${parts[2]} ${parts[0]} ${parts[1]}` : "";
    if (!direct || !NAME.test(direct) || /\bet al\b|[;&]/i.test(direct)) return null;
    normalized.push(direct);
  }
  return normalized.join(" and ");
}

function bibtexRecords(text: string, target?: string, identifiers = false): { records: ArticleRecord[]; prose: string } {
  const records: ArticleRecord[] = [];
  const marker = /@[A-Za-z]+\s*[{(]/g;
  let prose = "", copied = 0, count = 0;
  for (let match = marker.exec(text); match; match = marker.exec(text)) {
    // Mask every entry, including non-articles, so a note/reference inside one
    // cannot be reinterpreted by the prose parser as the entry's own metadata.
    prose += text.slice(copied, match.index) + "\n[BibTeX entry]\n";
    const end = ++count <= 16 ? bibtexEnd(text, marker.lastIndex - 1) : null;
    if (end === null) return { records, prose };
    copied = marker.lastIndex = end;
    if (!/^@article\s*[{(]$/i.test(match[0])) continue;
    const fields = bibtexFields(text.slice(match.index + match[0].length, end - 1));
    if (!fields) continue;
    const title = fields.get("title") ?? "", journal = fields.get("journal") ?? "";
    const authors = bibtexAuthors(fields.get("author") ?? "");
    const year = fields.get("year") ?? "", volume = fields.get("volume") ?? "";
    const pages = (fields.get("pages") ?? "").match(/^(\d{1,5})(?:\s*(?:--?|[–—])\s*(\d{1,5}))?$/);
    if ((target && articleKey(title) !== articleKey(target)) || !title || title.length > 240 || !authors
      || (identifiers && (normalizeDoi(title) || /^https?:\/\//i.test(title)))
      || !journal || journal.length > 160 || (!plausibleJournal(journal)
        // A complete, explicitly typed DOI/URL article record can name a
        // non-law journal (e.g. Nature) without a "Journal"/"Review" token.
        && !(identifiers && /^[\p{L}][\p{L}\p{N} .&'’:-]{1,159}$/u.test(journal)))
      || /(?:\.{3}|…)/.test(title + journal + authors)
      || !/^(?:1[6-9]|20)\d{2}$/.test(year) || !/^[1-9]\d{0,3}$/.test(volume)
      || !pages || (pages[2] && Number(pages[2]) < Number(pages[1]))) continue;
    const doi = identifiers ? normalizeDoi(fields.get("doi") ?? "") : undefined;
    const sourceUrl = identifiers ? normalizeWorkUrl(fields.get("url") ?? "") : undefined;
    records.push({ fields: { articleTitle: title, authors, journal, year, volume, firstPage: pages[1],
      ...(doi ? { doi } : {}), ...(sourceUrl ? { sourceUrl } : {}),
    }, structured: false });
  }
  return { records, prose: prose + text.slice(copied) };
}

function publisherByline(value: string): string | null {
  const byline = value.replace(/^(?:by|authors?:)\s+/i, "").trim();
  const names = byline.split(/\s*;\s*|\s+(?:and|&)\s+|,\s*/);
  return byline.length <= 300 && names.length <= 16 && names.every((name) => NAME.test(name))
    && !/\bet al\b|\.{3}|…/i.test(byline) ? byline : null;
}

/** Only presentation punctuation around an exact leading title may be removed. */
function publisherHeading(heading: string, target: string): string {
  const text = heading.replace(/[\t\p{Zs}]+/gu, " ").trim();
  const quote = text[0] === '"' ? '"' : text[0] === "“" ? "”" : "";
  const body = quote ? text.slice(1) : text;
  const title = titlePattern(target).exec(body);
  if (!title || title.index !== 0) return text;
  let after = body.slice(title[0].length);
  if (quote) {
    if (!after.startsWith(quote)) return text;
    after = after.slice(1);
  }
  after = after.replace(/^\.(?=\s|$)/, "");
  return title[0] + after;
}

function publisherRecord(lines: string[], heading: string, target: string, suppliedAuthors?: string): ArticleRecord | null {
  if (/(?:\.{3}|…)/.test(lines[0] ?? "")) return null;
  const hasTitle = articleKey(lines[0] ?? "") === articleKey(target);
  const bylineAt = hasTitle ? 1 : 0;
  const authors = publisherByline(lines[bylineAt] ?? "");
  if (!authors) return null;
  if (!hasTitle) {
    // Search headings sometimes concatenate a title, its byline and an ellipsis.
    // Accept only that complete shape and verify the SAME byline starts the body.
    const title = titlePattern(target).exec(heading);
    if (!title || title.index !== 0) return null;
    const remainder = heading.slice(title[0].length);
    if (/^\s*:/.test(remainder)) return null; // A colon extends the work's title.
    const after = remainder.replace(/^\s*[—–|-]?\s*/, "").replace(/\s*(?:\.{3}|…)\s*$/, "");
    if (!after && /(?:\.{3}|…)/.test(remainder)) return null;
    if (after) {
      const headingAuthors = publisherByline(after);
      if (!headingAuthors || !articleFieldMatches("authors", headingAuthors, authors)) return null;
      if (suppliedAuthors) {
        if (!articleFieldMatches("authors", authors, suppliedAuthors)) return null;
      } else {
        // Without author anchors, a single capitalized phrase could be a
        // subtitle. Require an explicit multi-author byline for concatenation.
        const names = authors.split(/\s*;\s*|\s+(?:and|&)\s+|,\s*/);
        if (names.length < 2 || names.some((name) => articleKey(name).split(" ").length < 2)) return null;
      }
    }
  }
  const fields = publicationAtStart(lines.slice(bylineAt + 1, bylineAt + 5).join("\n"));
  return fields && !/(?:\.{3}|…)/.test(fields.journal)
    // Semicolons delimit publisher metadata names, not citation authors.
    // Normalize only this evidence; supplied author strings still win on merge.
    ? { fields: { ...fields, articleTitle: target, authors: authors.replace(/\s*;\s*/g, " and ") }, structured: false } : null;
}

/** Join soft wraps only inside an already bounded publisher metadata block. */
function normalizedPublisherRecord(lines: string[], heading: string, anchors: ArticleFields): ArticleRecord | null {
  // New recovery must complete within one paragraph. A following paragraph
  // may be an unrelated record/footer, so never normalize across its boundary.
  const paragraphEnd = lines.findIndex((line) => !line.trim());
  const block = paragraphEnd < 0 ? lines : lines.slice(0, paragraphEnd);
  // These separators can mark distinct records/paragraphs. Body CRLF was
  // already split into lines; only ordinary LF soft wraps are supported here.
  // Never feed other vertical boundaries or separate heading paragraphs into
  // the byline's whitespace matcher or collapse them into a journal name.
  if (/[\r\v\f\u2028\u2029]|\n\s*\n/.test(heading)
    || block.some((line) => /[\r\v\f\u2028\u2029]/.test(line))) return null;
  const target = anchors.articleTitle;
  const normalized = block.map((line) => line.replace(/[\t\p{Zs}]+/gu, " ").trim());
  const normalizedHeading = publisherHeading(heading, target);
  const direct = publisherRecord(normalized, normalizedHeading, target, anchors.authors);
  if (direct) return direct;
  const hasTitle = articleKey(normalized[0] ?? "") === articleKey(target);
  const metadata = normalized.slice(hasTitle ? 1 : 0).join("\n");
  let authors = publisherByline(normalized[hasTitle ? 1 : 0] ?? "");
  let publication = normalized.slice(hasTitle ? 2 : 1).join("\n");

  // A flattened/wrapped byline has no usable line boundary. Its exact complete
  // spelling must be independently echoed in the heading before locating the
  // adjacent publication. Never guess a split between names and journal words.
  if (!authors || !publicationAtStart(publication)) {
    const title = titlePattern(target).exec(normalizedHeading);
    const after = title?.index === 0 ? normalizedHeading.slice(title[0].length)
      .replace(/^\s*[—–|-]?\s*/, "").replace(/\s*(?:\.{3}|…)\s*$/, "") : "";
    const echoed = after && publisherByline(after);
    if (echoed) {
      const pattern = echoed.split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
      const prefix = metadata.match(new RegExp(`^(?:(?:by|authors?:)\\s+)?(${pattern})(?=\\s)`, "i"));
      if (prefix && !/\n\s*\n/.test(prefix[0])) {
        authors = prefix[1].replace(/\s+/g, " ");
        publication = metadata.slice(prefix[0].length).trimStart();
      }
    }
  }
  if (!authors) return null;

  // A journal wrap may continue with its genre suffix, not a second named
  // publication or a separate article heading. Other line breaks retain their
  // meaning; the existing grammar handles wraps around volume/date labels.
  const label = publication.search(/,?\s+Vol(?:ume)?\.?\s+/i);
  if (label >= 0) {
    const journalLines = publication.slice(0, label).trim().split("\n");
    const genre = /^(?:(?:Law|Legal|L\.)\s+)*(?:Review|Journal|Quarterly|Rev\.|J\.)$/i;
    if (journalLines.length > 1 && journalLines.length <= 3
      && !/\b(?:Review|Journal|Quarterly|Rev\.|J\.)\s*$/i.test(journalLines[0])
      && genre.test(journalLines.slice(1).join(" "))) {
      publication = journalLines.join(" ") + publication.slice(label);
    }
  }
  return publisherRecord([...(hasTitle ? [normalized[0]] : []), authors, publication], normalizedHeading, target, anchors.authors);
}

function publisherRecords(text: string, heading: string, anchors: ArticleFields): ArticleRecord[] {
  const lines = text.trim().split(/\r?\n/);
  const records: ArticleRecord[] = [];
  let blocks = 0;
  for (let i = 0; i < lines.length && blocks < 16; i++) {
    // Every later block must independently repeat the complete target title;
    // never reuse the first block's title/byline to fill another publication.
    if (i > 0 && articleKey(lines[i]) !== articleKey(anchors.articleTitle)) continue;
    blocks++;
    const block = lines.slice(i, i + 6);
    const blockHeading = i === 0 ? heading : "";
    const record = publisherRecord(block, blockHeading, anchors.articleTitle, anchors.authors)
      ?? normalizedPublisherRecord(block, blockHeading, anchors);
    if (record) records.push(record);
  }
  return records;
}

function trailingAuthors(prefix: string): string | undefined {
  // Read a citation's byline immediately before its title; never scan pooled text.
  const words = prefix.replace(/[,\s]+$/, "").split(/\s+/);
  for (let i = Math.max(0, words.length - 18); i < words.length; i++) {
    const candidate = words.slice(i).join(" ");
    if (isAuthorList(candidate)) return candidate;
  }
  return undefined;
}

export function articleRecordsFromSnippet(source: { title?: string; snippet?: string; url?: string }, anchors: ArticleFields): ArticleRecord[] {
  const target = anchors.articleTitle;
  const identifiers = !!(anchors.doi || anchors.sourceUrl);
  if (!target && !identifiers) return [];
  const records: ArticleRecord[] = [];
  const titleText = bibtexRecords((source.title ?? "").slice(0, MAX_RECORD_TEXT), identifiers ? undefined : target, identifiers);
  const snippetText = bibtexRecords((source.snippet ?? "").slice(0, MAX_RECORD_TEXT), identifiers ? undefined : target, identifiers);
  records.push(...[...titleText.records, ...snippetText.records].filter((record) => !identifiers
    || (target && articleFieldMatches("articleTitle", target, record.fields.articleTitle))
    || (anchors.doi && anchors.doi === record.fields.doi)
    || (anchors.sourceUrl && anchors.sourceUrl === record.fields.sourceUrl)));
  // A DOI-led request may discover a title only from a complete article record.
  if (!target) return records;
  records.push(...publisherRecords(snippetText.prose, titleText.prose, anchors));
  // Search each text separately: concatenating a heading and unrelated body
  // would create a citation relationship that the evidence never asserted.
  for (const text of [titleText.prose, snippetText.prose]) {
    for (const match of text.matchAll(titlePattern(target))) {
      const suffix = text.slice((match.index ?? 0) + match[0].length);
      // A prose mention ending a sentence must not borrow the next sentence's
      // citation tuple, especially when the request supplied only a title.
      if (!/^[?!]?["”]?\s*,\s*/.test(suffix)) continue;
      const fields = publicationAtStart(suffix.replace(/^[?!]/, ""));
      if (!fields) continue;
      const prefix = text.slice(0, match.index);
      const authors = /,\s*["“]?$/.test(prefix) ? trailingAuthors(prefix.replace(/["“]$/, "")) : undefined;
      if (anchors.authors && (!authors || !articleAuthorsMatch(authors, anchors.authors))) continue;
      records.push({ fields: { ...fields, articleTitle: target, ...(authors ? { authors } : {}) }, structured: false });
    }
  }
  // A record heading plus a leading publication line is also explicit metadata.
  if (!records.length && !/(?:\.{3}|…)/.test(titleText.prose) && articleHeadingMatches(titleText.prose, target)) {
    const snippet = snippetText.prose.trim();
    let fields = publicationAtStart(snippet);
    let authors = titleText.prose.split(/\s+[—–|]\s+|\s+-\s+/)
      .map((part) => part.replace(/^by\s+/i, "").trim())
      .find((part) => articleKey(part) !== articleKey(target) && isAuthorList(part)
        && !/\b(?:Journal|Review|Press|University|Repository|Archive|Library|Law)\b/i.test(part)
        && (!!anchors.authors || part.includes(" ")));
    if (!fields) {
      const leading = snippet.match(/^(.{2,150}?)(?:\n|\s+[—|]\s+|\.\s+(?=\d)|,\s*(?=\d))/);
      if (leading && !/(?:\.{3}|…)/.test(leading[1]) && isAuthorList(leading[1].trim())) {
        authors = leading[1].trim();
        fields = publicationAtStart(snippet.slice(leading[0].length));
      }
    }
    if (fields && (!anchors.authors || (authors && articleFieldMatches("authors", authors, anchors.authors)))) {
      records.push({ fields: { ...fields, articleTitle: target, ...(authors ? { authors } : {}) }, structured: false });
    }
  }
  return records.map((record) => {
    // A primary result heading can bind its URL to this work. A reference in a
    // differently titled result cannot borrow that result's URL as its identity.
    if (!anchors.sourceUrl || record.fields.sourceUrl || !source.url
      || !articleHeadingMatches(source.title ?? "", record.fields.articleTitle)) return record;
    return { ...record, fields: { ...record.fields, sourceUrl: normalizeWorkUrl(source.url) ?? source.url } };
  });
}

function decodeHtml(value: string): string {
  return value.replace(/&(?:amp|quot|apos|lt|gt);|&#(?:x[\da-f]+|\d+);/gi, (entity) => {
    const named: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">" };
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()];
    const code = entity.slice(2, -1);
    const number = code[0].toLowerCase() === "x" ? parseInt(code.slice(1), 16) : Number(code);
    return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : "";
  });
}

const BEPRESS_FIELDS = {
  citation_title: "articleTitle",
  citation_author: "authors",
  citation_journal_title: "journal",
  citation_volume: "volume",
  citation_firstpage: "firstPage",
  citation_doi: "doi",
} as const;

// Each Digital Commons author tag identifies one person. Do not interpret
// commas in user input or other metadata formats as inverted names.
function digitalCommonsAuthor(name: string): string {
  const inverted = /^([\p{L}\p{M}.'’\-]+(?: +[\p{L}\p{M}.'’\-]+)*), *([\p{L}\p{M}.'’\-]+(?: +[\p{L}\p{M}.'’\-]+)*)$/u.exec(name.trim());
  return inverted ? `${inverted[2]} ${inverted[1]}` : name.trim();
}

function digitalCommonsFirstPage(html: string, meta: Map<string, string[]>): string[] | null {
  const pages = [...new Set((meta.get("bepress_citation_firstpage") ?? []).map((page) => page.trim()))];
  if (pages.length > 1 || pages.some((page) => !/^[1-9]\d{0,5}$/.test(page))) return null;
  // Use only the platform's dedicated page fields, never free text or references.
  const visiblePages = [...html.matchAll(/<div\b[^>]*\sid\s*=\s*(["'])(?:start_page|fpage)\1[^>]*>\s*<h2\b[^>]*>\s*(?:Start|First) Page\s*<\/h2>\s*<p\b[^>]*>\s*([1-9]\d{0,5})\s*<\/p>\s*<\/div>/gi)].map((match) => match[2]);
  const visible = [...new Set(visiblePages)];
  if (visible.length > 1) return null;
  if (!visible.length || visible[0] === pages[0]) return pages;
  if (!pages.length) return visible;

  // Some repositories put the item number in firstpage. Correct that only
  // when this work's Recommended Citation explicitly labels it "Article N".
  const recommended = [...html.matchAll(/<div\b[^>]*\sid\s*=\s*(["'])recommended_citation\1[^>]*>([\s\S]{0,4000}?)<\/div>/gi)];
  if (recommended.length !== 1) return null;
  const text = decodeHtml(recommended[0][2].replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
  const labels = [...text.matchAll(/\bIss\.\s*(\d+),\s*Article\s+([1-9]\d{0,5})\./gi)];
  const issues = [...new Set(meta.get("bepress_citation_issue") ?? [])];
  const title = meta.get("bepress_citation_title")?.[0];
  if (labels.length !== 1 || issues.length !== 1 || labels[0][1] !== issues[0] || labels[0][2] !== pages[0]
    || !title || !` ${articleKey(text)} `.includes(` ${articleKey(title)} `)) return null;
  return visible;
}

/** Normalize one self-identifying Digital Commons record into the existing schema. */
function bindDigitalCommonsMetadata(html: string, meta: Map<string, string[]>): boolean {
  const titles = meta.get("bepress_citation_title") ?? [];
  if (!titles.length) return true;
  if (titles.length !== 1 || !meta.has("bepress_citation_journal_title") || !meta.has("bepress_citation_author")
    || ["citation_book_title", "citation_isbn", "bepress_citation_book_title", "bepress_citation_isbn"].some((key) => meta.has(key))) return false;
  const pages = digitalCommonsFirstPage(html, meta);
  if (!pages) return false;
  for (const [key, field] of Object.entries(BEPRESS_FIELDS)) {
    const explicit = meta.get(key) ?? [];
    const bepress = key === "citation_firstpage" ? pages : meta.get(`bepress_${key}`) ?? [];
    if (!bepress.length) continue;
    if (field === "authors") {
      const normalized = bepress.map(digitalCommonsAuthor);
      if (explicit.length && !articleFieldMatches(field, explicit.join(" & "), normalized.join(" & "))) return false;
      if (!explicit.length) meta.set(key, normalized);
    } else {
      if (bepress.length > 1 && (field === "articleTitle" || new Set(bepress).size > 1)) return false;
      if (explicit.some((value) => !articleFieldMatches(field, value, bepress[0]))) return false;
      if (!explicit.length) meta.set(key, bepress);
    }
  }
  const publicationDates = [...(meta.get("bepress_citation_publication_date") ?? []), ...(meta.get("bepress_citation_date") ?? [])];
  // Repository upload dates are not publication dates. Let the existing year
  // check reject inconsistent publication dates instead of taking the first.
  if (publicationDates.length) meta.set("citation_date", [...(meta.get("citation_date") ?? []), ...publicationDates]);
  return true;
}

export function articleRecordFromHtml(html: string, anchors: ArticleFields): ArticleRecord | null {
  const meta = new Map<string, string[]>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = new Map<string, string>();
    for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs.set(match[1].toLowerCase(), decodeHtml(match[2] ?? match[3]));
    const key = (attrs.get("name") ?? attrs.get("property") ?? "").toLowerCase();
    const value = attrs.get("content");
    if (value) meta.set(key, [...(meta.get(key) ?? []), value]);
  }
  if (!bindDigitalCommonsMetadata(html, meta)) return null;
  const titles = meta.get("citation_title") ?? [];
  const identifiers = !!(anchors.doi || anchors.sourceUrl);
  if (titles.length !== 1 || !titles[0].trim() || titles[0].length > 240
    || (identifiers && (normalizeDoi(titles[0]) || /^https?:\/\//i.test(titles[0])))
    || (!identifiers && articleKey(titles[0]) !== articleKey(anchors.articleTitle ?? ""))) return null;
  const authors = (meta.get("citation_author") ?? []).join(" & ");
  if (!identifiers && !articleAuthorsMatch(authors, anchors.authors)) return null;
  const fields: ArticleFields = { articleTitle: titles[0] };
  if (authors) fields.authors = authors;
  const keys: Record<string, string> = { journal: "citation_journal_title", volume: "citation_volume", firstPage: "citation_firstpage" };
  for (const [field, key] of Object.entries(keys)) {
    const values = [...new Set(meta.get(key) ?? [])];
    if (values.length > 1) return null;
    if (values[0]) fields[field] = values[0].trim();
  }
  const dates = [...(meta.get("citation_publication_date") ?? []), ...(meta.get("citation_date") ?? [])];
  const years = [...new Set(dates.map((date) => date.match(YEAR)?.[0]).filter(Boolean))];
  if (years.length > 1) return null;
  if (years[0]) fields.year = years[0];
  if (identifiers) {
    // citation_* is primary-work metadata, not arbitrary page text or JSON.
    // A book's DOI must not bootstrap an article identity.
    if (!fields.journal || meta.has("citation_book_title") || meta.has("citation_isbn")) return null;
    const dois = [...new Set((meta.get("citation_doi") ?? []).map(normalizeDoi))];
    if (dois.length > 1 || (dois.length && !dois[0])) return null;
    if (dois[0]) fields.doi = dois[0];
    if (!anchors.articleTitle && !["authors", "journal", "volume", "firstPage", "year"].every((field) => fields[field])) return null;
  }
  return { fields, structured: true };
}

/** Full pages require self-identifying metadata, never a body/reference scan. */
export function articleRecordFromPage(text: string, anchors: ArticleFields): ArticleRecord | null {
  const html = articleRecordFromHtml(text, anchors);
  if (html) return html;
  // A single complete exported entry identifies its own work. Reuse the same
  // field parser as Search, while rejecting wrappers, lists and partial reads.
  const identifiers = !!(anchors.doi || anchors.sourceUrl);
  if ((!anchors.articleTitle && !identifiers) || text.length > MAX_RECORD_TEXT) return null;
  const entry = text.trim();
  const marker = entry.match(/^@article\s*[{(]/i);
  if (!marker || bibtexEnd(entry, marker[0].length - 1) !== entry.length) return null;
  // A whole exported record identifies its own work. With explicit identifiers,
  // keep its actual title/DOI for the lookup's distinct-anchor conflict checks.
  const records = bibtexRecords(entry, identifiers ? undefined : anchors.articleTitle, identifiers).records;
  return records.length === 1 ? { ...records[0], structured: true } : null;
}

function authorNames(value: string): Array<{ surname: string; given: string[]; suffix?: string }> | null {
  return authorNameParts(value);
}

function compatibleAuthorNames(a: string, b: string): boolean {
  if (compatiblePersonNames(a, b)) return true;
  // "et al." still has no membership. Identical text remains the only fallback.
  if (/\bet al\.?/i.test(a) || /\bet al\.?/i.test(b)) return articleKey(a) === articleKey(b);
  return false;
}

/** Choose an evidenced expansion without mutating anchors or losing any detail. */
export function enrichArticleAuthors(supplied?: string, candidate?: string): string | undefined {
  if (!supplied) return candidate;
  if (!candidate || !compatibleAuthorNames(supplied, candidate)) return supplied;
  const before = authorNames(supplied), after = authorNames(candidate);
  if (!before || !after) return supplied;
  let richer = false;
  const preserves = before.every((name, i) => {
    const other = after[i];
    if ((name.suffix && !other.suffix) || other.given.length < name.given.length) return false;
    if ((!name.suffix && other.suffix) || other.given.length > name.given.length) richer = true;
    return name.given.every((part, j) => {
      if (other.given[j].length < part.length) return false;
      if (other.given[j].length > part.length) richer = true;
      return true;
    });
  });
  return preserves && richer ? candidate : supplied;
}

/** Comparison permits ordinary journal abbreviations, but not unrelated names. */
export function articleFieldMatches(field: string, a: string, b: string): boolean {
  if (field === "doi") return !!normalizeDoi(a) && normalizeDoi(a) === normalizeDoi(b);
  if (field === "sourceUrl") return !!normalizeWorkUrl(a) && normalizeWorkUrl(a) === normalizeWorkUrl(b);
  if (field === "authors") return compatibleAuthorNames(a, b);
  if (articleKey(a) === articleKey(b)) return true;
  if (field !== "journal") return false;
  const tokens = (value: string) => articleKey(value).split(" ").filter((word) => !["of", "the", "and"].includes(word));
  const left = tokens(a), right = tokens(b);
  return left.length === right.length && left.every((word, i) => word.startsWith(right[i]) || right[i].startsWith(word));
}

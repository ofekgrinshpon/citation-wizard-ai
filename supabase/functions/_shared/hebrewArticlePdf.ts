import { bindLatinAuthor } from "./hebrewArticleLatinAuthor.ts";
import { articleDirectRecordCandidate, articleHeaderFields, articleIdentityMatches, articlePublicationHeader, type ArticleEvidence, type ArticleFields, type ArticleRequest } from "./hebrewArticleEvidence.ts";

/** Digital page-one text only. Embedded PDF metadata is never evidence.
 * Do not scan body references, join facts from other pages, or infer a printed
 * opening page from the PDF page index or a standalone number. */
export function readHebrewArticleFirstPage(request: ArticleRequest, text: string, sourceUrl: string): ArticleEvidence[] {
  if (request.kind !== "journal") return [];
  // PDF text extraction may mirror paired RTL brackets. Normalize only the
  // brackets around a bounded numeric/date token, never names, digits or words.
  const normalized = text.replace(/\)([\dא-ת"״׳'־–—\s-]{1,24})\(/g, "($1)");
  const opening = normalized.split(/(?:^|\n)\s*(?:(?:[א-ת]\.?\s+)?מבוא|תקציר|Abstract|Introduction)\s*(?:\n|:)/i)[0];
  const lines = opening.split(/\n/).map(s => s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim()).filter(Boolean);
  const labeled = articleHeaderFields(opening);
  const candidates: Array<{ fields: ArticleFields; start: number; end: number }> = [];
  if (articleIdentityMatches(request, labeled)) candidates.push({ fields: labeled, start: 0, end: 0 });
  // A source author line must bind an adjacent complete title, not a quoted
  // reference or arbitrary occurrence in the prose. Wrapped titles may span
  // lines; their words are still matched exactly by the shared identity gate.
  for (let i = 0; i < lines.length; i++) {
    // Without supplied author boundaries, an explicit byline is required;
    // adjacency alone could swap an unquoted title and the author's name.
    const separateByline = /^מאת\s*[:：]?$/.test(lines[i - 1] || "");
    if (!request.supplied.author && !separateByline && !/^(?:מאת\s|מחברים?\s*:)/.test(lines[i]) && !/\*+$/.test(lines[i])) continue;
    const author = lines[i].replace(/^(?:מאת\s+|מחברים?\s*:\s*)/, "").replace(/\*+/g, "").trim();
    if (/["״:;\d]/.test(author) || /^[א-ת][׳']\s/.test(author)) continue;
    for (let width = 1; width <= 3; width++) {
      for (const before of [true, false]) {
        const titleEnd = separateByline ? i - 1 : i;
        const titleLines = before ? lines.slice(Math.max(0, titleEnd - width), titleEnd) : lines.slice(i + 1, i + 1 + width);
        if (titleLines.length !== width) continue;
        const articleTitle = titleLines.join(" ").replace(/\s*\*+$/, "");
        if (/["״;]/.test(articleTitle)) continue;
        const fields = bindLatinAuthor(request.supplied.author, { author, articleTitle });
        if (articleIdentityMatches(request, fields)) candidates.push({ fields, start: before ? titleEnd - width : separateByline ? i - 1 : i, end: before ? i : i + width });
      }
    }
  }
  if (!candidates.length) return [];
  const records: ArticleEvidence[] = [];
  for (const candidate of candidates) {
    const identity = candidate.fields;
    // Each publication line remains an independent record so conflicting
    // headers cannot overwrite one another or donate a synthetic tuple.
    // Only an adjacent publication header can donate a tuple. References and
    // isolated journal mentions farther down page one are not header evidence.
    // The page-one running header (first three lines, above the title) is
    // the article's own header. Body lines below stay excluded.
    const top = candidate.start > 0 ? lines.slice(0, Math.min(3, candidate.start)) : [];
    const window = lines.slice(Math.max(0, candidate.start - 1), candidate.end + 2);
    const publicationLines = [...new Set([...top, ...window])];
    const publications = identity === labeled ? [] : publicationLines.map(articlePublicationHeader).filter(f => f.journalName);
    // Some printed issues split the running header over three top lines:
    // printed folio, known journal + volume, and year + full page range.
    // The folio must be the low end of that range, not a loose page number.
    if (identity !== labeled && candidate.start === 3) {
      const folio = lines[0]?.match(/^([1-9]\d{0,4})$/);
      const journal = lines[1]?.match(/^([א-ת][א-ת\s-]{1,40})\s+([א-ת]{1,4}|[1-9]\d{0,3})$/);
      const range = lines[2]?.match(/^(?:(19\d{2}|20\d{2})\s*,\s*([1-9]\d{0,4})\s*[-–—־]\s*([1-9]\d{0,4})|([1-9]\d{0,4})\s*[-–—־]\s*([1-9]\d{0,4})\s*,\s*(19\d{2}|20\d{2}))$/);
      if (folio && journal && range) {
        const [year, start, end] = range[1] ? [range[1], range[2], range[3]] : [range[6], range[4], range[5]];
        const low = Math.min(Number(start), Number(end));
        if (low === Number(folio[1]) && start !== end) {
          const header = articlePublicationHeader(`${journal[1]} ${journal[2]} ${low} (${year})`);
          if (header.journalName && header.volume && header.firstPage === String(low) && header.year === year) publications.push(header);
        }
      }
    }
    const fields = { ...identity, ...(identity === labeled ? labeled : {}) };
    for (const publication of publications.length ? publications : [{}]) {
      const bound = { ...publication, ...fields };
      if (articleDirectRecordCandidate(request, bound)) records.push({ fields: bound, sourceUrl, quote: text, origin: "direct_record" });
    }
  }
  return records;
}
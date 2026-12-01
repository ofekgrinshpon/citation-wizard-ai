/** Article facts cross this boundary before formatting. Search answers are
 * candidate identities, never evidence for their own bibliographic fields. */
export const ARTICLE_FIELDS = ["author", "articleTitle", "journalName", "bookTitle", "bookAuthor", "volume", "notebook", "firstPage", "year", "hebrewYear", "editor", "edition", "translator", "newspaperSection", "newspaperDate"] as const;
export type ArticleField = typeof ARTICLE_FIELDS[number];
export type ArticleFields = Partial<Record<ArticleField, string>>;
export interface ArticleRequest {
  raw: string;
  kind: "journal" | "article_in_book";
  supplied: ArticleFields;
  topic: string;
  pinpoint: string;
  suppliedCitation?: string;
  /** Unquoted identity stays intact until a source proves both boundaries. */
  freeformIdentity?: string;
}
export interface ArticleEvidence {
  fields: ArticleFields;
  sourceUrl: string;
  quote: string;
  /** Conditional publication evidence, not a witness for the supplied full name. */
  suppliedAuthorInitial?: true;
  pagination?: "continuous" | "restarted";
  /** Set only by the fetched, identity-bound article record reader. */
  origin?: "direct_record" | "source_record" | "reference";
}
export interface ArticleResolution {
  request: ArticleRequest;
  fields: ArticleFields;
  provenance: Partial<Record<ArticleField, { status: "supplied" | "evidence" | "conflict"; sources: string[] }>>;
  conflicts: ArticleField[];
  matched: boolean;
  authorInitialOnly?: boolean;
  renderNotebook?: boolean;
}

const clean = (s: unknown): string => typeof s === "string" ? s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim() : "";
export const normalizeArticleText = (s: string): string => clean(s).toLowerCase().replace(/[\u0591-\u05bd\u05bf-\u05c2\u05c4-\u05c5\u05c7]/g, "").replace(/["״׳'“”.,:;!?(){}[\]*־–—-]/g, " ").replace(/\s+/g, " ").trim();
const same = (a: string, b: string) => normalizeArticleText(a) === normalizeArticleText(b);
const GEMATRIA: Record<string, number> = { א: 1, ב: 2, ג: 3, ד: 4, ה: 5, ו: 6, ז: 7, ח: 8, ט: 9, י: 10, כ: 20, ך: 20, ל: 30, מ: 40, ם: 40, נ: 50, ן: 50, ס: 60, ע: 70, פ: 80, ף: 80, צ: 90, ץ: 90, ק: 100, ר: 200, ש: 300, ת: 400 };
/** Volume identity only: Hebrew-letter and Arabic numerals of the same volume
 * (לז = 37) compare equal; the printed form is never changed. */
export function volumeKey(value: string): string {
  const v = normalizeArticleText(value).replace(/\s+/g, "");
  if (/^\d{1,4}$/.test(v)) return String(Number(v));
  if (/^[א-ת]{1,5}$/.test(v)) return String([...v].reduce((n, c) => n + GEMATRIA[c], 0));
  return normalizeArticleText(value);
}
const fieldKey = (field: string, v: string) => field === "volume" ? volumeKey(v) : normalizeArticleText(v);
const sameField = (field: string, a: string, b: string) => fieldKey(field, a) === fieldKey(field, b);
// Only explicit author separators normalize. Never remove a name's leading ו
// or infer an author boundary by cutting a fixed number of words.
function authorKey(value: string): string {
  const parts = clean(value).split(/\s*[,;]\s*|\s+ו(?=[א-ת])/);
  if (parts.length > 1 && parts.every(part => normalizeArticleText(part).split(" ").length >= 2)) {
    return parts.map(normalizeArticleText).join("|");
  }
  return normalizeArticleText(value);
}
const sameAuthors = (a: string, b: string) => authorKey(a) === authorKey(b);
const isIdentityRecord = (e: ArticleEvidence) => e.origin === "direct_record" || e.origin === "source_record";
function trustedArticleSnippet(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.port &&
      (["tau.ac.il", "huji.ac.il", "biu.ac.il", "haifa.ac.il"].some(host => u.hostname === host || u.hostname.endsWith(`.${host}`)) ||
        ["nli.org.il", "www.nli.org.il"].includes(u.hostname) && !u.search &&
        /^\/(?:he|en|ar)\/articles\/(?:NNL_ALEPH|RAMBI)\d+\/NLI\/?$/i.test(u.pathname));
  } catch { return false; }
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const YEAR = "(?:1[5-9]\\d{2}|20\\d{2}|ה?ת[א-ת\"״׳']{2,7})";
const PINPOINT = /(?:ב?עמוד(?:ים)?|בעמ[׳']|עמ[׳'])\s*(\d+(?:\s*(?:עד|[–—-])\s*\d+)?)/;
const LABELS: Partial<Record<ArticleField, string>> = {
  author: "(?:מחבר(?:י|ים)?(?: המאמר)?|מאת)", articleTitle: "(?:שם המאמר|שם מאמר|כותרת)",
  journalName: "(?:שם כתב העת|כתב עת)", bookTitle: "שם הספר", bookAuthor: "מחבר הספר",
  volume: "כרך", notebook: "חוברת", firstPage: "(?:עמוד ראשון|עמוד תחיל(?:ה|ת המאמר))",
  year: "(?:שנת פרסום לועזית|שנה לועזית|שנת הדפסה|שנת פרסום|שנה)", hebrewYear: "(?:שנת פרסום עברית|שנה עברית)",
  editor: "(?:עורך|עורכים|עורכת|עורכות)", edition: "מהדורה", translator: "(?:מתרגם|מתרגמת|מתרגמים)",
  newspaperSection: "חלק בעיתון", newspaperDate: "תאריך העיתון",
};

const JOURNALS = ["פורום עיוני משפט", "משפטים על אתר", "עיוני משפט", "משפטים", "הפרקליט", "מחקרי משפט", "דין ודברים", "משפט וממשל", "משפט ועסקים", "מעשי משפט", "עלי משפט", "מאזני משפט", "תיאוריה וביקורת", "המשפט", "חוקים", "פלילים"];

function plausibleVolume(value: string): boolean {
  const base = value.split("/")[0].replace(/["״׳']/g, "");
  if (/^\d+$/.test(base)) return true;
  const alphabet = "אבגדהוזחטיכלמנסעפצקרשת";
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 200, 300, 400];
  const numbers = [...base].map(c => values[alphabet.indexOf(c)] || 0);
  return numbers.length > 0 && numbers.every((n, i) => n > 0 && (i === 0 || numbers[i - 1] >= n));
}

function labeledFields(text: string): ArticleFields {
  const fields: ArticleFields = {};
  for (const [field, label] of Object.entries(LABELS)) {
    const value = text.match(new RegExp(`(?:^|[;\\n|])\\s*${label}\\s*:\\s*([^;\\n|]+)`))?.[1]?.trim();
    if (value && !/\[חסר/.test(value)) fields[field as ArticleField] = value;
  }
  if (fields.year && new RegExp(`^ה?ת[א-ת"״׳']{2,7}$`).test(fields.year)) {
    fields.hebrewYear = fields.year;
    delete fields.year;
  }
  if (fields.year && !/^\d{4}$/.test(fields.year)) delete fields.year;
  if (fields.firstPage && !/^\d{1,5}$/.test(fields.firstPage)) delete fields.firstPage;
  return fields;
}

/** PDF opening headers only; callers must prove the title/author separately. */
export function articleHeaderFields(text: string): ArticleFields {
  return labeledFields(text);
}

/** A standalone publication line is not a loose body-page number. */
export function articlePublicationHeader(text: string): ArticleFields {
  if (PINPOINT.test(text)) return {};
  const fields = publicationTail(text, "journal").fields;
  return fields.journalName && JOURNALS.some(j => same(j, fields.journalName || "")) ? fields : {};
}

/** Parse the roles in a citation, not loose occurrences of numbers. A date
 * outside this citation (including a result's date property) is never a year. */
function publicationTail(raw: string, kind: ArticleRequest["kind"]): { fields: ArticleFields; pinpoint: string } {
  const fields: ArticleFields = {};
  let tail = clean(raw).replace(/\.\s*$/, "");
  // A pinpoint cannot stand in the opening-page slot, including inside the
  // would-be container captured by the fallback grammar.
  if (kind === "journal" && PINPOINT.test(tail.split(/[,;]/)[0])) return { fields: {}, pinpoint: "" };
  const year = tail.match(new RegExp(`(?:\\(\\s*([^()]*?)\\s*(${YEAR})\\s*\\)|\\s+(${YEAR}))\\s*[.,]?\\s*$`));
  if (year) {
    const value = year[2] || year[3];
    const extras = year[1]?.trim();
    // A volume date range is not the publication date of this article.
    const volumeYearSpan = kind === "journal" && !!extras &&
      new RegExp(`^${YEAR}\\s*[–—־-]$`).test(extras);
    if (!volumeYearSpan) fields[/^\d{4}$/.test(value) ? "year" : "hebrewYear"] = value;
    if (extras && kind === "article_in_book") {
      if (/עורכ|עורך/.test(extras)) fields.editor = extras;
      else if (/מהדורה/.test(extras)) fields.edition = extras;
    }
    tail = tail.slice(0, year.index).trim();
  }
  let container = "";
  const bold = tail.match(/^(.*?)\*\*([^*]+)\*\*\s*(.*)$/);
  if (bold) {
    container = bold[2].trim();
    if (kind === "article_in_book" && bold[1].trim()) fields.bookAuthor = bold[1].trim();
    tail = bold[3].trim().replace(/^כרך\s+/, "");
  } else {
    // Container + volume + opening page are a contiguous bibliographic tuple.
    let tuple = tail.match(/^(.+?)\s+([א-ת][א-ת"״׳']{0,5}(?:\/\d{1,2})?|\d{1,4})((?:\([^()]+\))*)\s+(\d{1,5})(.*)$/);
    if (tuple && !plausibleVolume(tuple[2])) tuple = null;
    const pageOnly = !tuple && tail.match(/^(.+?)\s+(\d{1,5})(.*)$/);
    if (tuple) {
      container = tuple[1];
      tail = `${tuple[2]}${tuple[3] || ""} ${tuple[4]}${tuple[5]}`;
    } else if (pageOnly) {
      container = pageOnly[1];
      tail = pageOnly[2] + pageOnly[3];
    } else if (kind === "journal" && JOURNALS.some(journal => same(tail, journal))) {
      // A supplied journal is useful even without volume, page or date.
      container = tail;
      tail = "";
    }
  }
  if (container) fields[kind === "article_in_book" ? "bookTitle" : "journalName"] = container.trim();
  const pages = tail.match(/^(?:([א-ת][א-ת"״׳']{0,5}(?:\/\d{1,2})?|\d{1,4})((?:\([^()]+\))*)\s+)?(\d{1,5})(?:\s*[–—-]\s*\d{1,5})?(?:\s*,\s*(.+))?\s*$/);
  if (!container) return { fields: {}, pinpoint: "" };
  if (!pages) {
    const volumeOnly = tail.match(/^([א-ת][א-ת"״׳']{0,5}(?:\/\d{1,2})?|\d{1,4})((?:\([^()]+\))*)$/);
    if (volumeOnly) {
      fields.volume = volumeOnly[1];
      if (volumeOnly[2]) fields.notebook = volumeOnly[2].slice(1, -1);
    }
    return { fields, pinpoint: "" };
  }
  if (pages[1]) fields.volume = pages[1];
  if (pages[2]) fields.notebook = pages[2].slice(1, -1);
  fields.firstPage = pages[3];
  return { fields, pinpoint: pages[4]?.replace(/\s+עד\s+/g, "–").trim() || "" };
}

function citationRecords(text: string, kind: ArticleRequest["kind"]): Array<ArticleEvidence & { pinpoint: string }> {
  const records: Array<ArticleEvidence & { pinpoint: string }> = [];
  // Semicolons/newlines delimit records; a citing article's header cannot donate
  // its volume/date to a reference in another record.
  for (const line of text.split(/[;\n]/)) {
    const match = line.match(/^\s*(?:\[?\d+\]?\.?\s+)?(?:ראו\s+|השוו\s+)?([^"“״]+?)\s*["“״]([^"”״]{3,})["”״]\s*(.*)$/);
    if (!match) continue;
    const author = match[1].trim();
    if (!author || author.length > 140 || /(?:מצטט|מזכיר|לפי המאמר|על פי)/.test(author)) continue;
    const tail = publicationTail(match[3], kind);
    records.push({ fields: { author, articleTitle: match[2].trim(), ...tail.fields }, pinpoint: tail.pinpoint, sourceUrl: "", quote: line.trim() });
  }
  return records;
}

// Secondary judicial prose is not user input. Only read an explicitly
// introduced, contiguous citation; never scan past a sentence to fill slots.
const JUDICIAL_CITATION_HOST = /(?:^|\.)(?:court\.gov\.il|nevo\.co\.il|takdin\.co\.il|psakdin\.co\.il)$/;
const JUDICIAL_ARTICLE_CUE = /(?:^|[.;\n])\s*(?:וראו(?:\s+לעניין\s+זה|\s+גם)?|ראו(?:\s+לעניין\s+זה|\s+גם)?|השוו|וכן|במאמרו\s+של|במאמרה\s+של)[:\s]+/g;
const JUDICIAL_HEBREW_YEAR = "ה?ת[א-ת\"״׳']{2,7}";
const JUDICIAL_ARTICLE_TAIL = new RegExp(
  `^(${JOURNALS.map(escape).join("|")})\\s+([א-ת][א-ת"״׳']{0,5}|\\d{1,4})` +
  `(?:\\s*\\(\\s*(${JUDICIAL_HEBREW_YEAR})\\s*[-–—־]\\s*(${JUDICIAL_HEBREW_YEAR})\\s*\\))?` +
  `\\s+(\\d{1,5})(?:\\s*[,،]\\s*(?:בעמ[׳']|בע[׳']|בעמוד(?:ים)?)\\s*\\d{1,5}(?:\\s*[-–—]\\s*\\d{1,5})?)?` +
  `(?:\\s*\\(\\s*(${YEAR})\\s*\\))?\\s*[.,]?\\s*$`,
);

// Keep the relaxation to explicit title + simple full-name requests. Complex
// names and freeform input continue through the existing identity rules.
function simpleHebrewFullName(value?: string): RegExpMatchArray | null {
  return clean(value).match(/^([א-ת]{2,})\s+([א-ת]{2,}(?:[-־][א-ת]{2,})*)$/);
}

function initialIdentifiesPublication(request: ArticleRequest, fields: ArticleFields): boolean {
  if (request.kind !== "journal" || request.freeformIdentity || request.topic ||
      !request.supplied.articleTitle || !fields.articleTitle ||
      !same(request.supplied.articleTitle, fields.articleTitle)) return false;
  const full = simpleHebrewFullName(request.supplied.author);
  const short = clean(fields.author).match(/^([א-ת])[׳'’]\s+(.+)$/);
  return !!full && !!short && full[1][0] === short[1] && same(full[2], short[2]);
}

/** Retain exact-title conflicting page metadata only as a veto on the new
 * fallback. The normal resolver still requires a matching full identity. */
export function articleDirectRecordCandidate(request: ArticleRequest, fields: ArticleFields): boolean {
  return articleIdentityMatches(request, fields) ||
    (request.kind === "journal" && !request.freeformIdentity && !request.topic &&
     !!simpleHebrewFullName(request.supplied.author) &&
     !!request.supplied.articleTitle && !!fields.articleTitle &&
     same(request.supplied.articleTitle, fields.articleTitle) && !!fields.author &&
     !/^[א-ת][׳'’]\s+/.test(clean(fields.author)));
}

function contextualJudicialArticleRecords(text: string, request: ArticleRequest, directEvidence: ArticleEvidence[], trustedJudicialHost: boolean, trace?: ArticleTrace): ArticleEvidence[] {
  const records: ArticleEvidence[] = [];
  for (const cue of text.matchAll(JUDICIAL_ARTICLE_CUE)) {
    trace?.("judicial_cues");
    // Bounded text after the cue; do not consume another reference or a line.
    if (cue.index === undefined) continue;
    const span = text.slice(cue.index + cue[0].length, cue.index + cue[0].length + 660);
    const identity = span.match(/^([^"“״.;:\n]{1,120}?)\s*,?\s*["“״]([^"”״;\n]{3,250})["”״]\s*/);
    if (!identity) { trace?.("judicial_identity_shape"); continue; }
    const author = identity[1].trim().replace(/,\s*$/, "");
    const articleTitle = identity[2].trim();
    const tail = span.slice(identity[0].length).split(/[;\n]|\.\s+(?=\S)/, 1)[0];
    // Do not trust a span cut by the length limit as a complete record.
    if (span.length === 660 && identity[0].length + tail.length === span.length) { trace?.("judicial_tail_rejected"); continue; }
    const record = tail.match(JUDICIAL_ARTICLE_TAIL);
    if (!record || !plausibleVolume(record[2]) || /(?:מצטט|מזכיר|לפי המאמר|על פי)/.test(author)) { trace?.("judicial_tail_rejected"); continue; }
    const [, journalName, volume, rangeStart, , firstPage, year] = record;
    const fields: ArticleFields = { author, articleTitle, journalName, volume, firstPage };
    const suppliedAuthorInitial = trustedJudicialHost && initialIdentifiesPublication(request, fields) &&
      directEvidence.some(e => referenceIdentityFromDirect(request, fields, e)) &&
      !new RegExp(`^${YEAR}$`).test(volume);
    if (rangeStart) {
      // A volume's year span is not the article's publication year. Use this
      // partial citation only with direct corroboration, or for the narrow
      // initial-backed fallback where the date explicitly stays unresolved.
      if (year || (!suppliedAuthorInitial && !directEvidence.some(e =>
        isIdentityRecord(e) &&
        (articleIdentityMatches(request, fields) && articleIdentityMatches(request, e.fields) &&
          same(author, e.fields.author || "") && same(articleTitle, e.fields.articleTitle || "") ||
          referenceIdentityFromDirect(request, fields, e)) &&
        same(journalName, e.fields.journalName || "") && same(volume, e.fields.volume || "") &&
        same(firstPage, e.fields.firstPage || "")))) { trace?.("judicial_year_rejected"); continue; }
    } else {
      if (!year || !trustedJudicialHost) { trace?.(!trustedJudicialHost ? "judicial_host_rejected" : "judicial_year_rejected"); continue; }
      fields[/^\d{4}$/.test(year) ? "year" : "hebrewYear"] = year;
    }
    records.push({ fields, sourceUrl: "", quote: `${identity[0]}${tail}`.trim(), origin: "reference", ...(suppliedAuthorInitial ? { suppliedAuthorInitial: true as const } : {}) });
  }
  return records;
}

export function articleRawInput(prompt: string, rawInput?: unknown): string {
  if (typeof rawInput === "string" && rawInput.trim()) return rawInput.trim();
  // Legacy clients send the engine example and cache hints in the same string.
  return prompt.replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "")
    .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/g, "")
    .replace(/\n?══ מקור מאומת[\s\S]*$/g, "").trim();
}

// A bare title is supplied identity, not evidence of publication metadata. A
// colon or an opening quotation can belong to the title, including its subtitle.
// Keep labeled, multi-record and natural-language requests on their existing paths.
function bareArticleTitle(raw: string): string | undefined {
  const text = raw.trim();
  if (!text || text.length > 600 || text.split(/\s+/).length > 70 ||
      /[;\n|]|https?:\/\//.test(text) || PINPOINT.test(text) ||
      Object.values(LABELS).some(label => new RegExp(`(?:^|[;\\n|])\\s*${label}\\s*:`).test(text))) return undefined;
  // Remove only a quotation pair enclosing the WHOLE title, never inner quotes.
  const wrapped = text.match(/^["“]([^"“”]+)["”]\.?$/);
  return wrapped ? wrapped[1] : text.replace(/\.$/, "");
}

export function createHebrewArticleRequest(raw: string, inBook = false): ArticleRequest {
  const kind = inBook ? "article_in_book" : "journal";
  const citation = citationRecords(raw.replace(new RegExp(`(?:[,،]\\s*)?${PINPOINT.source}`), "").replace(/[,;]\s*\.?\s*$/, ""), kind)[0];
  const supplied: ArticleFields = { ...citation?.fields, ...labeledFields(raw) };
  const pinpoint = raw.match(PINPOINT)?.[1]?.replace(/\s+עד\s+/g, "–") || citation?.pinpoint || "";
  const natural = raw.match(/(?:המאמר|מאמר)\s+של\s+(.+?)\s+(?:על|בנושא|בעניין)\s+(.+?)(?:[,;\n]|\s+ב?עמוד|\.$|$)/);
  let identityRaw = raw;
  if (!inBook && !citation && !natural && !/[;\n|]/.test(raw)) {
    const journal = JOURNALS.find(name => raw.trim().endsWith(` ${name}`));
    if (journal) {
      supplied.journalName = supplied.journalName || journal;
      identityRaw = raw.trim().slice(0, -journal.length).trim();
    }
  }
  if (natural && !supplied.author) supplied.author = natural[1].trim();
  if (!supplied.articleTitle) {
    const bare = !natural && !citation ? bareArticleTitle(identityRaw) : undefined;
    const quoted = raw.match(/["“]([^"”]{3,})["”]/);
    if (bare) supplied.articleTitle = bare;
    else if (quoted) supplied.articleTitle = quoted[1];
  }
  return { raw, kind, supplied, topic: natural?.[2]?.trim().replace(/["“”]/g, "") || "", pinpoint,
    suppliedCitation: citation?.quote,
    freeformIdentity: !inBook && !citation && !natural && !supplied.author && bareArticleTitle(identityRaw) ? bareArticleTitle(identityRaw) : undefined,
  };
}

export function articleIdentityMatches(request: ArticleRequest, fields: ArticleFields): boolean {
  if (!fields.articleTitle || !fields.author) return false;
  if (request.freeformIdentity) {
    const identity = normalizeArticleText(request.freeformIdentity);
    const title = normalizeArticleText(fields.articleTitle);
    // Test boundaries against BOTH source fields, retaining author delimiters.
    // The source title can have different dash spacing, never different words.
    const tokens = request.freeformIdentity.split(/\s+/);
    const bound = tokens.some((_, i) => {
      if (i === 0) return false;
      const left = tokens.slice(0, i).join(" "), right = tokens.slice(i).join(" ");
      return same(left, fields.articleTitle || "") && sameAuthors(right, fields.author || "") ||
        same(right, fields.articleTitle || "") && sameAuthors(left, fields.author || "");
    });
    if (identity !== title && !bound) return false;
  } else if (request.supplied.articleTitle && !same(request.supplied.articleTitle, fields.articleTitle)) return false;
  if (request.supplied.author && !(request.kind === "journal" ? sameAuthors(request.supplied.author, fields.author) : same(request.supplied.author, fields.author))) return false;
  if (request.topic) {
    const titleTokens = normalizeArticleText(fields.articleTitle).split(" ");
    const topicTokens = normalizeArticleText(request.topic).split(" ").filter(t => t.length > 1);
    if (!topicTokens.length || !topicTokens.every(t => titleTokens.includes(t))) return false;
  }
  return !!(request.supplied.articleTitle || request.topic);
}

/** Accept full reference records, or metadata on the target article's own
 * heading. Mere title/author mentions in another work are insufficient. */
export function collectHebrewArticleEvidence(request: ArticleRequest, proposed: Record<string, unknown>, results: unknown, directEvidence: ArticleEvidence[] = [], trace?: ArticleTrace): ArticleEvidence[] {
  if (!Array.isArray(results)) return [];
  const candidate: ArticleFields = {
    articleTitle: clean(proposed.articleTitle || proposed.title) || request.supplied.articleTitle,
    author: clean(proposed.author) || request.supplied.author,
  };
  const records: ArticleEvidence[] = [];
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const sourceUrl = clean(r.url);
    if (!/^https?:\/\//.test(sourceUrl)) continue;
    const snippet = clean(r.snippet);
    let trustedJudicialHost: boolean;
    try {
      trustedJudicialHost = JUDICIAL_CITATION_HOST.test(new URL(sourceUrl).hostname);
    } catch { continue; }
    const judicial = trustedJudicialHost || /פסק[־ -]?דין|פסיקה/.test(clean(r.title));
    const trustedOwn = !judicial && request.kind === "journal" && trustedArticleSnippet(sourceUrl);
    // Separated labels are acceptable only inside this article's own record,
    // with both title and author attested. They do not come from proposed JSON.
    const ownFields = labeledFields(snippet);
    if (trustedOwn && ownFields.author) {
      const title = clean(r.title);
      const fields = { ...ownFields, articleTitle: ownFields.articleTitle || title };
      if (same(title, fields.articleTitle) && articleIdentityMatches(request, fields)) {
        records.push({ fields, sourceUrl, quote: snippet, origin: "source_record" });
        continue;
      }
    }
    if (trustedOwn && ownFields.articleTitle && ownFields.author && articleIdentityMatches(request, ownFields) &&
        same(clean(r.title), ownFields.articleTitle)) {
      records.push({ fields: ownFields, sourceUrl, quote: snippet, origin: "reference" });
      continue;
    }
    const references = citationRecords(snippet, request.kind);
    for (const record of references) {
      const f = record.fields;
      // Secondary references must attest every publication role together.
      const ownReference = trustedOwn && !!f.articleTitle && same(clean(r.title), f.articleTitle);
      if (request.kind === "journal" && !ownReference && !(f.author && f.articleTitle && f.journalName && f.volume && f.firstPage && (f.year || f.hebrewYear))) continue;
      const abbreviated = request.kind === "journal" && /^[א-ת][׳']\s+/.test(clean(f.author));
      if ((!abbreviated && articleIdentityMatches(request, f)) || directEvidence.some(e => referenceIdentityFromDirect(request, f, e))) {
        records.push({ ...record, sourceUrl, origin: ownReference ? "source_record" : "reference" });
      } else trace?.("reference_identity_rejected");
    }
    if (request.kind === "journal" && judicial) {
      trace?.("judicial_rows");
      for (const record of contextualJudicialArticleRecords(snippet, request, directEvidence, trustedJudicialHost, trace)) {
        const f = record.fields;
        const abbreviated = /^[א-ת][׳'’]\s+/.test(clean(f.author));
        if (record.suppliedAuthorInitial || (!abbreviated && articleIdentityMatches(request, f)) ||
            directEvidence.some(e => referenceIdentityFromDirect(request, f, e))) {
          records.push({ ...record, sourceUrl });
          trace?.("judicial_accepted");
        } else trace?.("judicial_identity_rejected");
      }
    }
    if (references.length || (request.kind === "journal" && judicial) || !articleIdentityMatches(request, candidate)) continue;
    const heading = normalizeArticleText(clean(r.title));
    if (!candidate.articleTitle || !candidate.author) continue;
    const title = normalizeArticleText(candidate.articleTitle);
    const author = normalizeArticleText(candidate.author);
    const ownHeading = heading === title || heading === `${title} ${author}` || heading === `${author} ${title}` || heading.startsWith(`${title} |`) || heading.startsWith(`${title} /`);
    if (!ownHeading || request.kind === "journal" && !trustedOwn) continue;
    const normalizedSnippet = normalizeArticleText(snippet);
    // The author must be attributed in this record, not inferred from a URL.
    const labeled = labeledFields(snippet);
    const attributed = (labeled.author && sameAuthors(labeled.author, candidate.author)) ||
      normalizedSnippet.startsWith(`${title} ${author}`) || normalizedSnippet.startsWith(`${author} ${title}`);
    if (!attributed) continue;
    if (labeled.author && !sameAuthors(labeled.author, candidate.author)) continue;
    let fields: ArticleFields = { ...candidate, ...labeled };
    // Compact catalog/PDF headers use title + author + publication tuple.
    const headerPatterns = [
      new RegExp(`^\\s*${escape(candidate.articleTitle)}\\s+(?:מאת\\s+)?${escape(candidate.author)}\\s+(.+)$`),
      new RegExp(`^\\s*${escape(candidate.author)}\\s+${escape(candidate.articleTitle)}\\s+(.+)$`),
    ];
    const plain = snippet.replace(/[־–—]/g, "-");
    for (const pattern of headerPatterns) {
      const tail = plain.match(pattern)?.[1];
      if (tail) fields = { ...fields, ...publicationTail(tail, request.kind).fields };
    }
    if (articleIdentityMatches(request, fields)) records.push({ fields, sourceUrl, quote: snippet, origin: trustedOwn ? "source_record" : "reference" });
  }
  trace?.("references_accepted", records.length);
  return records;
}

/** Initials are not global aliases. One fetched full-name record must prove
 * this exact title and requested identity before a secondary name can bind. */
function referenceIdentityFromDirect(request: ArticleRequest, fields: ArticleFields, direct: ArticleEvidence): boolean {
  if (!isIdentityRecord(direct) || !articleIdentityMatches(request, direct.fields) ||
      !fields.articleTitle || !direct.fields.articleTitle || !same(fields.articleTitle, direct.fields.articleTitle)) return false;
  const abbreviated = clean(fields.author).match(/^([א-ת])[׳']\s+(.+)$/);
  const full = normalizeArticleText(direct.fields.author || "").split(" ");
  return !!abbreviated && full.length >= 2 && full[0].length > 1 && full[0].startsWith(abbreviated[1]) &&
    same(abbreviated[2], full.slice(1).join(" "));
}

export function resolveHebrewArticle(request: ArticleRequest, evidence: ArticleEvidence[]): ArticleResolution {
  const direct = evidence.filter(e => isIdentityRecord(e) && articleIdentityMatches(request, e.fields));
  const initials = evidence.filter(e => e.origin === "reference" && e.suppliedAuthorInitial &&
    initialIdentifiesPublication(request, e.fields));
  const authorVeto = evidence.some(e => isIdentityRecord(e) &&
    articleDirectRecordCandidate(request, e.fields) && !articleIdentityMatches(request, e.fields));
  const identityMatches = evidence.flatMap(e => {
    if (e.suppliedAuthorInitial) {
      if (authorVeto || !initials.includes(e)) return [];
      const witness = direct.find(d => referenceIdentityFromDirect(request, e.fields, d));
      if (!witness) return [];
      return [{ ...e, suppliedAuthorInitial: witness ? undefined : true as const,
        fields: { ...e.fields, author: request.supplied.author } }];
    }
    if (!(request.kind === "journal" && e.origin === "reference" && /^[א-ת][׳']\s+/.test(clean(e.fields.author))) && articleIdentityMatches(request, e.fields)) return [e];
    const witnesses = direct.filter(d => referenceIdentityFromDirect(request, e.fields, d));
    const authors = new Set(witnesses.map(d => normalizeArticleText(d.fields.author || "")));
    return authors.size === 1 && witnesses[0] ? [{ ...e, fields: { ...e.fields, author: witnesses[0].fields.author } }] : [];
  });
  if (request.freeformIdentity) {
    const identities = new Map(identityMatches.map(e => [`${authorKey(e.fields.author || "")}|${normalizeArticleText(e.fields.articleTitle || "")}`, e.fields]));
    const identity = identities.size === 1 ? [...identities.values()][0] : undefined;
    if (identity?.author && identity.articleTitle) request = { ...request, supplied: { ...request.supplied, author: identity.author, articleTitle: identity.articleTitle } };
  }
  const publicationFields: ArticleField[] = ["journalName", "bookTitle", "volume", "notebook", "firstPage", "year", "hebrewYear"];
  // A conflicting edition/publication is an incompatible donor as a whole.
  // Preserving the supplied volume while borrowing its page/year makes a hybrid.
  const preferred = identityMatches.filter(e => e.origin !== "reference" || !direct.some(d =>
    publicationFields.some(field => {
      const primary = d.fields[field], secondary = e.fields[field];
      return primary && secondary && !sameField(field, primary, secondary);
    })));
  const matching = preferred.filter(e => !publicationFields.some(field => {
    const supplied = request.supplied[field], value = e.fields[field];
    return supplied && value && !sameField(field, supplied, value);
  }));
  const fields: ArticleFields = { ...request.supplied };
  const provenance: ArticleResolution["provenance"] = {};
  const conflicts: ArticleField[] = authorVeto ? ["author"] : [];
  // A topic can resolve to multiple works. Do not assemble a hybrid citation.
  const identities = new Set(matching.map(e => `${authorKey(e.fields.author || "")}|${normalizeArticleText(e.fields.articleTitle || "")}`));
  const ambiguous = identities.size > 1;
  const publicationConflict = ["journalName", "bookTitle", "volume", "firstPage"].some(field =>
    new Set(matching.map(e => e.fields[field as ArticleField]).filter(Boolean).map(v => fieldKey(field, v!))).size > 1);
  for (const field of ARTICLE_FIELDS) {
    const rows = matching.filter(e => e.fields[field]);
    const rejectedConflict = preferred.some(e => {
      const supplied = request.supplied[field], value = e.fields[field];
      return supplied && value && !sameField(field, supplied, value);
    });
    const values = new Set(rows.map(e => field === "author" ? authorKey(e.fields[field] || "") : fieldKey(field, e.fields[field] || "")));
    const supplied = request.supplied[field];
    const conflict = values.size > 1 || rejectedConflict ||
      (publicationConflict && (field === "year" || field === "hebrewYear"));
    if (conflict || (ambiguous && rows.length > 0)) conflicts.push(field);
    if (supplied) provenance[field] = { status: "supplied", sources: [] };
    else if (conflict || ambiguous) provenance[field] = { status: "conflict", sources: rows.map(e => e.sourceUrl) };
    else if (rows.length) {
      fields[field] = rows[0].fields[field];
      provenance[field] = { status: "evidence", sources: [...new Set(rows.map(e => e.sourceUrl))] };
    }
  }
  // Metadata is not a rule to print an issue. Preserve supplied/cached forms;
  // newly found issue numbers require actual restarted-pagination evidence.
  const issueRows = matching.filter(e => e.fields.notebook && same(e.fields.notebook, fields.notebook || ""));
  const continuous39 = same(fields.journalName || "", "עיוני משפט") && ["לט", "39"].includes(fields.volume || "");
  const renderNotebook = request.kind !== "journal" || !!request.supplied.notebook ||
    issueRows.some(e => e.sourceUrl.startsWith("verified-store:")) ||
    (!continuous39 && issueRows.some(e => e.pagination === "restarted") && !issueRows.some(e => e.pagination === "continuous"));
  const authorInitialOnly = publicationFields.some(field => provenance[field]?.status === "evidence" &&
    matching.some(e => !!e.fields[field] && e.suppliedAuthorInitial) &&
    !matching.some(e => !!e.fields[field] && !e.suppliedAuthorInitial));
  return { request, fields, provenance, conflicts, matched: matching.length > 0 && !ambiguous,
    renderNotebook, ...(authorInitialOnly ? { authorInitialOnly: true } : {}) };
}

/** Presentation projection only; the evidence ledger keeps its issue facts. */
export function hebrewArticlePresentationFields(result: ArticleResolution): ArticleFields {
  const fields = { ...result.fields };
  if (result.renderNotebook === false) delete fields.notebook;
  return fields;
}

/** Classify an existing book-to-journal fallback only when the complete
 * publication tuple is attested by one record. Do not create a new lookup. */
export function groundedHebrewJournalFallback(raw: string, proposed: Record<string, unknown>, results: unknown): ArticleFields | null {
  const request = createHebrewArticleRequest(raw);
  const journal = clean(proposed.journalName);
  const identity = { author: clean(proposed.author), articleTitle: clean(proposed.title) };
  if (!journal || !request.supplied.articleTitle || request.topic || !articleIdentityMatches(request, identity)) return null;
  const evidence = collectHebrewArticleEvidence(request, proposed, results);
  const resolution = resolveHebrewArticle(request, evidence);
  if (!resolution.matched || resolution.conflicts.length) return null;
  const witness = evidence.find(({ fields: f }) =>
    f.author && same(f.author, identity.author) && f.articleTitle && f.journalName && same(f.journalName, journal) &&
    !/^(?:בתוך|בספר)\s/.test(f.journalName) &&
    f.firstPage && (f.year || f.hebrewYear) &&
    (["author", "articleTitle", "journalName", "volume", "notebook", "firstPage", "year", "hebrewYear"] as const).every(field =>
      !resolution.fields[field] || !!f[field] && same(f[field]!, resolution.fields[field]!)));
  return witness?.fields ?? null;
}

/** Cached text still needs the same requested-work identity. Its provenance is
 * an internal record label, not a fabricated external source URL. */
export function cachedHebrewArticleEvidence(request: ArticleRequest, citation: string, sourceName: string): ArticleEvidence[] {
  return citationRecords(citation, request.kind).filter(e => articleIdentityMatches(request, e.fields))
    .map(e => ({ fields: e.fields, quote: e.quote, sourceUrl: `verified-store:${sourceName}` }));
}


export function isCompleteHebrewArticle(result: ArticleResolution): boolean {
  const f = result.fields;
  return !!(f.author && f.articleTitle && (result.request.kind === "article_in_book" ? f.bookTitle : f.journalName) && f.firstPage && (f.year || f.hebrewYear || new RegExp(`^${YEAR}$`).test(f.volume || "")));
}

/** Rule 24's existing template, with immutable facts. Shared server range,
 * Hebrew-year and editor normalizers still run after this function. */
export function renderHebrewArticle(result: ArticleResolution): string {
  const f = hebrewArticlePresentationFields(result);
  const missing = (field: ArticleField, label: string) => f[field] || `[חסר: ${label}]`;
  const inBook = result.request.kind === "article_in_book";
  const container = inBook ? missing("bookTitle", "שם הספר") : missing("journalName", "כתב עת");
  const bookAuthor = inBook && f.bookAuthor && !same(f.author || "", f.bookAuthor) ? `${f.bookAuthor} ` : "";
  const volume = f.volume ? ` ${/\*\*[^*]+\*\*\s+כרך\s+/.test(result.request.raw) ? "כרך " : ""}${f.volume}${f.notebook ? `(${f.notebook})` : ""}` : f.notebook ? ` (${f.notebook})` : "";
  const year = f.year || f.hebrewYear || (new RegExp(`^${YEAR}$`).test(f.volume || "") ? f.volume : "") || "[חסר: שנה]";
  const extras = inBook ? [f.edition, f.editor && (/עורכ|עורך/.test(f.editor) ? f.editor : `${f.editor} עורך`), f.translator].filter(Boolean).join(" ") : "";
  const date = f.newspaperDate || year;
  const ending = f.volume && same(f.volume, date) ? "" : ` (${extras ? `${extras} ` : ""}${date})`;
  const citation = `${missing("author", "מחבר")} "${missing("articleTitle", "שם המאמר")}" ${bookAuthor}**${container}${f.newspaperSection ? `: ${f.newspaperSection}` : ""}**${volume} ${missing("firstPage", "עמוד ראשון")}${result.request.pinpoint ? `, ${result.request.pinpoint}` : ""}${ending}.`;
  if (result.request.suppliedCitation) {
    // The narrow parser must not erase supported but unrepresented components
    // (for example a parasha, a named volume, or several editorial roles).
    // Retain the supplied citation and flag the formatting limit for review.
    const suppliedTokens = normalizeArticleText(result.request.suppliedCitation).split(" ");
    const renderedTokens = new Set(normalizeArticleText(citation.replace(/\[חסר:[^\]]+\]/g, "")).split(" "));
    if (suppliedTokens.some(token => token && !renderedTokens.has(token))) {
      return `${result.request.raw}\n⚠️ חלק מפרטי האזכור שסופקו לא זוהו לעיצוב; הטקסט המקורי נשמר.`;
    }
  }
  return citation +
    (result.conflicts.length ? "\n⚠️ נמצאו פרטים ביבליוגרפיים סותרים; פרטים שנמסרו בקלט נשמרו." : "") +
    (result.authorInitialOnly ? "\n⚠️ פרטי הפרסום הושלמו לפי אזכור שבו שם המחבר מקוצר. השם המלא נשמר כפי שהוזן ולא אומת." : "");
}

// Structural telemetry only. The log schema cannot carry source content,
// query text, identity, URLs, exception strings, or account identifiers.

export const ARTICLE_COUNTERS = [
  "primary_rows", "primary_links", "fallback_rows", "fallback_links",
  "primary_no_payload", "fallback_attempted", "fallback_no_payload",
  "direct_attempts", "direct_http_error", "direct_unreadable", "direct_no_match", "direct_accepted",
  "direct_redirect_followed", "direct_redirect_blocked", "direct_mime_unsupported", "direct_body_too_large", "direct_stream_error",
  "direct_pdf_attempts", "direct_pdf_no_text", "direct_pdf_failed",
  "judicial_rows", "judicial_cues", "judicial_identity_shape", "judicial_tail_rejected",
  "judicial_year_rejected", "judicial_host_rejected", "judicial_identity_rejected", "judicial_accepted",
  "reference_identity_rejected", "references_accepted", "retrieval_exception",
] as const;
type Counter = typeof ARTICLE_COUNTERS[number];
export type ArticleTrace = (counter: Counter, count?: number) => void;

export function newHebrewArticleTelemetry() {
  const counters: Partial<Record<Counter, number>> = {};
  const note: ArticleTrace = (key, count = 1) => {
    if (Number.isSafeInteger(count) && count > 0) counters[key] = Math.min(999, (counters[key] ?? 0) + count);
  };
  function retrieval(pass: "primary" | "fallback", rows: unknown, links: unknown) {
    note(pass === "primary" ? "primary_rows" : "fallback_rows", Array.isArray(rows) ? rows.length : 0);
    note(pass === "primary" ? "primary_links" : "fallback_links", Array.isArray(links) ? links.length : 0);
  }
  return {
    note, retrieval,
    emitIfIncomplete(resolution: ArticleResolution, emit: (line: string) => void) {
      if (resolution.request.kind !== "journal" || isCompleteHebrewArticle(resolution)) return;
      const f = resolution.fields;
      const missing = [
        !f.author && "author", !f.articleTitle && "title", !f.journalName && "journal",
        !f.firstPage && "first_page", !(f.year || f.hebrewYear || new RegExp(`^${YEAR}$`).test(f.volume ?? "")) && "year",
      ].filter(Boolean);
      // A returned link (especially a citation-only URL) does not establish
      // that the requested article was or was not among the returned sources.
      const identity = resolution.matched ? "matched" : "unconfirmed";
      const out = Object.fromEntries(ARTICLE_COUNTERS.filter(key => counters[key]).map(key => [key, counters[key]]));
      emit("[hebrew-article-incomplete:v1] " + JSON.stringify({ identity, missing, conflict_count: Math.min(999, resolution.conflicts.length), ...out }));
    },
  };
}

/** Unverified suggestion shown beside an incomplete citation, never inside it.
 * Only the search proposal's values for fields still missing are used; the
 * proposal must name the same work, and conflicting fields stay out. The
 * citation itself, its provenance and its completeness are unchanged. */
export function unverifiedHebrewArticleSuggestion(result: ArticleResolution, proposed: Record<string, unknown>): string | undefined {
  if (result.request.kind !== "journal" || isCompleteHebrewArticle(result)) return undefined;
  const value = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? String(v) : clean(v);
  const identity = { author: value(proposed.author), articleTitle: value(proposed.articleTitle || proposed.title) };
  if (!articleIdentityMatches(result.request, identity)) return undefined;
  const fields: ArticleFields = { ...result.fields };
  if (!fields.author) fields.author = identity.author;
  if (!fields.articleTitle) fields.articleTitle = identity.articleTitle;
  let added = false;
  for (const field of ["journalName", "volume", "notebook", "firstPage", "year", "hebrewYear"] as const) {
    const v = value(proposed[field]);
    if (fields[field] || result.conflicts.includes(field) || !v) continue;
    if (field === "firstPage" && !/^\d{1,5}$/.test(v)) continue;
    if (field === "year" && !/^(?:19|20)\d{2}$/.test(v)) continue;
    fields[field] = v; added = true;
  }
  if (!added) return undefined;
  const suggestion = { ...result, fields, conflicts: [] };
  if (!isCompleteHebrewArticle(suggestion)) return undefined;
  return renderHebrewArticle(suggestion);
}

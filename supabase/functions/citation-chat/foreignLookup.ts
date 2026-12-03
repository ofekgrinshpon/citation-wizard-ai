import { bindUkSupremeRecord, readUkSupremeHeading, ukSupremeRecordUrl } from "../_shared/citationPure/ukSupremeLocator.ts";
import { bindUsReporterRecord, govInfoUsReporterHeading, govInfoUsReporterUrl, parseUsReporterLocator } from "../_shared/citationPure/usReporterLocator.ts";
import { publicBookText, projectBookEvidence, type BookEvidenceEvaluator, type BookModelEvidenceEnvelope } from "./bookEvidenceRoute.ts";
import { bookCatalogueAuthorMatches, bookSourceHeadingMatches, extractBookPublicationEvidence } from "../_shared/citationPure/bookPublicationEvidence.ts";
/**
 * Milestone 2B — grounded foreign source lookup.
 *
 * Search broadly, accept narrowly:
 *   Tier 1 preferred domains are DISCOVERY HINTS, not an allowlist.
 *   Tier 2 is a single bounded open-web retry.
 *   A field is accepted only when it is explicitly extracted from the
 *   evidence (title/snippet/URL or one bounded page inspection) of an
 *   identity-matched, sufficiently strong source.
 *
 * This module never formats a citation. A separately gated book-only evaluator may interpret already retrieved public evidence.
 * Discovery = Perplexity Search API. Extraction = deterministic patterns
 * over returned evidence. Rendering stays in src/data/bluebook/.
 *
 * Pure + deps-injected so vitest can exercise it with a mocked fetch.
 */

export type ForeignLookupKind = "case" | "journal_article" | "book" | "book_chapter" | "statute";
export type ForeignLookupJurisdiction = "US" | "UK" | "OTHER" | "UNKNOWN";

export interface ForeignLookupInput {
  kind: ForeignLookupKind;
  jurisdiction: ForeignLookupJurisdiction;
  rawInput: string;
  /** Partially parsed local fields — identity anchors the user supplied. */
  parsedFields?: Record<string, string>;
  /** Stage 4 handoff. The server re-reads the raw text before searching. */
  freeformHandoff?: boolean;
}

export interface LookupSource {
  url: string;
  title?: string;
  snippet?: string;
  tier: "tier1" | "tier2";
  /** true = strong enough to ground fields on its own. */
  strong: boolean;
}

export type GroundingBasis =
  | "official_record"
  | "structured_metadata"
  | "publisher_metadata"
  | "repository_metadata"
  | "search_result_explicit"
  | "document_inspection";

export interface ForeignLookupResult {
  bookModelEvidence?: BookModelEvidenceEnvelope;
  kind: ForeignLookupKind;
  jurisdiction: ForeignLookupJurisdiction;
  fields: Record<string, string>;
  grounded: Record<string, boolean>;
  provenance: Record<
    string,
    { value: string; sourceUrl?: string; sourceTitle?: string; basis: GroundingBasis }
  >;
  sources: Array<{ url: string; title?: string; snippet?: string; strong?: boolean; tier: "tier1" | "tier2" }>;
  identity: {
    matched: boolean;
    anchors: string[];
    conflicts: string[];
    /** Verified jurisdiction (set only once resolved from evidence). */
    jurisdiction?: "US" | "UK";
    /** True when the jurisdiction was discovered by the lookup, not given. */
    jurisdictionDiscovered?: boolean;
    court?: string;
    year?: string;
  };
  /** Two or more plausible, different records — the user must choose. */
  disambiguation?: Array<{ jurisdiction: "US" | "UK"; label: string; url: string }>;
  /** Case lookups: complete location records grouped by decision (never mixed). */
  caseDecisions?: CaseDecisionRecord[];
  /** One decision, several parallel reports, no verified priority rule: the user chooses. */
  locationChoiceRequired?: boolean;
  diagnostics: { tier1Queried: boolean; tier2Fired: boolean; jurisdictionResolvedBy?: string };
  /** Free-form handoff only: the server parser's quote-checked fields used for this search. */
  freeformFields?: Record<string, string>;
  error?: string;
  /** Article lookup outcome, not a verification claim. Partial fields stay missing. */
  articleResolution?: "resolved" | "incomplete" | "conflict";
}

export interface LookupDeps {
  /** Supplied only by the authenticated, server-flagged admin route. */
  evaluateBookEvidence?: BookEvidenceEvaluator;
  fetchImpl?: typeof fetch;
  apiKey?: string | null;
  /** Optional per-invocation observation only; never serialized into lookup results. */
  diagnosticObserver?: CitationDiagnosticObserver;
  /**
   * Free-form citations only. When set, this lookup shares the citation-wide
   * cap (2 searches) and does not send another search after an unknown outcome.
   * Absent: existing callers keep their own tier-2 behavior.
   */
  budget?: CitationBudget;
}

import { trackedFetch, type CostStage } from "../_shared/costTelemetry.ts";
import {
  CITATION_DIAGNOSTIC_FIELDS, citationDiagnosticPresentFields, safeObserveCitationDiagnostic,
  type CitationDiagnosticObserver, type CitationDiagnosticTier,
} from "../_shared/citationDiagnostic.ts";
import {
  parseForeignArticleInput, articleRecordsFromSnippet, articleRecordFromPage,
  articleHeadingMatches, articleFieldMatches, enrichArticleAuthors, type ArticleRecord,
} from "../_shared/foreignArticle.ts";
import { extractBookIsbn, normalizeBookIsbn } from "../_shared/citationPure/bookIsbn.ts";
import { eligibleBookCompletion } from "../_shared/citationPure/bookFinal.ts";
import { extractWorkIdentifiers, normalizeDoi, normalizeWorkUrl } from "../_shared/workIdentifiers.ts";
import {
  bindChainsToCaption, decisionLabel, extractLocationChains, groundDecisionFields, groupCaseDecisions,
  orderDecisionsForChoice, selectableLocations, type CaseDecisionRecord, type CaseLocationRecord, type ChainEvidence,
} from "../_shared/citationPure/caseLocations.ts";
import { canChargeSearch, chargePageFetch, chargeSearch, createCitationBudget, markBudgetUnknown, type CitationBudget } from "../_shared/citationPure/freeformInterpret.ts";
import { authorEvidenceStatus } from "../_shared/citationPure/authorNames.ts";
const PPLX_SEARCH_URL = "https://api.perplexity.ai/search";
const TIMEOUT_MS = 20_000;
const MAX_RESULTS = 8;
const MAX_PAGE_BYTES = 1_500_000;

// ── Tier-1 discovery hints (NOT an allowlist) ──────────────────────────────
const TIER1_HINTS: Record<string, string[]> = {
  "case:US": [
    "courtlistener.com",
    "law.cornell.edu",
    "justia.com",
    "supremecourt.gov",
    "uscourts.gov",
    "govinfo.gov",
  ],
  "case:UK": ["bailii.org", "supremecourt.uk", "nationalarchives.gov.uk", "judiciary.uk"],
  "statute:US": ["law.cornell.edu", "govinfo.gov", "uscode.house.gov"],
  "statute:UK": ["legislation.gov.uk"],
  academic: [
    "ssrn.com",
    "jstor.org",
    "heinonline.org",
    "books.google.com",
    "doi.org",
    "crossref.org",
    "cambridge.org",
    "oup.com",
    "springer.com",
    "wiley.com",
    "yalelawjournal.org",
  ],
};

function tier1Hints(kind: ForeignLookupKind, jurisdiction: ForeignLookupJurisdiction): string[] {
  if (kind === "case" && isUnresolvedJurisdiction(jurisdiction)) {
    return [...TIER1_HINTS["case:US"], ...TIER1_HINTS["case:UK"]];
  }
  if (kind === "case") return TIER1_HINTS[`case:${jurisdiction}`] ?? [];
  if (kind === "statute") {
    if (isUnresolvedJurisdiction(jurisdiction)) return [...TIER1_HINTS["statute:US"], ...TIER1_HINTS["statute:UK"]];
    return TIER1_HINTS[`statute:${jurisdiction}`] ?? [];
  }
  return TIER1_HINTS.academic;
}

// ── Source quality (acceptance rule, not hostname membership) ──────────────
const OFFICIAL_HOSTS = [
  "supremecourt.gov",
  "uscourts.gov",
  "govinfo.gov",
  "supremecourt.uk",
  "nationalarchives.gov.uk",
  "judiciary.uk",
  "legislation.gov.uk",
  "uscode.house.gov",
];
const DATABASE_HOSTS = [
  "courtlistener.com",
  "law.cornell.edu",
  "justia.com",
  "bailii.org",
  "casetext.com",
  "westlaw.com",
  "lexisnexis.com",
];
const PUBLISHER_HOSTS = [
  "ssrn.com",
  "jstor.org",
  "heinonline.org",
  "books.google.com",
  "doi.org",
  "crossref.org",
  "cambridge.org",
  "oup.com",
  "springer.com",
  "wiley.com",
  "degruyter.com",
  "tandfonline.com",
  "sagepub.com",
  "euppublishing.com",
];

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function hostMatches(host: string, list: string[]): boolean {
  return list.some((d) => host === d || host.endsWith("." + d));
}

/** Oxford/Cambridge journal results are not bibliographic records for a book. */
function isBookLookupJournalPage(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname === "academic.oup.com") return /^\/[^/]+\/article(?:-abstract)?(?:\/|$)/i.test(pathname);
    if (hostname === "www.cambridge.org" || hostname === "cambridge.org") return /^\/core\/journals(?:\/|$)/i.test(pathname);
    return false;
  } catch {
    return false;
  }
}

type SourceQuality = "official" | "database" | "publisher" | "repository" | "weak";

export function classifySource(url: string): SourceQuality {
  const host = hostOf(url);
  if (!host) return "weak";
  if (hostMatches(host, OFFICIAL_HOSTS) || host.endsWith(".gov")) return "official";
  if (hostMatches(host, DATABASE_HOSTS)) return "database";
  if (hostMatches(host, PUBLISHER_HOSTS)) return "publisher";
  if (
    host.endsWith(".edu") ||
    host.endsWith(".ac.uk") ||
    host.endsWith(".ac.il") ||
    /press|journal|lawreview|law-review|repository|scholar|archive/.test(host)
  ) {
    return "repository";
  }
  return "weak";
}

function basisFor(q: SourceQuality, inspected: boolean): GroundingBasis {
  if (inspected) return "document_inspection";
  switch (q) {
    case "official":
      return "official_record";
    case "database":
      return "structured_metadata";
    case "publisher":
      return "publisher_metadata";
    case "repository":
      return "repository_metadata";
    default:
      return "search_result_explicit";
  }
}

// ── Identity normalization ─────────────────────────────────────────────────
const PARTY_ABBREV: Record<string, string> = {
  res: "resources", def: "defense", assn: "association", "ass'n": "association",
  inc: "incorporated", co: "company", corp: "corporation", ltd: "limited",
  univ: "university", inst: "institute", dept: "department", envtl: "environmental",
  natl: "national", ctr: "center", comm: "commission", auth: "authority",
};

export function normalizePartyName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.,'"\u2019\u2018()\[\]]/g, " ")
    .replace(/\b(inc|llc|llp|plc|ltd|corp|corporation|co|company|the|of|and|&)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitParties(raw: string): [string, string] | null {
  const m = raw.match(/^\s*(.+?)\s+v\.?\s+(.+?)(?:\s*[,(\[]|$)/i);
  if (!m) return null;
  return [m[1], m[2]];
}

const CROWN_RE = /^(?:r|regina|rex|queen|king)$/;
export function textContainsParty(text: string, party: string): boolean {
  const p = normalizePartyName(party);
  const t = normalizePartyName(text);
  // English criminal captions name the Crown as "R"; accept only its own forms.
  if (CROWN_RE.test(p)) return /(?:^|\s)(?:r|regina|rex|queen|king)(?:\s|$)/.test(t);
  if (p.length < 3) return false;
  // Every significant token of the party name must appear (abbreviations expanded).
  return p.split(" ").every((tok) => {
    if (tok.length < 3) return true;
    const full = PARTY_ABBREV[tok] ?? tok;
    return t.includes(tok) || t.includes(full) ||
      t.split(" ").some((w) => (PARTY_ABBREV[w] ?? w) === full);
  });
}

function normalizeTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.,'"’‘:;()\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleMatches(evidence: string, title: string): boolean {
  const t = normalizeTitle(title);
  if (t.length < 6) return false;
  const e = normalizeTitle(evidence);
  const words = t.split(" ").filter((w) => w.length > 2);
  if (words.length === 0) return false;
  const hits = words.filter((w) => e.includes(w)).length;
  return hits / words.length >= 0.8;
}

// ── Query hints (hints ≠ evidence) ─────────────────────────────────────────
function buildQuery(input: ForeignLookupInput): string {
  const raw = input.rawInput.replace(/\s+/g, " ").trim();
  if (input.kind === "case") return `${raw} citation reporter volume first page`;
  if (input.kind === "journal_article") return `${raw} journal volume page year citation`;
  if (input.kind === "book_chapter") return `${raw} chapter in book pages year`;
  if (input.kind === "statute") return `${raw} statute code section year`;
  return `${raw} book edition year publisher`;
}

// ── Deterministic extraction over evidence text ────────────────────────────
const REPORTER_TOKEN = /[A-Z][A-Za-z0-9]*\.(?:\s*[A-Z][A-Za-z0-9]*\.?)*\s*\d*[ds]?/;

interface CaseCite {
  volume?: string;
  reporter?: string;
  firstPage?: string;
  court?: string;
  year?: string;
  neutral?: string;
  decisionDate?: string;
  docket?: string;
  databaseIdentifier?: string;
  ukSeries?: string;
  ukVolume?: string;
}

const US_CASE_RE = new RegExp(
  `(\\d{1,4})\\s+(${REPORTER_TOKEN.source})\\s+(\\d{1,4})(?:\\s*,\\s*\\d+)?\\s*\\((?:(.{1,40}?)\\s+)?(\\d{4})\\)`,
  "g",
);
const UK_NEUTRAL_RE = /\[(\d{4})\]\s+(UKSC|UKHL|EWCA|EWHC|UKPC|UKUT)\s+(\d+)(?:\s*\(([^)]+)\))?/;
const UK_TRADITIONAL_RE =
  /\[(\d{4})\]\s+(?:(\d+)\s+)?(AC|QB|KB|Ch|Fam|WLR|All ER)\s+(\d+)(?:\s*\(([A-Za-z ]+?)\))?(?=[.,;\s]|$)/;
const WL_RE = /(\d{4})\s+WL\s+(\d{3,})/;
const LEXIS_RE = /(\d{4})\s+(U\.S\.\s+(?:Dist\.|App\.)\s+LEXIS)\s+(\d+)/;
const DOCKET_RE = /\bNo\.\s+([A-Za-z0-9-]+)/;

const MONTHS: Record<string, string> = {
  jan: "Jan.", feb: "Feb.", mar: "Mar.", apr: "Apr.", may: "May", jun: "June",
  jul: "July", aug: "Aug.", sep: "Sept.", oct: "Oct.", nov: "Nov.", dec: "Dec.",
};

// U.S. Reports / S. Ct. / L. Ed. citations carry only a year parenthetical —
// the reporter itself identifies the court.
const US_REPORTS_YEAR_RE = /(\d+)\s+(U\. ?S\.|S\. ?Ct\.|L\. ?Ed\. ?2d|L\. ?Ed\.)\s+(\d+)\s*\((\d{4})\)/;

export function extractCaseFromEvidence(text: string, jurisdiction: ForeignLookupJurisdiction): CaseCite | null {
  // Drop "appeals from" lines — those citations belong to OTHER decisions.
  text = text.replace(/On appeals from:[^\n]*/gi, " ").replace(/\s+/g, " ");
  if (jurisdiction === "US") {
    const r = text.match(US_REPORTS_YEAR_RE);
    if (r) return { volume: r[1], reporter: r[2].replace(/ /g, ""), firstPage: r[3], court: "U.S.", year: r[4] };
    // Docketed decision: "No. 16-2321 (2d Cir. 2018)" / "(2d Cir. Dec. 12, 2018)".
    const d = text.match(/No\.?\s+([0-9][A-Za-z0-9-]+)\s*\(([A-Za-z0-9. ]*?(?:Cir\.|U\. ?S\.|[A-Z]\. ?[A-Za-z]+\.?)[^)]*?)\s*,?\s*([A-Z][a-z]+\.?\s+\d{1,2},?\s+)?(\d{4})\)/);
    if (d) {
      return {
        docket: d[1],
        court: d[2].trim(),
        decisionDate: d[3] ? `${d[3].trim()} ${d[4]}` : undefined,
        year: d[4],
      };
    }
  }
  if (jurisdiction === "UK") {
    const n = text.match(UK_NEUTRAL_RE);
    if (n) return { year: n[1], neutral: `${n[2]} ${n[3]}`, court: n[4]?.trim() };
    const t = text.match(UK_TRADITIONAL_RE);
    if (!t) {
      const dy = text.match(/\bdecided in ((?:17|18|19|20)\d{2})\b/);
      if (dy) return { year: dy[1] };
    }
    if (t) {
      return {
        year: t[1],
        ukVolume: t[2],
        ukSeries: t[3],
        firstPage: t[4],
        court: t[5]?.trim(),
      };
    }
    return null;
  }
  // US — database-only forms first.
  const wl = text.match(WL_RE);
  const lex = text.match(LEXIS_RE);
  const docket = text.match(DOCKET_RE)?.[1];
  if (wl) {
    const dateM = text.match(/\(([A-Za-z. ]+?)\s+([A-Z][a-z]{2})\.?\s+(\d{1,2}),?\s+(\d{4})\)/);
    let decisionDate: string | undefined;
    let court: string | undefined;
    if (dateM) {
      const mon = MONTHS[dateM[2].slice(0, 3).toLowerCase()];
      if (mon) decisionDate = `${mon} ${dateM[3]}, ${dateM[4]}`;
      court = dateM[1].trim();
    }
    return {
      databaseIdentifier: `${wl[1]} WL ${wl[2]}`,
      year: wl[1],
      docket,
      court,
      decisionDate,
    };
  }
  if (lex) {
    return { databaseIdentifier: `${lex[1]} ${lex[2].replace(/\s+/g, " ")} ${lex[3]}`, year: lex[1], docket };
  }
  US_CASE_RE.lastIndex = 0;
  const m = US_CASE_RE.exec(text);
  if (m) {
    return {
      volume: m[1],
      reporter: m[2].replace(/\s+/g, " ").trim(),
      firstPage: m[3],
      court: m[4]?.trim() || undefined,
      year: m[5],
    };
  }
  return null;
}

// ── Statute extraction (Stage 4) ───────────────────────────────────────────
// Explicit citation forms only: a website host or the bare word "Act" never
// proves a jurisdiction or a record.
interface StatuteCite {
  statuteName?: string;
  titleNumber?: string;
  code?: string;
  section?: string;
  sections?: string;
  year?: string;
  chapter?: string;
}

const STATUTE_US_RE =
  /(\d{1,2})\s+(U\.?\s?S\.?\s?C\.?(?:A\.?)?)\s*§{1,2}\s*([0-9A-Za-z][0-9A-Za-z().\-–]*(?:\s*,\s*[0-9A-Za-z().\-–]+)*)/;
const STATUTE_UK_RE =
  /([A-Z][A-Za-z'’&(),.\- ]{2,90}?(?:Act|Measure|Order))\s+((?:1[6-9]|20)\d{2})(?:,\s*c\.\s*(\w+))?/;

export function extractStatuteFromEvidence(
  text: string,
  jurisdiction: ForeignLookupJurisdiction,
): StatuteCite | null {
  const flat = text.replace(/\s+/g, " ");
  if (jurisdiction === "US") {
    // Several citations may appear; prefer the one carrying a publication year.
    const re = new RegExp(STATUTE_US_RE.source, "g");
    let best: RegExpExecArray | null = null;
    let bestYear: string | undefined;
    let m: RegExpExecArray | null;
    while ((m = re.exec(flat))) {
      const after = flat.slice(re.lastIndex, re.lastIndex + 24);
      const y = after.match(/^\s*\(((?:19|20)\d{2})\)/)?.[1];
      if (!best) { best = m; bestYear = y; }
      if (y) { best = m; bestYear = y; break; }
    }
    if (!best) return null;
    const items = best[3].split(",").map((s) => s.trim()).filter(Boolean);
    return {
      titleNumber: best[1],
      code: best[2].replace(/\s+/g, ""),
      section: items.length === 1 ? items[0] : undefined,
      sections: items.length > 1 ? items.join(", ") : undefined,
      year: bestYear,
    };
  }
  if (jurisdiction === "UK") {
    // Prefer the mention carrying a chapter number over a bare name+year.
    const re = new RegExp(STATUTE_UK_RE.source, "g");
    let best: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = re.exec(flat))) {
      if (!best) best = m;
      if (m[3]) { best = m; break; }
    }
    if (!best) return null;
    return { statuteName: best[1].trim(), year: best[2], chapter: best[3] };
  }
  return null;
}

/**
 * Official record locator for a statute source. Only these record paths can
 * establish a jurisdiction: a host alone, a bare "Act" or an "Act YEAR, c. N"
 * form (shared by AU/CA/NZ/... legislation) never does. UK paths are limited
 * to chapter-numbered series the existing UK renderer can represent.
 */
export interface StatuteRecord { jurisdiction: "US" | "UK"; year?: string; chapter?: string; title?: string; section?: string }
export function statuteRecordFromUrl(url: string): StatuteRecord | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  const path = decodeURIComponent(u.pathname);
  if (host === "legislation.gov.uk") {
    const m = path.match(/^\/(ukpga|apgb|aep)\/((?:1[6-9]|20)\d{2})\/(\d+)(?:\/|$)/);
    return m ? { jurisdiction: "UK", year: m[2], chapter: m[3] } : null;
  }
  if (host === "law.cornell.edu") {
    const m = path.match(/^\/uscode\/text\/(\d+)(?:\/([0-9A-Za-z.\-]+))?\/?$/);
    return m ? { jurisdiction: "US", title: m[1], section: m[2] } : null;
  }
  if (host === "uscode.house.gov") {
    const m = `${path}${u.search}`.match(/USC-prelim-title(\d+)-section([0-9A-Za-z.\-]+)/);
    return m ? { jurisdiction: "US", title: m[1], section: m[2] } : null;
  }
  if (host === "govinfo.gov") {
    const m = path.match(/USCODE-\d{4}-title(\d+)(?:-[^/]*?-sec([0-9A-Za-z.\-]+))?/);
    return m ? { jurisdiction: "US", title: m[1], section: m[2] } : null;
  }
  return null;
}

function sectionItems(cite: StatuteCite): string[] {
  return (cite.sections ?? cite.section ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

/** The extracted citation must agree with the official record it came from. */
function recordConsistent(record: StatuteRecord, cite: StatuteCite): boolean {
  if (record.jurisdiction === "UK") {
    return !!cite.year && cite.year === record.year && (!cite.chapter || cite.chapter === record.chapter);
  }
  if (!cite.titleNumber || cite.titleNumber !== record.title) return false;
  return !record.section || sectionItems(cite).some((x) => x === record.section || x.startsWith(`${record.section}(`));
}

/**
 * Jurisdiction of ONE identity-matched statute source: an official record
 * path whose locator is consistent with the citation extracted from the same
 * source. Anything weaker leaves the jurisdiction unresolved.
 */
function resolveStatuteJurisdiction(
  s: { url: string; title?: string; snippet?: string },
  nameAnchor: string | null,
): { jurisdiction: "US" | "UK"; url: string } | null {
  const record = statuteRecordFromUrl(s.url);
  if (!record) return null;
  const cite = extractStatuteFromEvidence(`${s.title ?? ""} ${s.snippet ?? ""}`, record.jurisdiction);
  if (!cite || !recordConsistent(record, cite)) return null;
  if (record.jurisdiction === "UK" && (!nameAnchor || normalizeTitle(cite.statuteName ?? "") !== normalizeTitle(nameAnchor))) return null;
  return { jurisdiction: record.jurisdiction, url: s.url };
}

// Lazy journal capture between volume and first page; the candidate is then
// validated (must look like a periodical, not title words). The renderer's
// deterministic table — never this module — owns abbreviation.
const ARTICLE_RE = /(\d{1,3})\s+([A-Z][A-Za-z.&' ]+?)\s+(\d{1,4})(?:\s*,\s*\d+)?\s*\((\d{4})\)/;
function isPlausibleJournal(s: string): boolean {
  return /[A-Za-z]{2,}/.test(s) && /\.|Law|Journal|Rev|Stud|Econ|Legal/i.test(s);
}
const BOOK_YEAR_RE = /\((?:(\d+)(?:st|nd|rd|th|d)\s+ed\.?,?\s+)?(\d{4})\)/;

interface WorkCite {
  volume?: string;
  journal?: string;
  firstPage?: string;
  year?: string;
  edition?: string;
}

export const VOL_RE = /([A-Z*][A-Za-z.&' *]+?),?\s+Vol\.?\s+([IVXLCDM]+|\d+),?\s+(\d{4}),?\s+pp?\.?\s*(\d+)/i;
const VOLUME_PAGES_RE = /\*?([A-Z][A-Za-z.&' ]+?)\*?,?\s+Volume\s+(\d+)(?:,?\s+Issue\s+\d+)?,?\s*[A-Za-z]*\s*(\d{4}),?\s+Pages\s+(\d+)/;
const ROMAN: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
function romanToArabic(r: string): string | null {
  if (/^\d+$/.test(r)) return r;
  if (!/^[IVXLCDM]+$/.test(r)) return null;
  let total = 0;
  for (let i = 0; i < r.length; i++) {
    const v = ROMAN[r[i]];
    total += i + 1 < r.length && ROMAN[r[i + 1]] > v ? -v : v;
  }
  return total > 0 ? String(total) : null;
}

function journalAnchoredInTitle(journal: string, title?: string): boolean {
  if (!title) return false;
  const words = normalizeTitle(journal).split(" ").filter((w) => w !== "the" && w !== "of" && w.length > 2);
  const t = normalizeTitle(title);
  return words.length > 0 && words.slice(0, 2).every((w) => t.includes(w));
}

export function extractWorkFromEvidence(text: string, kind: ForeignLookupKind, title?: string): WorkCite {
  text = text.replace(/\s+/g, " ");
  if (kind === "journal_article") {
    const m = text.match(ARTICLE_RE);
    if (m) {
      const journal = m[2].replace(/[*#]/g, "").replace(/\s+/g, " ").trim();
      if (isPlausibleJournal(journal)) {
        return { volume: m[1], journal, firstPage: m[3], year: m[4] };
      }
    }
    // Publisher page formats: "Journal X, Vol. III, 1960, pp. 1-44".
    const v = text.match(VOL_RE);
    if (v) {
      const journal = (v[1].split(/\.\s+(?=[A-Z])/).pop() ?? v[1]).replace(/[*#]/g, "").replace(/\s+/g, " ").trim();
      const volume = romanToArabic(v[2]);
      if (volume && isPlausibleJournal(journal) && journalAnchoredInTitle(journal, title)) {
        return { volume, journal, year: v[3], firstPage: v[4] };
      }
    }
    const vp = text.match(VOLUME_PAGES_RE);
    if (vp) {
      const journal = vp[1].replace(/[*#]/g, "").replace(/\s+/g, " ").trim();
      if (isPlausibleJournal(journal) && journalAnchoredInTitle(journal, title)) {
        return { volume: vp[2], journal, year: vp[3], firstPage: vp[4] };
      }
    }
    return {};
  }
  const y = text.match(BOOK_YEAR_RE);
  if (y) return { edition: y[1] ? `${y[1]}${ordinalSuffix(Number(y[1]))} ed.` : undefined, year: y[2] };
  const py = text.match(/(?:University Press|Clarendon Press|Routledge|Harvard University Press|Yale University Press|MIT Press|Oxford)[^\n]{0,24}?,\s*(?:[A-Z][a-z]+\.?\s+\d{1,2},\s*)?((?:17|18|19|20)\d{2})\b/);
  if (py) return { year: py[1] };
  return {};
}

const EDITION_WORDS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
/** "second edition" / "2nd ed." / "2d ed." → 2; anything else → null. */
export function editionOrdinal(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  const n = v.match(/^(\d+)(?:st|nd|rd|th|d)\s+ed(?:ition|\.)?\.?$/);
  if (n) return Number(n[1]);
  const w = v.match(/^([a-z]+)\s+ed(?:ition|\.)?\.?$/);
  return w && EDITION_WORDS[w[1]] ? EDITION_WORDS[w[1]] : null;
}

function ordinalSuffix(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return "th";
  return ["th", "st", "nd", "rd"][n % 10] ?? "th";
}

// ── Safe bounded single-page inspection ────────────────────────────────────
const PRIVATE_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1|0\.)/;

async function fetchPageText(
  url: string,
  doFetch: typeof fetch,
  observer?: CitationDiagnosticObserver,
  tier: CitationDiagnosticTier = "tier1",
  budget?: CitationBudget,
  accept?: string,
  exactRecord = false,
): Promise<string | null> {
  let status: number | null = null;
  let reading = false;
  let timedOut = false;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || PRIVATE_HOST_RE.test(u.hostname)) {
      safeObserveCitationDiagnostic(observer, { type: "page", tier, status: "blocked_url" });
      return null;
    }
    if (budget && !chargePageFetch(budget)) {
      safeObserveCitationDiagnostic(observer, { type: "page", tier, status: "skipped_records_present" });
      return null;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, 10_000);
    try {
      const resp = await doFetch(url, { signal: ctrl.signal, ...(accept ? { headers: { Accept: accept } } : {}), ...(exactRecord ? { redirect: "manual" as const } : {}) });
      if (observer) status = resp.status;
      if (!resp.ok) {
        safeObserveCitationDiagnostic(observer, { type: "page", tier, status: "http_error", httpStatus: status });
        return null;
      }
      reading = true;
      const reader = resp.body?.getReader();
      if (!reader) {
        const text = (await resp.text()).slice(0, MAX_PAGE_BYTES);
        safeObserveCitationDiagnostic(observer, { type: "page", tier, status: text ? "no_record" : "empty", httpStatus: status });
        return text;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        chunks.push(value);
        if (size >= MAX_PAGE_BYTES) {
          void reader.cancel();
          break;
        }
      }
      const merged = new Uint8Array(size);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      const text = new TextDecoder().decode(merged);
      safeObserveCitationDiagnostic(observer, { type: "page", tier, status: text ? "no_record" : "empty", httpStatus: status });
      return text;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    if (budget) markBudgetUnknown(budget);
    safeObserveCitationDiagnostic(observer, { type: "page", tier, status: timedOut ? "timeout" : reading ? "read_error" : "fetch_error", httpStatus: status });
    return null;
  }
}

// ── Search API ─────────────────────────────────────────────────────────────
interface RawResult {
  title?: string;
  url?: string;
  snippet?: string;
}

export async function searchOnce(
  query: string,
  domains: string[] | null,
  doFetch: typeof fetch,
  apiKey: string,
  stage: CostStage = "unspecified",
  observer?: CitationDiagnosticObserver,
  tier: CitationDiagnosticTier = "tier1",
  budget?: CitationBudget,
): Promise<RawResult[]> {
  if (budget && !chargeSearch(budget)) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let status: number | null = null;
  try {
    const fetch3 = doFetch as (u: string, i: RequestInit, o?: { stage?: CostStage }) => Promise<Response>;
    const resp = await fetch3(PPLX_SEARCH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        max_results: MAX_RESULTS,
        ...(domains && domains.length ? { search_domain_filter: domains } : {}),
      }),
      signal: ctrl.signal,
    }, { stage });
    if (observer) status = resp.status;
    if (!resp.ok) {
      if (budget && [408, 502, 504].includes(resp.status)) markBudgetUnknown(budget);
      safeObserveCitationDiagnostic(observer, { type: "search", tier, status: "http_error", httpStatus: status, resultCount: 0 });
      return [];
    }
    let fullBody: string | undefined;
    try {
      fullBody = typeof resp.text === "function" ? await resp.text() : undefined;
    } catch {
      if (budget) markBudgetUnknown(budget);
      safeObserveCitationDiagnostic(observer, { type: "search", tier, status: ctrl.signal.aborted ? "timeout" : "json_error", httpStatus: status, resultCount: 0 });
      return [];
    }
    let json: { results?: RawResult[] } | null = null;
    let jsonFailed = false;
    if (fullBody !== undefined) {
      try { json = JSON.parse(fullBody) as { results?: RawResult[] }; }
      catch { jsonFailed = true; }
    } else {
      try { json = await resp.json() as { results?: RawResult[] }; }
      catch {
        if (budget) markBudgetUnknown(budget);
        safeObserveCitationDiagnostic(observer, { type: "search", tier, status: ctrl.signal.aborted ? "timeout" : "json_error", httpStatus: status, resultCount: 0 });
        return [];
      }
    }
    const results = Array.isArray(json?.results) ? json!.results! : [];
    safeObserveCitationDiagnostic(observer, { type: "search", tier, status: jsonFailed ? "json_error" : Array.isArray(json?.results) ? "ok" : "invalid_shape", httpStatus: status, resultCount: results.length });
    return results;
  } catch {
    if (budget) markBudgetUnknown(budget);
    safeObserveCitationDiagnostic(observer, { type: "search", tier, status: ctrl.signal.aborted ? "timeout" : "fetch_error", httpStatus: status, resultCount: 0 });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// ── Main entry ─────────────────────────────────────────────────────────────
/** Fail honestly at article infrastructure boundaries; never replace supplied identity. */
export function articleLookupFallback(input: ForeignLookupInput, error?: string): ForeignLookupResult {
  const fields = parseForeignArticleInput(input.rawInput);
  const identifiers = extractWorkIdentifiers(input.rawInput);
  const title = typeof input.parsedFields?.articleTitle === "string" ? input.parsedFields.articleTitle : fields.articleTitle;
  return {
    kind: input.kind, jurisdiction: input.jurisdiction, fields: {}, grounded: {}, provenance: {}, sources: [],
    identity: { matched: false, anchors: articleIdentityAnchors(fields.doi || fields.sourceUrl || identifiers.conflicts.length ? fields : { ...fields, articleTitle: title }), conflicts: identifiers.conflicts },
    diagnostics: { tier1Queried: false, tier2Fired: false },
    ...(input.kind === "journal_article" && (title || fields.doi || fields.sourceUrl || identifiers.conflicts.length)
      ? { articleResolution: identifiers.conflicts.length ? "conflict" as const : "incomplete" as const } : {}),
    ...(error ? { error } : {}),
  };
}

function articleIdentityAnchors(fields: Record<string, string>): string[] {
  return ["articleTitle", "authors", "doi", "sourceUrl"].filter((field) => fields[field])
    .map((field) => `${field === "articleTitle" ? "title" : field === "authors" ? "author" : field}:${fields[field]}`);
}

/** Article evidence is retained as whole work records, never field-count votes. */
async function lookupArticle(
  input: ForeignLookupInput,
  result: ForeignLookupResult,
  doFetch: typeof fetch,
  apiKey: string,
  observer?: CitationDiagnosticObserver,
  budget?: CitationBudget,
): Promise<ForeignLookupResult> {
  const rawFields = parseForeignArticleInput(input.rawInput);
  const supplied = { ...rawFields, ...Object.fromEntries(
    Object.entries(input.parsedFields ?? {}).filter(([, value]) => typeof value === "string" && value.trim()),
  ) };
  const identifiers = extractWorkIdentifiers(input.rawInput);
  const hasIdentifier = !!(rawFields.doi || rawFields.sourceUrl || identifiers.conflicts.length);
  if (hasIdentifier) {
    // Identity is what the user wrote, not a legacy client's DOI-as-title echo.
    // The parser may supplement publication fields, but cannot invent an
    // identifier-led title/byline or replace the explicit raw anchors.
    for (const field of ["articleTitle", "authors", "doi", "sourceUrl", "pinpoint"]) {
      if (rawFields[field]) supplied[field] = rawFields[field];
      else delete supplied[field];
    }
  }
  safeObserveCitationDiagnostic(observer, { type: "input", fields: citationDiagnosticPresentFields(supplied) });
  const finish = (conflictFields: string[] = []) => {
    const presentFields = citationDiagnosticPresentFields({ ...result.fields, ...supplied });
    safeObserveCitationDiagnostic(observer, {
      type: "final", resolution: result.articleResolution ?? "unavailable", identityMatched: result.identity.matched,
      presentFields, missingFields: CITATION_DIAGNOSTIC_FIELDS.filter((field) => field !== "pinpoint" && !presentFields.includes(field)),
      conflictFields: CITATION_DIAGNOSTIC_FIELDS.filter((field) => conflictFields.includes(field)),
    });
    return result;
  };
  if (!supplied.articleTitle && !hasIdentifier) {
    safeObserveCitationDiagnostic(observer, { type: "stop", reason: "missing_title" });
    return finish();
  }
  result.articleResolution = "incomplete";
  result.identity.anchors = articleIdentityAnchors(supplied);
  if (identifiers.conflicts.length) {
    result.identity.conflicts = identifiers.conflicts;
    result.articleResolution = "conflict";
    return finish();
  }
  const records: Array<ArticleRecord & { donor: LookupSource; inspected: boolean }> = [];
  const sources: LookupSource[] = [];
  const conflicts = new Set<string>();
  let identifierConflict = false;
  const addRecord = (record: ArticleRecord, donor: LookupSource, inspected: boolean, tier: CitationDiagnosticTier) => {
    if (supplied.sourceUrl && inspected) record = { ...record, fields: { ...record.fields, sourceUrl: normalizeWorkUrl(donor.url) ?? donor.url } };
    // Both supplied identifiers must be evidenced on this same complete work.
    // A title-only donor must not silently discard a conflicting DOI or URL.
    if (["doi", "sourceUrl"].some((field) => supplied[field] && !record.fields[field])) return false;
    const identifierFields = ["doi", "sourceUrl"].filter((field) => supplied[field]);
    const mismatchedIdentifiers = identifierFields.filter((field) => !articleFieldMatches(field, supplied[field], record.fields[field]));
    // The same work can have alternate landing URLs. That does not verify the
    // supplied URL, and is not proof that it conflicts with a matching DOI.
    if (mismatchedIdentifiers.includes("sourceUrl")) return false;
    // Same-title search hits can be distinct works. A different identifier is
    // not an input contradiction unless this record is independently bound to
    // another requested identifier (or the inspected DOI resolver page itself).
    if (mismatchedIdentifiers.length && !identifierFields.some((field) => articleFieldMatches(field, supplied[field], record.fields[field]))
      && !(inspected && supplied.doi && normalizeDoi(donor.url) === supplied.doi)) return false;
    const disagreed = Object.entries(record.fields).filter(([field, value]) =>
      supplied[field] && field !== "pinpoint" && !articleFieldMatches(field, supplied[field], value));
    safeObserveCitationDiagnostic(observer, {
      type: "record", tier, origin: inspected ? "page" : "snippet", accepted: disagreed.length === 0,
      fields: citationDiagnosticPresentFields(record.fields),
      conflicts: CITATION_DIAGNOSTIC_FIELDS.filter((field) => disagreed.some(([name]) => name === field)),
    });
    if (disagreed.length) {
      for (const [field, value] of disagreed) conflicts.add(`${field}:${supplied[field]} vs ${value}`);
      if (hasIdentifier) identifierConflict = true;
      return false;
    }
    records.push({ ...record, donor, inspected });
    return true;
  };
  const discover = async (tier: "tier1" | "tier2") => {
    if (tier === "tier1") result.diagnostics.tier1Queried = true;
    else result.diagnostics.tier2Fired = true;
    const found = await searchOnce(buildQuery(input), tier === "tier1" ? tier1Hints(input.kind, input.jurisdiction) : null, doFetch, apiKey,
      tier === "tier1" ? "foreign_search_tier1" : "foreign_search_tier2", observer, tier, budget);
    let strongHostCount = 0, weakHostCount = 0, missingUrlCount = 0, noRecordCount = 0;
    for (const item of found) {
      if (!item.url) { missingUrlCount++; continue; }
      const source: LookupSource = { ...item, url: item.url, tier, strong: classifySource(item.url) !== "weak" };
      if (source.strong) strongHostCount++; else weakHostCount++;
      if (!sources.some((known) => known.url === source.url)) {
        sources.push(source);
        result.sources.push({ url: source.url, title: source.title, tier });
      }
      // The open-web retry can return richer evidence for an existing URL.
      // Deduplicate source listing, not that newly returned work record.
      if (source.strong) {
        const parsed = articleRecordsFromSnippet(source, supplied);
        if (!parsed.length) noRecordCount++;
        for (const record of parsed) addRecord(record, source, false, tier);
      }
    }
    safeObserveCitationDiagnostic(observer, { type: "sources", tier, strongHostCount, weakHostCount, missingUrlCount, noRecordCount });
  };
  let inspected = false;
  const inspect = async (tier: CitationDiagnosticTier) => {
    if (inspected) return;
    if (records.length) {
      safeObserveCitationDiagnostic(observer, { type: "page", tier, status: "skipped_records_present" });
      return;
    }
    // A page that merely discusses the target is not an inspection candidate.
    const source = sources.find((candidate) => candidate.strong && (
      (supplied.doi && normalizeDoi(candidate.url) === supplied.doi)
      || (supplied.sourceUrl && normalizeWorkUrl(candidate.url) === supplied.sourceUrl)
      || (supplied.articleTitle && articleHeadingMatches(candidate.title ?? "", supplied.articleTitle))
    ));
    if (!source) {
      safeObserveCitationDiagnostic(observer, { type: "page", tier, status: "no_candidate" });
      return;
    }
    inspected = true;
    const page = await fetchPageText(source.url, doFetch, observer, tier, budget,
      supplied.doi && normalizeDoi(source.url) === supplied.doi ? "application/x-bibtex" : undefined);
    if (!page) return;
    // Self-identifying HTML metadata or one complete exported article record;
    // never strip and scan page bodies containing references to other works.
    const record = articleRecordFromPage(page, supplied);
    if (record) {
      const accepted = addRecord(record, source, true, tier);
      safeObserveCitationDiagnostic(observer, { type: "page", tier, status: accepted ? "record_accepted" : "record_rejected" });
    }
  };
  await discover("tier1");
  // Exact DOI resolver rescue shares the same bounded page budget and validators.
  if (!records.length && supplied.doi && !supplied.sourceUrl && !sources.some(source => normalizeDoi(source.url) === supplied.doi)) {
    const url = `https://doi.org/${supplied.doi.split("/").map(encodeURIComponent).join("/")}`;
    sources.unshift({ url, tier: "tier1", strong: true });
    result.sources.push({ url, tier: "tier1" });
  }
  await inspect("tier1");
  // An irrelevant strong host or a conflicting record no longer blocks rescue.
  if (!records.length && canChargeSearch(budget)) {
    await discover("tier2");
    await inspect("tier2");
    safeObserveCitationDiagnostic(observer, { type: "stop", reason: "tier2_exhausted" });
  } else safeObserveCitationDiagnostic(observer, { type: "stop", reason: "tier1_records_present" });
  result.identity.conflicts = [...conflicts];
  result.identity.matched = records.length > 0;
  if (identifierConflict) {
    result.identity.matched = false;
    result.articleResolution = "conflict";
    return finish();
  }
  // All accepted fields must describe compatible records. Duplicate URLs or
  // plentiful snippets cannot vote away a disagreement about the cited work.
  // Alternate landing URLs for one DOI are not contradictory publication
  // metadata. Compare/return a URL only when the request supplied that anchor.
  const fields = [...new Set(records.flatMap((record) => Object.keys(record.fields)))]
    .filter((field) => field !== "sourceUrl" || supplied.sourceUrl);
  const recordConflicts = fields.filter((field) => {
    const values = records.map((record) => record.fields[field]).filter(Boolean);
    // A shared initial can match two contradictory full names; compare every
    // author record so abbreviated evidence cannot conceal that disagreement.
    if (field === "authors") return values.some((value, i) => values.slice(i + 1).some((other) => !articleFieldMatches(field, value, other)));
    return values.some((value) => !articleFieldMatches(field, values[0], value));
  });
  if (recordConflicts.length) {
    result.identity.conflicts.push(...recordConflicts.map((field) => `conflicting_article_${field}`));
    result.articleResolution = "conflict";
    return finish(recordConflicts);
  }
  for (const field of fields) {
    if (supplied[field] && !["authors", "doi", "sourceUrl"].includes(field)) continue;
    let chosen = records.find((record) => record.structured && record.fields[field]) ?? records.find((record) => record.fields[field]);
    if (!chosen) continue;
    if (field === "authors") {
      for (const record of records) {
        if (enrichArticleAuthors(chosen.fields.authors, record.fields.authors) !== chosen.fields.authors) chosen = record;
      }
      if (supplied.authors && enrichArticleAuthors(supplied.authors, chosen.fields.authors) === supplied.authors) continue;
    }
    result.fields[field] = chosen.fields[field];
    result.grounded[field] = true;
    result.provenance[field] = {
      value: chosen.fields[field], sourceUrl: chosen.donor.url, sourceTitle: chosen.donor.title,
      basis: chosen.structured ? "structured_metadata" : "search_result_explicit",
    };
  }
  const combined = { ...result.fields, ...supplied };
  result.articleResolution = ["authors", "articleTitle", "journal", "volume", "firstPage", "year"].every((field) => combined[field])
    && records.length ? "resolved" : (conflicts.size ? "conflict" : "incomplete");
  return finish();
}

export function _dbgFieldsForSource(text: string, jurisdiction: ForeignLookupJurisdiction, kind: ForeignLookupKind, title?: string) {
  return extractCaseFromEvidence(text, jurisdiction) ?? extractWorkFromEvidence(text, kind, title);
}

/**
 * Stage 4 — grounded foreign-statute lookup (US/UK only).
 * Snippet/title evidence only (no page inspection): one Tier-1 search plus the
 * single bounded Tier-2 open-web retry. Identity anchor = the statute name the
 * user supplied; user year/title anchors discard contradicting sources;
 * ambiguous or conflicting evidence stays missing, never merged.
 */
async function lookupStatute(
  input: ForeignLookupInput,
  result: ForeignLookupResult,
  doFetch: typeof fetch,
  apiKey: string,
  budget?: CitationBudget,
): Promise<ForeignLookupResult> {
  const supplied = Object.fromEntries(
    Object.entries(input.parsedFields ?? {}).filter(([, v]) => typeof v === "string" && v.trim()),
  ) as Record<string, string>;
  const nameAnchor = supplied.statuteName ?? null;
  // Only a year the client parsed in a dated context is an anchor: section,
  // title or chapter numbers that look like years ("§ 1983") are not dates.
  const userYear = supplied.year;
  const userSections = (supplied.sections ?? supplied.section ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (nameAnchor) result.identity.anchors.push(`title:${nameAnchor}`);
  if (userYear) result.identity.anchors.push(`year:${userYear}`);

  result.diagnostics.tier1Queried = true;
  type TieredResult = { title?: string; url?: string; snippet?: string; tier: "tier1" | "tier2" };
  const tier1: TieredResult[] = (await searchOnce(buildQuery(input), tier1Hints("statute", input.jurisdiction), doFetch, apiKey, "foreign_search_tier1", undefined, "tier1", budget))
    .map((r) => ({ ...r, tier: "tier1" as const }));
  let found: TieredResult[] = tier1;
  const usable1 = tier1.some((r) => r.url && classifySource(r.url) !== "weak");
  if ((!usable1 || tier1.length === 0) && canChargeSearch(budget)) {
    result.diagnostics.tier2Fired = true;
    const tier2: TieredResult[] = (await searchOnce(buildQuery(input), null, doFetch, apiKey, "foreign_search_tier2", undefined, "tier2", budget))
      .map((r) => ({ ...r, tier: "tier2" as const }));
    found = [...tier1, ...tier2];
  }

  const seen = new Set<string>();
  const sources: LookupSource[] = [];
  for (const r of found) {
    if (!r.url || seen.has(r.url)) continue;
    seen.add(r.url);
    const source: LookupSource = { url: r.url, title: r.title, snippet: r.snippet, tier: r.tier, strong: classifySource(r.url) !== "weak" };
    sources.push(source);
    result.sources.push({ url: source.url, title: source.title, tier: source.tier });
  }

  // Identity: the evidence must carry the user-supplied statute name.
  const identitySources = sources.filter((s) => {
    if (!nameAnchor) return false;
    return titleMatches(`${s.title ?? ""} ${s.snippet ?? ""}`, nameAnchor);
  });
  if (identitySources.length === 0) {
    result.identity.conflicts.push("no_identity_matched_source");
    return result;
  }

  // Jurisdiction: given US/UK is never re-discovered or crossed; UNKNOWN is
  // resolved only from an explicit citation form in the evidence itself.
  if (isUnresolvedJurisdiction(input.jurisdiction)) {
    const records = identitySources.filter((s) => s.strong).map((s) => resolveStatuteJurisdiction(s, nameAnchor)).filter((r): r is NonNullable<typeof r> => !!r);
    if (records.length === 0) {
      result.identity.conflicts.push("jurisdiction_unresolved");
      return result;
    }
    const jurs = new Set(records.map((r) => r.jurisdiction));
    if (jurs.size > 1) {
      result.identity.conflicts.push("ambiguous_jurisdiction");
      return result;
    }
    const resolved = [...jurs][0];
    input = { ...input, jurisdiction: resolved };
    result.jurisdiction = resolved;
    result.identity.jurisdiction = resolved;
    result.identity.jurisdictionDiscovered = true;
    result.diagnostics.jurisdictionResolvedBy = records[0].url;
  } else if (input.jurisdiction === "US" || input.jurisdiction === "UK") {
    result.identity.jurisdiction = input.jurisdiction;
  }

  // Extraction + anchor conflicts: a source contradicting a user-supplied
  // identity anchor (year / title number) is discarded entirely.
  const usable: Array<{ donor: LookupSource; fields: StatuteCite }> = [];
  for (const s of identitySources.filter((x) => x.strong)) {
    // Grounding requires an official record of THIS jurisdiction whose
    // locator agrees with the extracted citation (never a host or form alone).
    const record = statuteRecordFromUrl(s.url);
    if (!record || record.jurisdiction !== input.jurisdiction) continue;
    const f = extractStatuteFromEvidence(`${s.title ?? ""} ${s.snippet ?? ""}`, input.jurisdiction);
    if (!f || !recordConsistent(record, f)) continue;
    // UK identity: the record's own Act name must be the supplied name.
    if (input.jurisdiction === "UK" && (!nameAnchor || normalizeTitle(f.statuteName ?? "") !== normalizeTitle(nameAnchor))) continue;
    // A record for a different section than the one the user cited is a different record.
    if (input.jurisdiction === "US" && record.section && userSections.length &&
      !userSections.some((x) => x === record.section || x.startsWith(`${record.section}(`) || x.startsWith(`${record.section}–`))) continue;
    if (userYear && f.year && f.year !== userYear) {
      result.identity.conflicts.push(`year:${userYear} vs ${f.year}`);
      continue;
    }
    if (supplied.titleNumber && f.titleNumber && f.titleNumber !== supplied.titleNumber) {
      result.identity.conflicts.push(`titleNumber:${supplied.titleNumber} vs ${f.titleNumber}`);
      continue;
    }
    usable.push({ donor: s, fields: f });
  }
  if (usable.length === 0) {
    result.identity.matched = false;
    if (!result.identity.conflicts.length) result.identity.conflicts.push("no_official_record");
    return result;
  }

  // Same-name ambiguity: two or more distinct records and no user year anchor
  // to bind one — stay unresolved rather than picking silently.
  const sigs = new Set(usable.map(({ fields: f }) =>
    input.jurisdiction === "US"
      ? `${f.titleNumber ?? ""}|${f.section ?? f.sections ?? ""}`
      : `${normalizeTitle(f.statuteName ?? "")}|${f.year ?? ""}`));
  if (sigs.size > 1 && !userYear) {
    result.identity.matched = false;
    result.identity.conflicts.push("ambiguous_record");
    return result;
  }

  result.identity.matched = true;

  // Field-level acceptance: identity-matched sources that disagree on a
  // non-identity field leave that field missing (never a vote, never a merge).
  const byField = new Map<string, Array<{ value: string; donor: LookupSource }>>();
  for (const { donor, fields: f } of usable) {
    for (const [field, value] of Object.entries(f)) {
      if (!value) continue;
      if (field === "year" && userYear === value) continue; // user anchor ≠ new fact
      const list = byField.get(field) ?? [];
      list.push({ value, donor });
      byField.set(field, list);
    }
  }
  for (const [field, list] of byField) {
    const key = (v: string) => field === "statuteName" ? normalizeTitle(v) : v;
    const distinct = new Set(list.map((c) => key(c.value)));
    if (distinct.size > 1) {
      result.identity.conflicts.push(`conflicting_statute_${field}`);
      continue;
    }
    const chosen = list[0];
    const quality = classifySource(chosen.donor.url);
    if (quality === "weak") continue;
    result.fields[field] = chosen.value;
    result.grounded[field] = true;
    result.provenance[field] = {
      value: chosen.value,
      sourceUrl: chosen.donor.url,
      sourceTitle: chosen.donor.title,
      basis: basisFor(quality, false),
    };
  }
  return result;
}

/** Resolve one user-supplied public identifier, never send the pasted citation. */
async function lookupBookIsbn(input: ForeignLookupInput, empty: ForeignLookupResult,
  doFetch: typeof fetch, budget: CitationBudget): Promise<ForeignLookupResult> {
  const isbn = extractBookIsbn(input.rawInput)?.isbn;
  const local = eligibleBookCompletion("foreign_book", input.rawInput);
  if (!isbn || !local || input.jurisdiction !== "OTHER") return empty;
  const key = `ISBN:${isbn}`;
  const endpoint = new URL("https://openlibrary.org/api/books");
  endpoint.search = new URLSearchParams({ bibkeys: key, jscmd: "data", format: "json" }).toString();
  const page = await fetchPageText(endpoint.href, (url, init) => doFetch(url, { ...init, redirect: "error" }),
    undefined, "tier1", budget, "application/json");
  if (!page || page.length > 256_000) return { ...empty, error: "isbn_lookup_unavailable" };
  const obj = (x: unknown): Record<string, unknown> => x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : {};
  const field = (x: unknown): string => typeof x === "string" && x.length <= 500 && !/[\p{Cc}\p{Cf}]/u.test(x) ? x.trim() : "";
  try {
    const rec = obj(obj(JSON.parse(page))[key]);
    const ids = obj(rec.identifiers);
    const isbnValues = [ids.isbn_10, ids.isbn_13].flatMap(v => Array.isArray(v) ? v : []);
    if (!isbnValues.some(v => normalizeBookIsbn(field(v)) === isbn)) return empty;
    const title = field(rec.title);
    const subtitle = field(rec.subtitle);
    const names = Array.isArray(rec.authors) ? rec.authors.map(v => field(obj(v).name)) : [];
    const authors = names.length && names.length <= 20 && names.every(Boolean) ? names.join(", ") : "";
    const date = field(rec.publish_date);
    const years = date.match(/\b[12]\d{3}\b/g) ?? [];
    const year = years.length === 1 && !/copyright|\bc\s*[12]\d{3}|[©?]/i.test(date) ? years[0] : "";
    const bookTitle = subtitle ? `${title}: ${subtitle}` : title;
    const supplied = local.fields as Record<string, string>;
    const titleKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!title || (supplied.bookTitle && ![title, bookTitle].some(v => titleKey(v) === titleKey(supplied.bookTitle))) ||
        (supplied.authors && (!authors || authorEvidenceStatus(supplied.authors, authors) !== "match")) ||
        (supplied.year && year && supplied.year !== year) || supplied.edition || supplied.volume ||
        (!supplied.year && !year) || (!supplied.authors && !authors)) return empty;
    const sourceUrl = `https://openlibrary.org/isbn/${isbn}`;
    const sourceTitle = `${bookTitle} — Open Library`;
    const fields = Object.fromEntries(Object.entries({ bookTitle, authors, year }).filter(([k, v]) => v && !supplied[k]));
    return { ...empty, fields,
      grounded: Object.fromEntries(Object.keys(fields).map(k => [k, true])),
      provenance: Object.fromEntries(Object.entries(fields).map(([k, value]) => [k, { value, sourceUrl, sourceTitle, basis: "structured_metadata" as const }])),
      sources: [{ url: sourceUrl, title: sourceTitle, snippet: `ISBN: ${isbn}${year ? `; Publication year: ${year}` : ""}`, tier: "tier1" }],
      identity: { matched: true, anchors: [`isbn:${isbn}`, ...(supplied.bookTitle ? [`title:${supplied.bookTitle}`] : [])], conflicts: [] },
    };
  } catch { return { ...empty, error: "isbn_lookup_unavailable" }; }
}

export async function runForeignLookup(
  input: ForeignLookupInput,
  deps?: LookupDeps,
): Promise<ForeignLookupResult> {
  const empty: ForeignLookupResult = {
    kind: input.kind,
    jurisdiction: input.jurisdiction,
    fields: {},
    grounded: {},
    provenance: {},
    sources: [],
    identity: { matched: false, anchors: [], conflicts: [] },
    diagnostics: { tier1Queried: false, tier2Fired: false },
  };
  const ukUrl = input.kind === "case" && input.jurisdiction === "UK" ? ukSupremeRecordUrl(input.rawInput) : null;
  if (ukUrl) {
    const html = await fetchPageText(ukUrl, deps?.fetchImpl ?? trackedFetch, undefined, "tier1", deps?.budget ?? createCitationBudget(), "text/html", true);
    const title = html ? readUkSupremeHeading(input.rawInput, ukUrl, html) : null;
    const fields = title ? bindUkSupremeRecord(input.rawInput, ukUrl, title) : null;
    if (!title || !fields) return html ? empty : { ...empty, error: "lookup_failed" };
    return {
      ...empty, fields, sources: [{ url: ukUrl, title, tier: "tier1" }],
      grounded: Object.fromEntries(Object.keys(fields).map(key => [key, true])),
      provenance: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key,
        { value, sourceUrl: ukUrl, sourceTitle: title, basis: "official_record" as const }])),
      identity: { matched: true, jurisdiction: "UK", anchors: [`neutral:[${fields.year}] ${fields.neutral}`], conflicts: [] },
    };
  }
  if (input.kind === "book" && extractBookIsbn(input.rawInput)) return lookupBookIsbn(
    input, empty, deps?.fetchImpl ?? trackedFetch, deps?.budget ?? createCitationBudget());
  const apiKey = deps?.apiKey ?? null;
  if (!apiKey) {
    const result = input.kind === "journal_article"
      ? articleLookupFallback(input, "missing_perplexity_credentials")
      : { ...empty, error: "missing_perplexity_credentials" };
    if (input.kind === "journal_article" && deps?.diagnosticObserver) {
      const supplied = { ...parseForeignArticleInput(input.rawInput), ...Object.fromEntries(
        Object.entries(input.parsedFields ?? {}).filter(([, value]) => typeof value === "string" && value.trim()),
      ) };
      const presentFields = citationDiagnosticPresentFields(supplied);
      safeObserveCitationDiagnostic(deps.diagnosticObserver, { type: "input", fields: presentFields });
      safeObserveCitationDiagnostic(deps.diagnosticObserver, { type: "stop", reason: "missing_credentials" });
      safeObserveCitationDiagnostic(deps.diagnosticObserver, {
        type: "final", resolution: result.articleResolution ?? "unavailable", identityMatched: false, presentFields,
        missingFields: CITATION_DIAGNOSTIC_FIELDS.filter((field) => field !== "pinpoint" && !presentFields.includes(field)), conflictFields: [],
      });
    }
    return result;
  }
  const doFetch = deps?.fetchImpl ?? trackedFetch;
  // A missing budget is not permission for a third retrieval or a retry after
  // an unknown send. One lookup call keeps one budget, including article and
  // statute routes. A caller that already holds the citation budget passes it
  // through, so a later call in the same citation does not start the count over.
  const budget = deps?.budget ?? createCitationBudget();
  if (input.kind === "journal_article") return lookupArticle(input, empty, doFetch, apiKey, deps?.diagnosticObserver, budget);
  if (input.kind === "statute") return lookupStatute(input, empty, doFetch, apiKey, budget);
  const query = buildQuery(input);

  // Locator-only SCOTUS lookups bind the caption, citation and decision year
  // to a single trusted case-record heading; a passing reference is not proof.
  const bareLocator = input.kind === "case" && input.jurisdiction === "US" ? parseUsReporterLocator(input.rawInput) : null;
  const officialLocatorUrl = bareLocator ? govInfoUsReporterUrl(input.rawInput) : null;
  let officialLocatorRecord: LookupSource | null = null;
  const bareUsRecord = (source: LookupSource) =>
    bareLocator && source.strong && source.title &&
      (hostOf(source.url) !== "www.govinfo.gov" || source === officialLocatorRecord)
      ? bindUsReporterRecord(input.rawInput, source.url, source.title) : null;

  // ── Identity predicates (used for the Tier-2 decision and acceptance) ──
  const partySource = input.kind === "case" && input.parsedFields?.caseName && /\sv(?:s)?\.?\s/i.test(input.parsedFields.caseName)
    ? input.parsedFields.caseName : input.rawInput;
  const parties = input.kind === "case" ? splitParties(partySource) : null;
  const titleHint = input.kind === "case" ? null : extractTitleHint(input);
  const authorHint = input.kind === "case" ? null : extractAuthorHint(input);
  const chapterHint = input.kind === "book_chapter" ? input.parsedFields?.chapterTitle : undefined;
  const matchesIdentity = (s: LookupSource): boolean => {
    const ev = `${s.title ?? ""} ${s.snippet ?? ""} ${s.url}`;
    // Collection identity does not prove chapter identity. URLs are not title evidence.
    if (input.kind === "book_chapter") {
      const text = ` ${normalizeTitle(`${s.title ?? ""} ${s.snippet ?? ""}`)} `;
      if (!chapterHint || !input.parsedFields?.bookTitle ||
        !text.includes(` ${normalizeTitle(chapterHint)} `) ||
        !text.includes(` ${normalizeTitle(input.parsedFields.bookTitle)} `)) return false;
    }
    if (parties) {
      return textContainsParty(ev, parties[0]) && textContainsParty(ev, parties[1]);
    }
    if (titleHint) {
      if (input.kind === "book") {
        // A snippet or URL mention must not overrule a different record's title.
        if (isBookLookupJournalPage(s.url) ||
          !bookSourceHeadingMatches(s.title?.trim() || s.snippet || "", titleHint, authorHint ?? undefined)) return false;
      } else if (!titleMatches(ev, titleHint)) return false;
      if (authorHint) {
        const texts = [s.title, s.snippet].filter((text): text is string => !!text);
        const statuses = texts.map(text => authorEvidenceStatus(authorHint, text));
        if (statuses.includes("conflict") || (!statuses.includes("match") && !(input.kind === "book" && s.strong &&
          texts.some(text => bookCatalogueAuthorMatches(text, titleHint, authorHint))))) return false;
      }
      return true;
    }
    return false;
  };
  const hasParty = (t: string, which: 0 | 1) => !!parties && textContainsParty(t, parties[which]);
  /** Citation chains of ONE source that are bound to the target caption. */
  const boundChains = (
    s: LookupSource, jur: "US" | "UK", inspectedText?: string,
  ): ChainEvidence[] => {
    const basis = basisFor(classifySource(s.url), inspectedText !== undefined);
    const titleText = s.title ?? "";
    const titleIsCaption = hasParty(titleText, 0) && hasParty(titleText, 1);
    const texts: Array<[string, boolean]> = inspectedText !== undefined
      ? [[inspectedText, titleIsCaption]]
      : [[titleText, false], [s.snippet ?? "", titleIsCaption]];
    const out: ChainEvidence[] = [];
    for (const [text, noCaptionBound] of texts) {
      if (!text) continue;
      const chains = extractLocationChains(text, jur);
      const bound = bindChainsToCaption(text, chains, hasParty, noCaptionBound);
      chains.forEach((chain, i) => {
        if (bound[i]) out.push({ chain, sourceUrl: s.url, ...(s.title ? { sourceTitle: s.title } : {}), basis });
      });
    }
    return out;
  };
  const nonLocationCase = (s: LookupSource, jur: "US" | "UK"): boolean => {
    const c = extractCaseFromEvidence(`${s.title ?? ""} ${s.snippet ?? ""}`, jur);
    return !!c && !(c.volume || c.reporter || c.neutral || c.ukSeries) && !!(c.databaseIdentifier || c.docket);
  };
  const bookPublication = (text: string) => extractBookPublicationEvidence(
    text, input.parsedFields?.bookTitle ?? titleHint ?? "",
    input.kind === "book" ? authorHint ?? undefined : undefined, { bookChapterContainer: input.kind === "book_chapter" });
  const sourceText = (s: LookupSource) => [s.title ?? "", s.snippet ?? ""].join(input.kind === "book" ? "\n" : " ");
  /** A search round is productive when an identity-matched strong source carries usable evidence. */
  const productive = (list: LookupSource[]): boolean => list.some((s) => {
    if (bareLocator) return !!bareUsRecord(s);
    if (!s.strong || !matchesIdentity(s)) return false;
    if (input.kind === "case") {
      const jurs: Array<"US" | "UK"> = input.jurisdiction === "US" || input.jurisdiction === "UK" ? [input.jurisdiction] : ["US", "UK"];
      return jurs.some((j) => boundChains(s, j).length > 0 || nonLocationCase(s, j));
    }
    const w = input.kind === "book" || input.kind === "book_chapter"
      ? bookPublication(sourceText(s))
      : extractWorkFromEvidence(`${s.title ?? ""} ${s.snippet ?? ""}`, input.kind, s.title);
    return Object.values(w).some((v) => typeof v === "string" && v.length > 0);
  });
  const toSources = (rows: Array<{ title?: string; url?: string; snippet?: string; tier: "tier1" | "tier2" }>): LookupSource[] => {
    const seen = new Set<string>();
    const out: LookupSource[] = [];
    for (const r of rows) {
      if (!r.url || seen.has(r.url)) continue;
      seen.add(r.url);
      out.push({ url: r.url, title: r.title, snippet: r.snippet, tier: r.tier, strong: classifySource(r.url) !== "weak" });
    }
    return out;
  };

  // Tier 1 — preferred-domain discovery hints.
  empty.diagnostics.tier1Queried = true;
  const baseHints = tier1Hints(input.kind, input.jurisdiction);
  const hints = bareLocator ? ["loc.gov", ...baseHints] : baseHints;
  let results: Array<{ title?: string; url?: string; snippet?: string; tier: "tier1" | "tier2" }> = (await searchOnce(query, hints, doFetch, apiKey, "foreign_search_tier1", undefined, "tier1", budget)).map((r) => ({
    ...r,
    tier: "tier1" as const,
  }));

  // Tier 2 — one bounded open-web search when Tier 1 returned nothing usable.
  // The second retrieval is a page fetch when an identity match has no fields,
  // and it is skipped entirely when the first outcome is unknown.
  let budgetPage: { url: string; text: string } | null = null;
  if (officialLocatorUrl && !productive(toSources(results)) && canChargeSearch(budget)) {
    const html = await fetchPageText(officialLocatorUrl, doFetch, undefined, "tier1", budget, "text/html", true);
    const title = html ? govInfoUsReporterHeading(html) : null;
    if (title && bindUsReporterRecord(input.rawInput, officialLocatorUrl, title)) {
      officialLocatorRecord = { url: officialLocatorUrl, title, tier: "tier1", strong: true };
    }
  }
  if (!productive(toSources(results)) && !officialLocatorRecord && canChargeSearch(budget)) {
    const identified = toSources(results).filter((source) => source.strong && matchesIdentity(source));
    // A Google Books catalogue hit may identify the work without exposing its
    // publication date in the snippet. For an unpinned book, spend the same
    // remaining slot on publisher/catalogue discovery instead of scraping it.
    const explicitBook = input.kind === "book" ? input.parsedFields : undefined;
    const publicationQuery = explicitBook?.bookTitle && explicitBook.authors && !explicitBook.year && !explicitBook.edition
      ? `"${explicitBook.bookTitle}" ${explicitBook.authors} book publisher catalogue paperback ISBN publication date`
      : null;
    const hasGoogleCatalogueFirst = !!identified[0] && hostOf(identified[0].url) === "books.google.com";
    if (identified.length && !(publicationQuery && hasGoogleCatalogueFirst)) {
      const best = identified[0];
      const text = await fetchPageText(best.url, doFetch, undefined, "tier1", budget);
      if (text) budgetPage = { url: best.url, text };
    } else {
      empty.diagnostics.tier2Fired = true;
      const t2 = (await searchOnce(publicationQuery ?? query, null, doFetch, apiKey, "foreign_search_tier2", undefined, "tier2", budget)).map((r) => ({
        ...r,
        tier: "tier2" as const,
      }));
      if (publicationQuery) {
        // The second query can return clearer metadata at the same URL. Do not
        // discard it on URL deduplication, or treat one URL as two editions.
        const usableTier2 = new Set(toSources(t2).filter(s => s.strong && matchesIdentity(s) &&
          !!bookPublication(sourceText(s)).year).map(s => s.url));
        results = results.filter(s => !s.url || !usableTier2.has(s.url));
      }
      results = [...results, ...t2];
    }
  }

  // Record sources + strength.
  const sources = toSources(results);
  if (officialLocatorRecord) sources.unshift(officialLocatorRecord);
  // Model interpretation is a separate, terminal, missing-year book route.
  // It sees only already retrieved public text; never broadens retrieval caps.
  if (deps?.evaluateBookEvidence && input.kind === "book" && !input.parsedFields?.year &&
      input.parsedFields?.bookTitle && input.parsedFields?.authors && !input.parsedFields?.isbn) {
    const publicSources = sources.filter(s => s.strong).slice(0, 4).map((s, i) => ({
      id: `s${i}`, url: s.url, title: s.title,
      text: (budgetPage?.url === s.url ? publicBookText(budgetPage.text) : null) ?? publicBookText(sourceText(s)) ?? "",
    }));
    const packet = {
      title: input.parsedFields.bookTitle, author: input.parsedFields.authors,
      ...(input.parsedFields.edition ? {edition:input.parsedFields.edition} : {}),
      ...Object.fromEntries(["format","language","version"].filter(k => input.parsedFields?.[k]).map(k => [k,input.parsedFields![k]])),
      sources: publicSources.map(({id,text})=>({id,text})),
    };
    let proposals: unknown = null;
    if (publicSources.length && !budget.unknown && !input.parsedFields?.translators && !input.parsedFields?.editors) {
      try { proposals = await deps.evaluateBookEvidence(packet); } catch { markBudgetUnknown(budget); }
    }
    empty.bookModelEvidence = projectBookEvidence(packet, proposals, publicSources);
    empty.identity = {matched: empty.bookModelEvidence.records.length > 0, anchors: [`title:${packet.title}`, `author:${packet.author}`], conflicts: []};
    // No legacy fields or regex-shaped invented snippets. Shared client validates
    // this envelope against its bound input before rendering or offering choices.
    return empty;
  }

  for (const s of sources) {
    empty.sources.push({ url: s.url, title: s.title, tier: s.tier, snippet: s.snippet, ...(input.kind === "book" ? { strong: s.strong && matchesIdentity(s) } : {}) } as LookupSource & { tier: "tier1" | "tier2" });
  }

  if (bareLocator) {
    const records = sources.flatMap(source => {
      const fields = bareUsRecord(source);
      return fields ? [{ source, fields }] : [];
    });
    // The official record can use a shorter caption than a repository. Select
    // that record intact, while still refusing conflicting publication years.
    const official = records.filter(r => classifySource(r.source.url) === "official");
    const candidates = official.length ? official : records;
    const identities = new Set(candidates.map(r => `${normalizeTitle(r.fields.caseName)}|${r.fields.year}`));
    const yearConflict = new Set(records.map(r => r.fields.year)).size > 1;
    if (identities.size !== 1 || yearConflict) {
      empty.identity.conflicts.push(identities.size > 1 || yearConflict ? "ambiguous_record" : "no_identity_matched_source");
      return empty;
    }
    const [{ source, fields }] = candidates;
    empty.identity = { matched: true, jurisdiction: "US", year: fields.year, anchors: [`reporter:${bareLocator.volume} U.S. ${bareLocator.firstPage}`], conflicts: [] };
    empty.fields = fields;
    for (const [key, value] of Object.entries(fields)) {
      empty.grounded[key] = true;
      empty.provenance[key] = { value, sourceUrl: source.url, sourceTitle: source.title, basis: basisFor(classifySource(source.url), source === officialLocatorRecord) };
    }
    return empty;
  }

  // ── Identity matching ──
  const identitySources = sources.filter(matchesIdentity);

  if (parties) {
    empty.identity.anchors.push(`parties:${normalizePartyName(parties[0])} v ${normalizePartyName(parties[1])}`);
    const docket = input.rawInput.match(/\bNo\.\s+[A-Za-z0-9-]+/)?.[0];
    if (docket) empty.identity.anchors.push(`docket:${docket}`);
  } else if (titleHint) {
    empty.identity.anchors.push(`title:${titleHint}`);
    if (authorHint) empty.identity.anchors.push(`author:${authorHint}`);
  }

  if (identitySources.length === 0) {
    if (input.kind === "book_chapter") empty.identity.conflicts.push("chapter_identity_unconfirmed");
    empty.identity.conflicts.push("no_identity_matched_source");
    return empty;
  }
  empty.identity.matched = true;
  if (chapterHint) empty.identity.anchors.push(`chapter:${chapterHint}`);

  // ── Identity discovery: resolve jurisdiction from evidence, never guess ──
  let deferredRecordAmbiguity: (() => ForeignLookupResult) | null = null;
  if (input.kind === "case" && isUnresolvedJurisdiction(input.jurisdiction)) {
    const strongIds = identitySources.filter((s) => s.strong);
    const records: Array<{ jurisdiction: "US" | "UK"; sig: string; label: string; url: string; rank: number }> = [];
    for (const s of strongIds) {
      const r = resolveRecordJurisdiction(s);
      if (r) records.push(r);
    }
    if (records.length === 0) {
      empty.identity.matched = false;
      empty.identity.conflicts.push("jurisdiction_unresolved");
      return empty;
    }
    const jurs = new Set(records.map((r) => r.jurisdiction));
    // Distinct records with a concrete citation signature.
    const bySig = new Map<string, (typeof records)[number]>();
    for (const r of records) if (r.sig && !bySig.has(r.sig)) bySig.set(r.sig, r);
    const counts = new Map<string, number>();
    for (const r of records) if (r.sig) counts.set(r.sig, (counts.get(r.sig) ?? 0) + 1);
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const tieAtTop = sorted.length > 1 && sorted[0][1] === sorted[1][1];
    const noUserAnchor = !input.parsedFields?.court && !input.parsedFields?.year &&
      !/\b(19|20)\d{2}\b/.test(input.rawInput);
    const recordAmbiguity = (): ForeignLookupResult => {
      empty.identity.matched = false;
      empty.identity.conflicts.push(jurs.size > 1 ? "ambiguous_jurisdiction" : "ambiguous_record");
      const opts = [...bySig.values()];
      for (const r of records) {
        if (!opts.some((o) => o.jurisdiction === r.jurisdiction)) opts.push(r);
      }
      empty.disambiguation = opts
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 5)
        .map((r) => ({ jurisdiction: r.jurisdiction, label: r.label, url: r.url }));
      return empty;
    };
    if (jurs.size > 1) return recordAmbiguity();
    // One jurisdiction but tied records: decision grouping below decides
    // (several rulings → choice; parallel reports of one ruling → report
    // choice). Without decision records the earlier record list is kept.
    if (tieAtTop && noUserAnchor) deferredRecordAmbiguity = recordAmbiguity;
    const resolved = [...jurs][0];
    input = { ...input, jurisdiction: resolved };
    empty.jurisdiction = resolved;
    empty.identity.jurisdiction = resolved;
    empty.identity.jurisdictionDiscovered = true;
    empty.diagnostics.jurisdictionResolvedBy = records[0].url;
    // Keep only identity sources consistent with the resolved jurisdiction.
    for (let i = identitySources.length - 1; i >= 0; i--) {
      const r = resolveRecordJurisdiction(identitySources[i]);
      if (r && r.jurisdiction !== resolved) identitySources.splice(i, 1);
    }
  } else if (input.kind === "case" && (input.jurisdiction === "US" || input.jurisdiction === "UK")) {
    empty.identity.jurisdiction = input.jurisdiction;
  }

  // ── Per-source extraction + grounding ────────────────────────────────────
  // Weak sources assist discovery but never ground fields alone.
  const userCourt = input.parsedFields?.court;
  const userYear = input.parsedFields?.year ?? input.rawInput.match(/\b(19|20)\d{2}\b/)?.[0];
  const strongMatched = identitySources.filter((s) => s.strong);

  // ── Case location records → decisions → location (Stage 2) ─────────────
  // Every reported location is one complete record; records are grouped by
  // decision before any location is chosen, and parallel reports of one
  // decision are offered as a choice (priority rule not yet verified).
  let inspectedPage: string | null | undefined;
  let inspectedUrl: string | undefined;
  if (input.kind === "case" && (input.jurisdiction === "US" || input.jurisdiction === "UK")) {
    const jur = input.jurisdiction;
    let evidence = strongMatched.flatMap((s) => boundChains(s, jur));
    if (evidence.length === 0 && strongMatched.length > 0 && !strongMatched.some((s) => nonLocationCase(s, jur))) {
      // Bounded single-page inspection (one fetch, no link following).
      const best = strongMatched[0];
      inspectedUrl = best.url;
      const page = await fetchPageText(best.url, doFetch, undefined, "tier1", budget);
      inspectedPage = page ? page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200_000) : null;
      if (inspectedPage) evidence = boundChains(best, jur, inspectedPage);
    }
    if (evidence.length > 0) return finishCaseDecisions(evidence, jur);
  }
  if (deferredRecordAmbiguity) return deferredRecordAmbiguity();

  function finishCaseDecisions(evidence: ChainEvidence[], jur: "US" | "UK"): ForeignLookupResult {
    const userNeutral = input.parsedFields?.neutral;
    const anchorConflicts: string[] = [];
    // UK: decisions with official Law Reports are listed first (nothing is auto-picked).
    const decisions = orderDecisionsForChoice(groupCaseDecisions(evidence, jur)).filter((d) => {
      if (userCourt && d.court && normalizeCourtName(d.court) !== normalizeCourtName(userCourt)) {
        anchorConflicts.push(`court:${userCourt} vs ${d.court}`);
        return false;
      }
      const years = [d.decisionYear, ...d.locations.map((l) => l.volumeYear)].filter((y): y is string => !!y);
      if (userYear && years.length > 0 && !years.includes(userYear)) {
        anchorConflicts.push(`year:${userYear} vs ${years[0]}`);
        return false;
      }
      if (userNeutral && d.neutral && normalizeCourtName(d.neutral) !== normalizeCourtName(userNeutral)) {
        anchorConflicts.push(`neutral:${userNeutral} vs ${d.neutral}`);
        return false;
      }
      return true;
    });
    if (decisions.length === 0) {
      empty.identity.matched = false;
      empty.identity.conflicts.push(...anchorConflicts);
      return empty;
    }
    empty.caseDecisions = decisions;
    if (decisions.length > 1) {
      empty.identity.matched = false;
      empty.identity.conflicts.push("ambiguous_record");
      empty.disambiguation = decisions.slice(0, 5).map((d) => ({
        jurisdiction: d.jurisdiction,
        label: decisionLabel(d),
        url: d.locations[0]?.sourceUrl ?? d.neutralSourceUrl ?? d.sourceUrls[0],
      }));
      return empty;
    }
    const d = decisions[0];
    const selectable = selectableLocations(d);
    const suppliedLocation = !!(input.parsedFields?.reporter && input.parsedFields?.firstPage);
    let chosen: CaseLocationRecord | undefined;
    if (!suppliedLocation) {
      if (selectable.length === 1) chosen = selectable[0];
      else if (selectable.length > 1) empty.locationChoiceRequired = true;
    }
    empty.identity.conflicts.push(...d.locationConflicts);
    // Same grounding the app uses when the user later picks one of the choices.
    const grounded = groundDecisionFields(d, chosen, userYear);
    Object.assign(empty.fields, grounded.fields);
    Object.assign(empty.grounded, grounded.grounded);
    Object.assign(empty.provenance, grounded.provenance);
    empty.identity.court = empty.fields.court ?? input.parsedFields?.court;
    empty.identity.year = empty.fields.year ?? userYear;
    return empty;
  }

  type Candidate = { field: string; value: string; donor: LookupSource; inspected: boolean };
  const candidates: Candidate[] = [];

  const fieldsForSource = (text: string, pageTitle?: string): Record<string, string | undefined> => {
    if (input.kind === "case") {
      const c = extractCaseFromEvidence(text, input.jurisdiction);
      // Reported locations are owned by the decision records above; a location
      // the records did not bind to this caption is never accepted field by field.
      if (!c || c.volume || c.reporter || c.neutral || c.ukSeries) return {};
      if (input.jurisdiction === "UK") {
        return {
          // Field names match the deterministic UK renderer.
          neutral: c.neutral,
          reporter: c.ukSeries,
          reporterVolume: c.ukVolume,
          firstPage: c.firstPage,
          court: c.neutral ? undefined : c.court,
          year: c.year,
        };
      }
      return {
        volume: c.volume,
        reporter: c.reporter,
        firstPage: c.firstPage,
        court: c.court,
        year: c.year,
        docket: c.docket,
        databaseIdentifier: c.databaseIdentifier,
        decisionDate: c.decisionDate,
      };
    }
    if (input.kind === "book" || input.kind === "book_chapter") return bookPublication(text);
    const w = extractWorkFromEvidence(text, input.kind, pageTitle);
    return {
      volume: w.volume,
      journal: w.journal,
      firstPage: w.firstPage,
      year: w.year,
      edition: w.edition,
    };
  };

  // Identity-conflict filter: a source that disagrees with a user-supplied
  // identity anchor (court / year) is discarded entirely.
  const usable = strongMatched.filter((s) => {
    const ev = `${s.title ?? ""} ${s.snippet ?? ""}`;
    const c = input.kind === "case" ? extractCaseFromEvidence(ev, input.jurisdiction) : null;
    if (c) {
      if (userCourt && c.court && normalizeCourtName(c.court) !== normalizeCourtName(userCourt)) {
        empty.identity.conflicts.push(`court:${userCourt} vs ${c.court}`);
        return false;
      }
      if (userYear && c.year && userYear !== c.year) {
        empty.identity.conflicts.push(`year:${userYear} vs ${c.year}`);
        return false;
      }
    }
    return true;
  });
  if ((globalThis as { __FL_DEBUG?: boolean }).__FL_DEBUG) console.error("DBG identity", identitySources.length, "strong", strongMatched.length, "usable", usable.length);
  if (usable.length === 0 && strongMatched.length > 0) {
    return { ...empty, identity: { ...empty.identity, matched: false } };
  }
  if (usable.length === 0) return empty;

  for (const s of usable) {
    const ev = sourceText(s);
    const f = fieldsForSource(ev, s.title);
    for (const [field, value] of Object.entries(f)) {
      if (!value) continue;
      if (field === "year" && userYear === value) continue; // user anchor ≠ new fact
      // The value was deterministically extracted from THIS source's evidence —
      // that is the grounding (basis: search_result_explicit for that source).
      candidates.push({ field, value, donor: s, inspected: false });
    }
  }

  // Bounded single-page inspection of the best identity-matched strong source
  // when snippets yielded nothing. One fetch maximum; no link following.
  // One fetch maximum: reuse the page already inspected above, never a second one.
  if (candidates.length === 0 && (inspectedUrl === undefined || inspectedUrl === usable[0].url)) {
    const best = usable[0];
    const page = budgetPage && budgetPage.url === best.url ? budgetPage.text
      : inspectedUrl ? inspectedPage : await fetchPageText(best.url, doFetch, undefined, "tier1", budget);
    if (page) {
      const plain = page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200_000);
      const pageNamesWork = (!authorHint || authorEvidenceStatus(authorHint, plain) === "match")
        && (!titleHint || titleMatches(plain, titleHint));
      if (pageNamesWork) {
        const f = fieldsForSource(plain, best.title);
        for (const [field, value] of Object.entries(f)) {
          if (!value) continue;
          if (field === "year" && userYear === value) continue;
          candidates.push({ field, value, donor: best, inspected: true });
        }
      }
    }
  }

  // ── Different-work isolation for cases ─────────────────────────────────
  // Sources quoting a DIFFERENT decision (e.g. an overruling case citing the
  // target) cluster apart; keep only the plurality cluster.
  {
    const sig = (c: Candidate) => {
      const f = fieldsForSource(sourceText(c.donor));
      const vol = f.volume ?? f.reporterVolume ?? "";
      const pg = f.firstPage ?? "";
      const neu = f.neutral ?? "";
      return vol || pg || neu ? `${neu}|${vol}|${pg}` : "";
    };
    const groups = new Map<string, number>();
    const sigOf = new Map<Candidate, string>();
    for (const c of candidates) {
      const g = sig(c);
      sigOf.set(c, g);
      if (g) groups.set(g, (groups.get(g) ?? 0) + 1);
    }
    let best = "";
    let bestN = 0;
    let tie = false;
    for (const [g, n] of groups) {
      if (n > bestN) { best = g; bestN = n; tie = false; }
      else if (n === bestN) tie = true;
    }
    if (best && !tie) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        const g = sigOf.get(candidates[i]) ?? "";
        if (g && g !== best) candidates.splice(i, 1);
      }
    }
  }

  // ── Field-level acceptance with conflict detection ───────────────────────
  // Identity anchors conflicting → handled above (discard source). A
  // NON-identity field on which two identity-matched sources disagree → that
  // field stays missing; the other grounded fields survive.
  const byField = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byField.get(c.field) ?? [];
    list.push(c);
    byField.set(c.field, list);
  }
  const journalKey = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (input.kind === "book" || input.kind === "book_chapter") {
    // A user-stated edition ("second edition") owns the year: only a record of that
    // same edition may donate it. The stated edition itself is kept as supplied.
    const statedEdition = editionOrdinal(input.parsedFields?.edition);
    if (statedEdition !== null) {
      const sameEdition = new Set((byField.get("edition") ?? [])
        .filter((candidate) => editionOrdinal(candidate.value) === statedEdition).map((candidate) => candidate.donor.url));
      const years = (byField.get("year") ?? []).filter((candidate) =>
        sameEdition.has(candidate.donor.url) ||
        (statedEdition === 1 && !(byField.get("edition") ?? []).some((e) => e.donor.url === candidate.donor.url)));
      if (years.length) byField.set("year", years); else byField.delete("year");
      byField.delete("edition");
    }
    const values = (field: string) => new Set((byField.get(field) ?? []).map((candidate) => candidate.value));
    // A year and an edition describe one publication. Disagreeing years mean the
    // edition stated by only one of those records is not a shared fact.
    if (values("year").size > 1) {
      const years = [...values("year")].sort();
      if (years.length <= 4) empty.identity.conflicts.push(`year:editions:${years.join(",")}`);
      byField.delete("year"); byField.delete("edition");
    }
    if (values("edition").size > 1) { byField.delete("edition"); byField.delete("year"); }
    const yearDonors = new Set((byField.get("year") ?? []).map((candidate) => candidate.donor.url));
    const editionDonors = new Set((byField.get("edition") ?? []).map((candidate) => candidate.donor.url));
    if (yearDonors.size && editionDonors.size && [...yearDonors].some((url) => !editionDonors.has(url))) byField.delete("edition");
  }
  for (const [field, list] of byField) {
    const distinct = new Set(list.map((c) => field === "journal" ? journalKey(c.value) : c.value));
    if ((globalThis as { __FL_DEBUG?: boolean }).__FL_DEBUG) console.error("DBG byfield", field, JSON.stringify([...distinct]), "cands", list.length);
    if (distinct.size > 1) continue; // conflicting non-identity field → missing
    const chosen = list.find((c) => c.inspected) ?? list[0];
    const quality = classifySource(chosen.donor.url);
    if (quality === "weak") continue;
    empty.fields[field] = chosen.value;
    empty.grounded[field] = true;
    empty.provenance[field] = {
      value: chosen.value,
      sourceUrl: chosen.donor.url,
      sourceTitle: chosen.donor.title,
      basis: basisFor(quality, chosen.inspected),
    };
  }

  if (input.kind === "case") {
    empty.identity.court = empty.fields.court ?? input.parsedFields?.court;
    empty.identity.year = empty.fields.year ?? userYear;
  }
  return empty;
}

export function isUnresolvedJurisdiction(j: ForeignLookupJurisdiction): boolean {
  return j === "UNKNOWN" || j === "OTHER";
}

const UK_HOST_RE = /(^|\.)(bailii\.org|supremecourt\.uk|nationalarchives\.gov\.uk|judiciary\.uk|legislation\.gov\.uk)$|\.uk$/;
const US_HOST_RE = /(^|\.)(courtlistener\.com|law\.cornell\.edu|justia\.com|supremecourt\.gov|uscourts\.gov|govinfo\.gov|casetext\.com)$/;

/**
 * Determine the jurisdiction of ONE identity-matched source from its own
 * evidence: an explicit citation form first, the host of an official /
 * recognised database second. Returns null when the source proves nothing.
 */
export function resolveRecordJurisdiction(
  s: { url: string; title?: string; snippet?: string },
): { jurisdiction: "US" | "UK"; sig: string; label: string; url: string; rank: number } | null {
  const ev = `${s.title ?? ""} ${s.snippet ?? ""}`;
  const q = classifySource(s.url);
  const rank = q === "official" ? 0 : q === "database" ? 1 : 2;
  const label = (s.title ?? s.url).slice(0, 160);
  const uk = extractCaseFromEvidence(ev, "UK");
  if (uk && (uk.neutral || uk.ukSeries)) {
    return { jurisdiction: "UK", sig: `UK|${uk.year ?? ""}|${uk.neutral ?? ""}|${uk.ukSeries ?? ""}|${uk.firstPage ?? ""}`, label, url: s.url, rank };
  }
  const us = extractCaseFromEvidence(ev, "US");
  if (us && (us.volume || us.docket || us.databaseIdentifier)) {
    return { jurisdiction: "US", sig: `US|${us.volume ?? ""}|${us.reporter ?? ""}|${us.firstPage ?? ""}|${us.docket ?? ""}|${us.databaseIdentifier ?? ""}`, label, url: s.url, rank };
  }
  const host = hostOf(s.url) ?? "";
  if (UK_HOST_RE.test(host)) return { jurisdiction: "UK", sig: "", label, url: s.url, rank };
  if (US_HOST_RE.test(host)) return { jurisdiction: "US", sig: "", label, url: s.url, rank };
  return null;
}

function normalizeCourtName(s: string): string {
  return s.toLowerCase().replace(/[.\s]/g, "");
}

function extractTitleHint(input: ForeignLookupInput): string | null {
  if (input.parsedFields?.articleTitle) return input.parsedFields.articleTitle;
  if (input.parsedFields?.bookTitle) return input.parsedFields.bookTitle;
  if (input.parsedFields?.chapterTitle) return input.parsedFields.chapterTitle;
  // Fallback: longest comma-separated segment that looks like a title.
  const segs = input.rawInput.split(",").map((s) => s.trim()).filter((s) => s.length > 10);
  return segs.sort((a, b) => b.length - a.length)[0] ?? null;
}

function extractAuthorHint(input: ForeignLookupInput): string | null {
  if (input.parsedFields?.authors) return input.parsedFields.authors;
  if (input.parsedFields?.author) return input.parsedFields.author;
  const m = input.rawInput.match(/^\s*([A-Z][A-Za-z.\s]+?),/);
  return m ? m[1].trim() : null;
}

import type { ArticleRequest, ArticleResolution } from "./hebrewArticleEvidence.ts";
import { normalizeArticleText } from "./hebrewArticleEvidence.ts";
import { isHebrewArticleRecordUrl, type ArticleReadOutcome } from "./hebrewArticleRecord.ts";

const FIXTURES = {
  friedmann: {
    input: 'דניאל פרידמן "עוד לפרשנות החקיקה הישראלית החדשה"',
    sources: ['danielfriedmann.com/wp-content/uploads/2010/11/iyunei-mishpat-05-3-463.pdf', 'danielfriedmann.com/prof-articles'],
  },
  pelled_avraham: {
    input: 'עומר י׳ פלד ורונן אברהם "צדק עיוור"',
    sources: ['sites.biu.ac.il/en/omer-pelled/research-outputs',
      'cris.biu.ac.il/en/publications/צדק-עיוור-מתי-על-בתי-המשפט-להתעלם-ממה-שרואות-עיניהם-בחישוב-הפיצוי-2'],
  },
} as const;

type Phase = "initial" | "fallback";
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const CAP = 20;

export function createHebrewArticleDiagnostic(args: {
  userId: string;
  request: ArticleRequest;
  setting?: string;
  now?: number;
}) {
  const now = args.now ?? Date.now();
  const [account, expiry, extra] = args.setting?.split("|") ?? [];
  const until = expiry && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(expiry) ? Date.parse(expiry) : NaN;
  if (extra !== undefined || !account || !UUID.test(account) || args.userId !== account ||
      !Number.isFinite(until) || until <= now || until - now > 30 * 60_000 || args.request.kind !== "journal") return null;
  if (new Date(until).toISOString() !== expiry.replace(/Z$/, ".000Z")) return null;
  const input = normalizeArticleText(args.request.raw);
  const fixture = (Object.keys(FIXTURES) as (keyof typeof FIXTURES)[]).find(key => normalizeArticleText(FIXTURES[key].input) === input);
  if (!fixture) return null;
  const reads: Array<{ phase: Phase; knownSource: boolean; outcome: ArticleReadOutcome }> = [];
  const search: Partial<Record<Phase, { results: number; citations: number; eligible: number; knownResultRank: number; knownCitationRank: number; knownEligible: boolean }>> = {};
  function known(value: unknown): boolean {
    if (typeof value !== "string") return false;
    try {
      const u = new URL(value);
      return FIXTURES[fixture!].sources.some(s => s === u.hostname.replace(/^www\./, "") + decodeURIComponent(u.pathname).replace(/\/$/, ""));
    } catch { return false; }
  }
  function rows(raw: unknown): unknown[] { return Array.isArray(raw) ? raw.slice(0, CAP) : []; }
  function url(raw: unknown): unknown { return raw && typeof raw === "object" && "url" in raw ? raw.url : undefined; }
  const traceId = crypto.randomUUID();
  return {
    observeSearch(phase: Phase, rawResults: unknown, rawCitations: unknown) {
      const results = rows(rawResults).map(url);
      const citations = rows(rawCitations);
      const eligible = results.filter((s): s is string => typeof s === "string" && isHebrewArticleRecordUrl(s));
      search[phase] = { results: results.length, citations: citations.length, eligible: new Set(eligible).size,
        knownResultRank: results.findIndex(known) + 1, knownCitationRank: citations.findIndex(known) + 1,
        knownEligible: eligible.some(known) };
    },
    observeRead(phase: Phase, sourceUrl: string, outcome: ArticleReadOutcome) {
      if (reads.length < 4) reads.push({ phase, knownSource: known(sourceUrl), outcome });
    },
    snapshot(resolution: ArticleResolution, observedNow = Date.now()) {
      if (observedNow >= until) return null;
      const fieldNames = ["author", "articleTitle", "journalName", "volume", "firstPage", "year", "hebrewYear"] as const;
      const fields = Object.fromEntries(fieldNames.map(name => [name, resolution.provenance[name]?.status ?? "missing"]));
      return { schema: 1, traceId, fixture, search, reads, fields };
    }
  };
}

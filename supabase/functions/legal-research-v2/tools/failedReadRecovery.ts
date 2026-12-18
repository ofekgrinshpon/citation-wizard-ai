/**
 * Select at most ONE existing result handle. No rediscovery, network access,
 * URL construction, document text, or model-supplied source IDs. This is
 * discovery only: runFetch and the normal evidence gates still own admission.
 */
import type { ExpectedAuthorityIdentity, Intake, SearchResult } from "../types.ts";
import { canonicalDocketIdsOf, detectDockets } from "../shared/primitives.ts";
import { normalizeMalformedUrl } from "../shared/urlNormalize.ts";
import { isSafeFetchUrl } from "../shared/urlSafety.ts";
import { normalizeUrlKey } from "../evidence/evidenceStore.ts";
import { isAcceptableAlternativeHost, isSameWork } from "./alternativeCopy.ts";
import { identityFromSearchResult } from "./sameWorkRecovery.ts";
import { isCorpusId } from "./corpusHandle.ts";
import { statuteCoreName } from "./authorityCorroboration.ts";

const CASE_REQUEST = /פסיק[הת]|פסק(?:י)?[\s־-]+(?:ה)?דין|הלכ(?:ה|ות)\s+פסוק|\b(?:case[ -]?law|judg[e]?ments?|precedents?)\b/iu;

export function wantsCaseLaw(intake: Intake): boolean {
  const request = [intake.question, ...(intake.task_plan?.requirements ?? [])].join(" ");
  if (/(?:בלי|ללא|אין צורך ב|אל תחפש)\s*(?:ה?פסיקה|פסקי?[\s־-]+דין)|\b(?:without|no)\s+case[ -]?law\b/iu.test(request)) return false;
  return !!intake.docket_obligations?.length || CASE_REQUEST.test(request);
}

/** Ranking hints only. A docket buried in a snippet is not a judgment. */
export function primaryCaseScore(r: SearchResult): number {
  const type = r.possible_source_type?.toLowerCase() ?? "";
  if (r.candidate_kind === "discovery_entry" ||
    /^(?:journal_article|article|academic|knesset_research|israeli_law|statute|legislation|commentary)$/u.test(type) ||
    /(?:מאמר|תקציר|פרשנות|סקירה|סיכום פסק|ניתוח פסק|\b(?:article|commentary|summary|case note)\b)/iu.test(r.title)) return -1;
  const officialCourt = !!r.url && /^https?:\/\/(?:[\w-]+\.)*court\.gov\.il\//i.test(r.url);
  if (/^(?:caselaw|case_law|case|judgment|judgement|supreme_court_il)$/u.test(type)) return 5;
  if (canonicalDocketIdsOf(r.title).length) return officialCourt ? 5 : 4;
  if (r.local_match_basis === "case_number_exact" && r.expected_identity?.docket) return 4;
  if (/(?:פסק[\s־-]+דין|פס["״]ד|\bjudg[e]?ment\b)/iu.test(r.title)) return officialCourt ? 4 : 2;
  if (officialCourt && r.possible_docket) return 2;
  return 0;
}

type Alternative = {
  result_id: string;
  expected_identity?: ExpectedAuthorityIdentity;
  reason: "same_authority" | "same_work" | "primary_case";
};

function urlKey(url?: string): string {
  return url ? normalizeUrlKey(normalizeMalformedUrl(url)).replace(/^https?:/i, "") : "";
}

function usable(r: SearchResult): boolean {
  if (r.candidate_kind === "discovery_entry" || r.origin === "user_document") return false;
  if (r.local_document_id) {
    return (r.origin === "corpus" || r.origin === "local_corpus") &&
      r.candidate_kind === "local_document" && isCorpusId(r.local_document_id);
  }
  if (!r.url || !isSafeFetchUrl(r.url) || !isAcceptableAlternativeHost(r.url)) return false;
  const url = new URL(r.url);
  return !url.username && !url.password &&
    !/(?:^|\/)(?:signin|login|captcha|search)(?:\/|$)/i.test(url.pathname) &&
    !/[?&](?:token|password|signature|access_token|api_key)=/i.test(url.search);
}

function matchesDocket(target: string, candidate: string): boolean {
  const wanted = canonicalDocketIdsOf(target);
  const ids = canonicalDocketIdsOf(candidate);
  if (wanted.length) return wanted.length === 1 && ids.length === 1 && wanted[0] === ids[0];
  // A bare number must still match in full. Never infer a different
  // proceeding type if the target actually specified one.
  const num = target.trim().replace(/-/g, "/");
  if (!/^\d{1,6}(?:\/\d{1,4}){1,2}$/.test(num)) return false;
  if (ids.length) return ids.length === 1 && detectDockets(candidate)[0]?.number === num;
  return candidate.trim().replace(/-/g, "/") === num;
}

function matchesAuthority(target: ExpectedAuthorityIdentity, r: SearchResult): boolean {
  const declared = r.expected_identity;
  if (target.docket) {
    if (declared?.statute || (declared?.docket && !matchesDocket(target.docket, declared.docket))) return false;
    if (primaryCaseScore(r) < 1) return false;
    if (canonicalDocketIdsOf(r.title).length) return matchesDocket(target.docket, r.title);
    return r.local_match_basis === "case_number_exact" && !!declared?.docket;
  }
  if (!target.statute || declared?.docket || primaryCaseScore(r) > 0) return false;
  if (target.section && declared?.section && target.section !== declared.section) return false;
  const name = statuteCoreName(target.statute);
  return !!name && (!declared?.statute || statuteCoreName(declared.statute) === name) &&
    statuteCoreName(r.title) === name;
}

export function selectReadAlternative(input: {
  intake: Intake;
  discovered: ReadonlyMap<string, SearchResult>;
  failedResultId?: string;
  failedUrl?: string;
  expected?: ExpectedAuthorityIdentity;
  attemptedUrls?: Iterable<string | undefined>;
  attemptedIds?: Iterable<string>;
}): Alternative | null {
  const { intake, discovered } = input;
  if (intake.task_plan?.external_search === false || intake.task_plan?.search_scope === "corpus") return null;
  const failed = input.failedResultId ? discovered.get(input.failedResultId)
    : input.failedUrl && [...discovered.values()].find(r => urlKey(r.url) === urlKey(input.failedUrl));
  if (!failed || !failed.url || (input.failedUrl && urlKey(input.failedUrl) !== urlKey(failed.url))) return null;
  const seen = new Set(Array.from(input.attemptedUrls ?? [], urlKey));
  seen.add(urlKey(failed.url));
  const attempts = new Set(input.attemptedIds ?? []);
  attempts.add(failed.result_id);
  const deadLocal = new Set([...attempts].map(id => discovered.get(id)?.local_document_id).filter(Boolean));
  const dockets = intake.docket_obligations ?? [];
  const statutes = intake.statute_obligations ?? [];
  const requested = dockets.length ? dockets.map(d => d.display)
    : detectDockets(intake.question).map(d => d.prefix_he + " " + d.number);
  const pinned = failed.expected_identity ?? input.expected;
  if (pinned && (typeof pinned !== "object" || (pinned.docket && pinned.statute) ||
    [pinned.docket, pinned.statute, pinned.section].some(v => v != null && typeof v !== "string"))) return null;
  let target: ExpectedAuthorityIdentity | undefined;
  if (requested.length || statutes.length) {
    // Do not guess which named authority a failed result was meant to serve.
    if (pinned?.docket) {
      const requestedDocket = requested.find(d => matchesDocket(d, pinned.docket!) || matchesDocket(pinned.docket!, d));
      if (!requestedDocket) return null;
      target = { docket: requestedDocket };
    } else if (pinned?.statute) {
      const statute = statutes.find(s => statuteCoreName(s.statute) === statuteCoreName(pinned.statute!) &&
        (!s.section || !pinned.section || pinned.section === s.section));
      if (!statute) return null;
      target = { statute: statute.statute, section: statute.section ?? pinned.section };
    } else if (requested.length + statutes.length === 1) {
      target = requested.length ? { docket: requested[0] }
        : { statute: statutes[0].statute, section: statutes[0].section ?? undefined };
    } else return null;
  } else if (pinned?.docket || pinned?.statute) target = pinned;
  else if (failed.authority_key || /\b\d{1,6}(?:-\d\d-\d\d|\/\d{2,4})\b|\sנ['׳]\s/.test(intake.question)) return null;

  const caseSearch = wantsCaseLaw(intake);
  const identity = identityFromSearchResult(failed);
  let chosen: Alternative | null = null, best = -Infinity;
  for (const [id, r] of discovered) {
    if (r.result_id !== id || attempts.has(id) || !usable(r)) continue;
    if (r.local_document_id ? deadLocal.has(r.local_document_id) : seen.has(urlKey(r.url))) continue;
    const score = primaryCaseScore(r);
    let reason: Alternative["reason"];
    if (target) {
      if (!matchesAuthority(target, r)) continue;
      reason = "same_authority";
    } else if (caseSearch) {
      if (score <= 0 || r.expected_identity?.statute) continue;
      reason = "primary_case";
    } else {
      if (score > 0 || primaryCaseScore(failed) > 0 ||
        !isSameWork(identity, identityFromSearchResult(r)).same_work) continue;
      reason = "same_work";
    }
    const rank = score + (r.local_document_id ? 6 : 0);
    if (rank > best) {
      best = rank;
      chosen = { result_id: id, reason, ...(target ? { expected_identity: target } : {}) };
    }
  }
  return chosen;
}

// A title that resembles a docket is not enough. Weigh the actual subject
// in the title and excerpt, preserving provider order for equally useful hits.
// The query stays in memory and never becomes a citation or a stored snippet.
export function rankByCaseRelevance(results: SearchResult[], query: string): void {
  const generic = new Set("פסק פסקי דין פסיקה בית משפט המשפט עליון העליון מחוזי שלום ישראל ישראלית בישראל judgment court case law".split(" "));
  const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [...new Set(words(query).filter(t => t.length >= 2 && !generic.has(t)))].slice(0, 16);
  const score = (r: SearchResult) => {
    const base = primaryCaseScore(r);
    const title = words(r.title);
    const snippet = words(r.snippet ?? "");
    const contains = (a: string[], t: string) => a.some(w =>
      w === t || (w.length === t.length + 1 && /^[ובלהמכש]/u.test(w) && w.slice(1) === t));
    const topical = terms.reduce((n, t) => n + (contains(title, t) ? 4 : contains(snippet, t) ? 2 : 0), 0);
    const text = title.concat(snippet).join(" ");
    const adjacent = terms.slice(1).some((t, i) => text.includes(terms[i] + " " + t));
    return (base > 0 ? 8 : base < 0 ? -8 : 0) + base + topical + (adjacent ? 3 : 0);
  };
  const scores = new Map(results.map(r => [r, score(r)]));
  results.sort((a,b) => scores.get(b)! - scores.get(a)!);
}

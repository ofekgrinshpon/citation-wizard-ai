import { lookupOfficialIsraeliLaw } from "../_shared/israeliLaw/officialLookup.ts";
import { resolveClassifiedIsraeliLaw, resolveIsraeliPrimaryLaw } from "../_shared/israeliLaw/resolver.ts";
import { ADAR_BENCHMARK_UNTIL, authorizeAdarBenchmark, makeAdarBenchmark } from "../_shared/adarArticleBenchmark.ts";
import { parseUkSupremeLocator } from "../_shared/citationPure/ukSupremeLocator.ts";
import { parseUsReporterLocator } from "../_shared/citationPure/usReporterLocator.ts";
import { parseContinental } from "../_shared/citationPure/continentalEvidence.ts";
import { buildGroundedHebrewJournalResultType, buildHebrewArticleValidation } from "../_shared/hebrewArticleValidation.ts";
import { fetchHebrewArticleRecords } from "../_shared/hebrewArticleRecord.ts";
import { PADI_EVIDENCE_DOMAINS, verifiedPadiPublication, findTypedPadiEvidence, findTypedPadiCitation, mergeTypedPadiEvidence, typedPadiDraftMatches, typedPadiMarker, typedSupremeFilingYear, type TypedPadiEvidence, type TypedPadiTarget } from "../_shared/padiPublicationEvidence.ts";
import { isRoleWordParty } from "../_shared/partyRoleWords.ts";
import { parseHebrewBookReply, isHebrewBookTitleQuery, projectHebrewBookProof, buildHebrewBookChoice, hebrewBookPartial, selectHebrewBook } from "../_shared/citationPure/hebrewBookChoice.ts";
import { resolveNeutralDocket } from "./neutralDocket.ts";
import { authorizeBookEvidence, bookEvidenceEnabled, evaluateBookEvidence } from "./bookEvidenceRoute.ts";
import { bookCrossrefTarget } from "./bookCrossrefTarget.ts";
import { lookupBookCrossref } from "./bookCrossrefRoute.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { trackedFetch as telemetryTrackedFetch, withCostTelemetry, setTelemetryFromBody, recordZeroWork, type CostStage } from "../_shared/costTelemetry.ts";
import { citationRecoveryInput } from "../_shared/citationRecovery.ts";
import { CitationUsageGuard, citationFingerprint, citationRefundReceipt, isUnstructuredCitationRefusal, withCitationProviderOutcome, observeCitationProviderFetch, markCitationProviderUnknown, citationProviderOutcomeUnknown } from "../_shared/citationUsageGuard.ts";
import { cleanSingleCitation, completeLegacyReferralCitation, deliverVerifiedReferralCitation, parseReferralVerifiedSourceBody, usableVerifiedReferralCitation } from "./referralQualification.ts";
import { acceptCountryResponse } from "../_shared/citationPure/countryLookup.ts";
import { acceptCitationCompletion } from "../_shared/citationPure/completion.ts";
import { renderJournalArticle, renderUkCase, renderUkStatute, renderUsCase, renderUsStatute } from "../_shared/citationPure/render.ts";

// Request-scoped failure observation survives retrieval helpers that catch and
// preserve the input. It cannot cross concurrent requests or telemetry IDs.
const trackedFetch: typeof telemetryTrackedFetch = (...args) => {
  const url = args[0] instanceof Request ? args[0].url : String(args[0]);
  const contract = url.startsWith("https://api.perplexity.ai/search") ? "search"
    : url.startsWith("https://api.perplexity.ai/chat/completions") ? "lookup"
    : args[2]?.stage === "formatter" ? "formatter" : "none";
  return observeCitationProviderFetch(() => telemetryTrackedFetch(...args), contract);
};

// ── Canonical database-name mapping (Rule 19.1 + extended sources) ──
// Maps a source URL host → canonical Hebrew database name. Used to override
// free-form values like "המאגר של בית המשפט העליון" that Perplexity returns.
const DB_BY_HOST: Array<[RegExp, string]> = [
  [/(^|\.)lite\.takdin\.co\.il$/i, "תקדין"],
  [/(^|\.)takdin\.co\.il$/i, "תקדין"],
  [/(^|\.)supremedecisions\.court\.gov\.il$/i, "אר\u05F4ש"],
  [/(^|\.)nevo\.co\.il$/i, "נבו"],
  [/(^|\.)psakdin\.co\.il$/i, "פסקדין"],
];
const ALLOWED_DB_NAMES = new Set([
  "נבו",
  "פדאור",
  "דינים",
  "תקדין",
  "אר\u05F4ש",
  "פסקדין",
]);
function normalizeDatabaseName(urls: unknown, fallback: unknown): string {
  const list = Array.isArray(urls) ? urls : urls ? [urls] : [];
  for (const u of list) {
    if (typeof u !== "string" || !u) continue;
    let host = "";
    try {
      host = new URL(u).hostname.toLowerCase();
    } catch {
      continue;
    }
    for (const [re, name] of DB_BY_HOST) {
      if (re.test(host)) return name;
    }
  }
  if (typeof fallback === "string" && fallback.trim()) {
    const f = fallback.trim();
    for (const allowed of ALLOWED_DB_NAMES) {
      if (f.includes(allowed)) return allowed;
    }
  }
  return "";
}
import { CASE_DOCKET_RE, CASE_TYPE_PREFIX_RE, CASE_TYPE_PREFIXES, findBareDocket } from "../_shared/caseTypePrefixes.ts";
import { classifyDocketCourt, buildCaseNumberQuery, buildCaseSystemPrompt, shouldRunPartyFollowup, shouldRunUnanchoredFollowup, buildPartyFollowupQuery, mergeFollowupFields, strictSnippetEvidence, SNIPPET_EVIDENCE_DB_NAME, isLowerCourt, isPrintedDistrictRef, groundOpenWebPartyResults } from "../_shared/caseLawQuery.ts";
import {
  TRUSTED_LEGAL,
  TRUSTED_PUB,
  TRUSTED_OLD_SUPREME_MIRRORS,
  countTrustedCitations,
  isTrustedHost,
  untrustedHosts,
  extractDocket,
  urlContainsDocket,
  urlContainsDocketVia,
  textContainsDocket,
  anyUrlContainsDocket,
  anyUrlContainsDocketVia,
  parseDocketNumber,
  docketLabel,
  docketPatternSource,
  isThreePartDocket,
  type DocketId,
  type DocketAnchorVia,
} from "../_shared/trustedHosts.ts";
import { normalizeHebrewNumberRanges } from "../_shared/hebrewNumberRange.ts";
import { runForeignLookup, articleLookupFallback, type ForeignLookupResult } from "./foreignLookup.ts";
import { bindFreeformLookup, chargeModel, createCitationBudget, bindFreeformResponseFields, freeformAwaitingModel, freeformLiveEnabled, freeformParserTransportAvailable, markBudgetUnknown, resolveFreeformBeforeLookup, type FreeformParserTransport } from "../_shared/citationPure/freeformInterpret.ts";
import { boundBookCompletion, prepareBookAwareCitationDelivery, resolveBookCompletion } from "../_shared/citationPure/bookFinal.ts";
import type { CitationRecoveryInput } from "../_shared/citationRecovery.ts";
import { isStatuteLookupRequest, validateStatuteRequest, resolveStatuteLookup } from "./statuteRoute.ts";
import { isCountryLookupRequest, ONCA_ID, parseSingapore, parseNzscNumber, parseIesc, resolveCountryLookup, validateCountryRequest } from "./countryRoute.ts";
import { guardPastedCitationRequest, needsNeutralDocketLookup, pastedCitationWarning, suppliedLookupFieldsMatch, type PastedCitationContract } from "../_shared/pastedCitation.ts";
import { createCitationDiagnosticCollector } from "../_shared/citationDiagnostic.ts";
import { authorizeCitationDiagnostic, isCitationDiagnosticPreflight, CITATION_DIAGNOSTIC_BUILD, CITATION_DIAGNOSTIC_PARSER } from "../_shared/citationDiagnosticGate.ts";
import { normalizeEditorPlacement } from "../_shared/articleCitationValidator.ts";
import {
  articleRawInput, createHebrewArticleRequest, collectHebrewArticleEvidence, groundedHebrewJournalFallback,
  resolveHebrewArticle, renderHebrewArticle, isCompleteHebrewArticle, newHebrewArticleTelemetry, unverifiedHebrewArticleSuggestion,
  cachedHebrewArticleEvidence, hebrewArticlePresentationFields,
  type ArticleEvidence,
} from "../_shared/hebrewArticleEvidence.ts";
import {
  isProvisionalCouncilDate,
  knessetLabel,
  knessetTermForDate,
  normalizeKnessetTerm,
} from "../_shared/knessetTerms.ts";


// ── Tier-2 open-web fallback (flag-gated) ──────────────────────────────────
// Tier-1 = existing call with `search_domain_filter` (high-authority legal
// sources). Tier-2 = single retry with the SAME prompt but no domain filter,
// then post-hoc trust gate over TRUSTED_LEGAL ∪ TRUSTED_PUB.
//
// Fires only when Tier-1 returns zero trusted citations. Off by default;
// flip `CITATION_CHAT_OPENWEB_FALLBACK=on` to enable.
const OPENWEB_FALLBACK_ON =
  ["on", "true", "1", "enabled"].includes(
    (Deno.env.get("CITATION_CHAT_OPENWEB_FALLBACK") || "").trim().toLowerCase(),
  );

interface PplxRunResult {
  resp: Response | null;        // last response (Tier-2 if it fired & helped, else Tier-1)
  tier: "tier1" | "tier2_openweb_fallback";
  tier1_trusted: number;
  tier2_fired: boolean;
  tier2_trusted: number;
  tier2_dropped_hosts: string[];
  docket_anchor_ok: boolean | null; // null = not applicable (no docket passed)
  docket_anchor_via: DocketAnchorVia; // "none" when not applicable or no match
}

/**
 * Run a Perplexity chat-completions call with optional Tier-2 open-web
 * fallback. `tier1Body` must include the existing `search_domain_filter`.
 * The caller still parses the returned Response exactly as before.
 *
 * Tier-2 keeps the same model/temperature/messages/max_tokens — only the
 * `search_domain_filter` is stripped.
 *
 * If `opts.dockedAnchor` is provided, Tier-2 is additionally required to
 * yield ≥1 trusted URL whose path contains the exact docket. This kills
 * adjacent-case contamination (e.g. neighboring docket 5819/24 hijacking a
 * search for 4769/24).
 */
/** Bounded stage base for the tiered helper, derived from its fixed log-tag prefix. */
function pplxStageBase(logTag: string): string {
  const p = logTag.split(":")[0];
  return p === "case-number" ? "case_retrieval"
    : p === "party" ? "case_party_retrieval"
    : p === "book" ? "book_retrieval"
    : p === "article" ? "article_retrieval"
    : p === "decision" ? "decision_retrieval"
    : "unspecified_x";
}

async function perplexityWithFallback(
  apiKey: string,
  tier1Body: Record<string, unknown>,
  logTag: string,
  opts?: { docketAnchor?: DocketId; forceOpenWebFallback?: boolean },
): Promise<PplxRunResult> {
  const result: PplxRunResult = {
    resp: null,
    tier: "tier1",
    tier1_trusted: 0,
    tier2_fired: false,
    tier2_trusted: 0,
    tier2_dropped_hosts: [],
    docket_anchor_ok: opts?.docketAnchor ? false : null,
    docket_anchor_via: "none",
  };

  const stageBase = pplxStageBase(logTag);
  const t1 = await trackedFetch("https://api.perplexity.ai/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(tier1Body),
  }, { stage: `${stageBase}_tier1` as CostStage });
  result.resp = t1;

  const fallbackEnabled = OPENWEB_FALLBACK_ON || opts?.forceOpenWebFallback === true;
  if (!fallbackEnabled || !t1.ok) {
    if (fallbackEnabled) {
      console.log(`[pplx-fallback:${logTag}] tier1 not ok (${t1.status}); skipping fallback`);
    }
    return result;
  }

  // Peek at citations without consuming the caller's stream.
  let t1Json: Record<string, unknown> | null = null;
  try {
    const cloned = t1.clone();
    t1Json = await cloned.json();
  } catch {
    return result;
  }
  const t1Cit = (t1Json?.citations as unknown) ?? [];
  result.tier1_trusted = countTrustedCitations(t1Cit, TRUSTED_LEGAL);

  // Tier-1 docket-anchor check. If a docket was provided and Tier-1 has
  // trusted citations but NONE anchor the docket, escalate to Tier-2 — the
  // trusted hits are about other cases (adjacent-docket contamination).
  let tier1DocketAnchored = true;
  if (opts?.docketAnchor) {
    const t1TrustedUrls = Array.isArray(t1Cit)
      ? (t1Cit as unknown[]).filter((u) =>
          typeof u === "string" &&
          TRUSTED_LEGAL.some((d) => {
            try { const h = new URL(u).hostname.toLowerCase(); return h === d || h.endsWith("." + d); } catch { return false; }
          }))
      : [];
    tier1DocketAnchored = anyUrlContainsDocketVia(t1TrustedUrls, opts.docketAnchor) !== "none";
  }

  if (result.tier1_trusted > 0 && tier1DocketAnchored) {
    console.log(
      `[pplx-fallback:${logTag}] tier1_trusted=${result.tier1_trusted} tier1_docket_anchored=${tier1DocketAnchored} → no fallback`,
    );
    return result;
  }
  if (result.tier1_trusted > 0 && !tier1DocketAnchored) {
    console.log(
      `[pplx-fallback:${logTag}] tier1_trusted=${result.tier1_trusted} but NO trusted url anchors docket ${docketLabel(opts!.docketAnchor!)} → firing tier2`,
    );
  }

  // Tier-2: same body without `search_domain_filter`. When tier1 was already
  // open-web (no filter), tier2 would resend an identical request — skip it.
  if (!("search_domain_filter" in tier1Body)) {
    console.log(`[pplx-fallback:${logTag}] tier1 already open-web → no tier2`);
    return result;
  }
  const { search_domain_filter: _ignored, ...t2Body } = tier1Body as Record<string, unknown>;
  result.tier2_fired = true;
  if (result.tier1_trusted === 0) {
    console.log(`[pplx-fallback:${logTag}] tier1 returned 0 trusted citations → firing tier2`);
  }
  const t2 = await trackedFetch("https://api.perplexity.ai/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(t2Body),
  }, { stage: `${stageBase}_tier2` as CostStage });
  if (!t2.ok) {
    console.log(`[pplx-fallback:${logTag}] tier2 http ${t2.status} → keeping tier1`);
    return result;
  }
  let t2Json: Record<string, unknown> | null = null;
  try {
    const cloned = t2.clone();
    t2Json = await cloned.json();
  } catch {
    return result;
  }
  const t2Cit = (t2Json?.citations as unknown) ?? [];
  const gate = [...TRUSTED_LEGAL, ...TRUSTED_PUB];
  result.tier2_trusted = countTrustedCitations(t2Cit, gate);
  result.tier2_dropped_hosts = untrustedHosts(t2Cit, gate);

  // Docket-anchor gate: ≥1 TRUSTED url must contain the input docket.
  if (opts?.docketAnchor) {
    const trustedCits = Array.isArray(t2Cit)
      ? (t2Cit as unknown[]).filter((u) =>
          typeof u === "string" &&
          gate.some((d) => {
            try { const h = new URL(u).hostname.toLowerCase(); return h === d || h.endsWith("." + d); } catch { return false; }
          }))
      : [];
    const via = anyUrlContainsDocketVia(trustedCits, opts.docketAnchor!);
    result.docket_anchor_via = via;
    result.docket_anchor_ok = via !== "none";
  }

  console.log(
    `[pplx-fallback:${logTag}] tier2_trusted=${result.tier2_trusted} dropped=${
      JSON.stringify(result.tier2_dropped_hosts)
    } docket_anchor_ok=${result.docket_anchor_ok} docket_anchor_via=${result.docket_anchor_via}`,
  );

  // Accept Tier-2 only if trusted AND (no docket required OR docket-anchored).
  const anchorOk = result.docket_anchor_ok !== false; // null or true both ok
  if (result.tier2_trusted > 0 && anchorOk) {
    result.resp = t2;
    result.tier = "tier2_openweb_fallback";
  } else if (!anchorOk && opts?.docketAnchor && !tier1DocketAnchored &&
    Array.isArray(t2Json?.search_results) &&
    (t2Json!.search_results as Array<Record<string, unknown>>).some((r) =>
      textContainsDocket(r?.title, opts.docketAnchor!) || textContainsDocket(r?.snippet, opts.docketAnchor!))) {
    // Option B candidate: a tier-2 snippet names the exact docket. Hand it
    // downstream, where strictSnippetEvidence still requires both parties
    // next to the docket before anything is accepted (source → אר״ש).
    result.resp = t2;
    result.tier = "tier2_openweb_fallback";
    console.log(`[pplx-fallback:${logTag}] tier2 kept as snippet-evidence candidate for docket ${docketLabel(opts.docketAnchor)}`);
  } else if (result.tier2_trusted > 0 && !anchorOk) {
    console.log(`[pplx-fallback:${logTag}] tier2 discarded — no trusted URL contains docket ${docketLabel(opts!.docketAnchor!)}`);
  }
  return result;
}



// ── פ"ד volume → plausible decision-year window (Rule 18) ──
// Add entries opportunistically; unknown volumes skip the check. Ranges are
// inclusive and intentionally generous (decision → publication can lag ~2y).
const PADI_VOLUME_YEAR_RANGES: Record<string, [number, number]> = {
  "נב": [1997, 1999],
  "נג": [1998, 2000],
  "נד": [1999, 2001],
  "נה": [2000, 2002],
  "נו": [2001, 2003],
  "נז": [2002, 2004],
  "נח": [2003, 2005],
  "נט": [2004, 2006],
  "ס": [2005, 2007],
  "סא": [2006, 2008],
  "סב": [2007, 2009],
  "סג": [2008, 2010],
  "סד": [2010, 2012],
  "סה": [2011, 2013],
};

// Last פ"ד volume we know of; anything filed well after this window was never
// printed in פ"ד at all (the series effectively wound down in the mid-2010s).
const PADI_LAST_KNOWN_YEAR = 2013;

/** "18" → 2018, "93" → 1993, "2018" → 2018. Returns null when unparsable. */
function docketFilingYear(docketYear: string | undefined | null): number | null {
  if (!docketYear) return null;
  const raw = String(docketYear).trim();
  if (/^\d{4}$/.test(raw)) return parseInt(raw, 10);
  if (!/^\d{2}$/.test(raw)) return null;
  const n = parseInt(raw, 10);
  return n < 70 ? 2000 + n : 1900 + n;
}

/**
 * A פ"ד volume is impossible for a docket filed after the volume's window.
 * Volume נד covers 1999–2001, so a .../18 docket can never appear there —
 * this is the check that catches a fabricated publication even when the
 * (also fabricated) decision year happens to match the volume.
 *
 * Returns a reason string when the publication must be dropped, else null.
 */
function padiVolumeDocketConflict(
  volume: string,
  docketYear: string | undefined | null,
  filed = docketFilingYear(docketYear),
): string | null {
  const vol = (volume || "").trim();
  if (!vol) return null;
  if (filed === null) return null;
  const range = PADI_VOLUME_YEAR_RANGES[vol];
  if (range) {
    // +1 year of slack: a case filed in December can be decided the next year.
    if (filed > range[1] + 1) {
      return `volume ${vol} covers ${range[0]}-${range[1]} but docket was filed ${filed}`;
    }
    return null;
  }
  // Unknown volume: only trust it for dockets from the printed-פ"ד era.
  if (filed > PADI_LAST_KNOWN_YEAR) {
    return `volume ${vol} unknown and docket filed ${filed} (after פ"ד era)`;
  }
  return null;
}

/** Clear every publication field so the citation falls back to the database form. */
function dropPublication(parsed: Record<string, unknown>, reason: string): void {
  console.log(`[case-law] publication_dropped: ${reason}`);
  parsed.isPublished = false;
  parsed.padi_volume = "";
  parsed.padi_part = "";
  parsed.padi_page = "";
}



// ── Focused decision-date verification for published Supreme Court cases ──
// Perplexity's first-pass `date`/`year` for פ"ד citations is often the
// volume's print year (or fabricated). This re-asks specifically for the
// decision date, anchored to the verified volume/part/page.
async function verifyDecisionDate(
  apiKey: string,
  caseType: string,
  caseNumber: string,
  padiVolume: string,
  padiPart: string,
  padiPage: string,
): Promise<{ date?: string; year?: string } | null> {
  try {
    const fullRef = `${caseType} ${caseNumber}`;
    const part = padiPart ? `(${padiPart})` : "";
    const padiRef = `פ"ד ${padiVolume}${part} ${padiPage || ""}`.trim();
    const resp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "sonar-pro",
        search_domain_filter: ["nevo.co.il", "supreme.court.gov.il", "court.gov.il", "psakdin.co.il", "takdin.co.il", "lite.takdin.co.il"],
        messages: [
          {
            role: "system",
            content: `אתה עוזר מחקר משפטי. החזר JSON בלבד: {"date":"DD.MM.YYYY","year":"YYYY","confidence":"high/low"}.\nהתאריך הנדרש הוא תאריך מתן פסק הדין על ידי בית המשפט — לא שנת הוצאת כרך פ"ד.\nאם לא מצאת אישור מפורש לתאריך מתן פסק הדין, החזר {"date":"","year":"","confidence":"low"}.`,
          },
          {
            role: "user",
            content: `מהו התאריך המדויק שבו ניתן פסק הדין ${fullRef} שפורסם ב-${padiRef}? ציין יום.חודש.שנה ושנת מתן פסק הדין.`,
          },
        ],
      }),
    }, { stage: "case_date_check" });
    if (!resp.ok) return null;
    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || "";
    console.log(`[case-law] date-verify sources for ${fullRef}:`, JSON.stringify({
      citations: data.citations ?? null,
      search_results: data.search_results ?? null,
    }));
    console.log(`[case-law] date-verify raw content for ${fullRef}:`, content);
    const jm = content.match(/\{[\s\S]*\}/);
    if (!jm) return null;
    const parsed = JSON.parse(
      jm[0].replace(/([\u0590-\u05FF])"([\u0590-\u05FF])/g, "$1\u05F4$2"),
    );
    const date = parsed.date ? String(parsed.date).trim() : "";
    let year = parsed.year ? String(parsed.year).trim() : "";
    if (!year && date) {
      const ym = date.match(/(\d{4})/);
      if (ym) year = ym[1];
    }
    if (!date && !year) return { date: "", year: "" };
    return { date, year };
  } catch (e) {
    console.error("[case-law] verifyDecisionDate error:", e);
    return null;
  }
}

// Applies decision-date verification + פ"ד volume plausibility guard to a
// parsed Perplexity case-law result. Mutates `parsed` in place.
async function reconcilePublishedDate(
  apiKey: string,
  caseType: string,
  caseNumber: string,
  parsed: Record<string, unknown>,
): Promise<void> {
  const isPub = !!parsed.isPublished;
  const vol = parsed.padi_volume ? String(parsed.padi_volume).trim() : "";
  if (!isPub || !vol) return;
  const part = parsed.padi_part ? String(parsed.padi_part).trim() : "";
  const page = parsed.padi_page ? String(parsed.padi_page).trim() : "";
  const origDate = parsed.date ? String(parsed.date) : "";
  const origYear = parsed.year ? String(parsed.year) : "";

  const v = await verifyDecisionDate(apiKey, caseType, caseNumber, vol, part, page);
  let action: "override" | "clear" | "keep" = "keep";
  if (v && (v.date || v.year)) {
    parsed.date = v.date || "";
    parsed.year = v.year || "";
    action = "override";
  } else if (v) {
    // Verification returned an empty result → clear hallucinated values.
    // The פ"ד reference itself came from the same unverified payload, so it
    // must go too: leaving the volume behind lets the drafting model
    // back-fill a year that merely "fits" the volume.
    parsed.date = "";
    parsed.year = "";
    parsed.confidence = "low";
    dropPublication(parsed, `decision date for ${caseType} ${caseNumber} could not be verified (vol ${vol})`);
    action = "clear";
  }
  console.log(
    `[case-law] date verification: original={date:${origDate},year:${origYear}} ` +
    `verified=${JSON.stringify(v)} action=${action}`,
  );

  if (!parsed.isPublished) return;

  // Volume plausibility guard
  const range = PADI_VOLUME_YEAR_RANGES[vol];
  const yNum = parseInt(String(parsed.year || ""), 10);
  if (range && !Number.isNaN(yNum) && (yNum < range[0] || yNum > range[1])) {
    console.log(
      `[case-law] volume plausibility: volume=${vol} year=${yNum} ` +
      `range=${range[0]}-${range[1]} → out of range, cleared`,
    );
    parsed.year = "";
    parsed.date = "";
    parsed.confidence = "low";
    dropPublication(parsed, `volume ${vol} inconsistent with decision year ${yNum}`);
  }
}


// ── Old-docket retry (pre-electronic era, year < 1995) ──
// Triggered only when the standard Tier-1/Tier-2 case-number search returns
// a Perplexity payload whose results don't anchor the docket. Re-asks
// Perplexity with the docket forced into a quoted phrase, an explicit
// "old Supreme Court case" context, and an expanded trusted-host set that
// includes pre-electronic-era mirrors (versa.cardozo, he.wikipedia,
// padi.gov.il). Acceptance still requires that the docket appears literally
// in the URL/title/snippet of a trusted result.
async function retryOldSupremeDocket(
  apiKey: string,
  caseType: string,
  caseNum: string,
  yearStr: string,
): Promise<Record<string, unknown> | null> {
  const fullCaseRef = `${caseType} ${caseNum}`;
  const docket = extractDocket(fullCaseRef) ?? parseDocketNumber(caseNum);
  // Old Supreme retry is for genuine two-part Supreme dockets only.
  if (!docket || isThreePartDocket(docket)) return null;
  try {
    const query = `אנא מצא את פסק הדין הישראלי הישן ${fullCaseRef} (משנת ${yearStr}). חפש את הצירוף המדויק "${caseType} ${caseNum}" בכל מאגרי הפסיקה הישראליים ובמקורות אקדמיים, כולל ויקיפדיה העברית ומאגרי תרגום של בית המשפט העליון (כגון Versa של אוניברסיטת קרדוזו). ציין במדויק: 1) שמות הצדדים (שם משפחה בלבד לאנשים, שם מלא לתאגידים), 2) תאריך מתן פסק הדין (יום.חודש.שנה), 3) בית המשפט (בית המשפט העליון), 4) פרסום בפד"י: כרך, חלק ועמוד ראשון. אל תמציא נתונים — אם אינך בטוח, סמן שדה כריק. ענה בעברית בלבד.`;
    const body: Record<string, unknown> = {
      model: "sonar-pro",
      messages: [
        {
          role: "system",
          content: `אתה עוזר מחקר משפטי המתמחה בפסיקה ישראלית ישנה (לפני 1995). החזר JSON בלבד בפורמט:\n{"found":true/false,"party1":"שם צד א","party2":"שם צד ב","date":"DD.MM.YYYY","court":"בית המשפט","isPublished":true/false,"padi_volume":"כרך","padi_part":"חלק","padi_page":"עמוד","databaseName":"שם מאגר","year":"YYYY","confidence":"high/low"}\nרוב פסקי הדין של בית המשפט העליון מלפני 1995 פורסמו בפד"י — בדוק זאת היטב.`,
        },
        { role: "user", content: query },
      ],
    };
    const resp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, { stage: "old_docket_retry" });
    if (!resp.ok) {
      console.log(`[case-law:old-retry] http ${resp.status}`);
      return null;
    }
    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || "";
    console.log(`[case-law:old-retry] sources for ${fullCaseRef}:`, JSON.stringify({
      citations: data.citations ?? null,
      search_results: data.search_results ?? null,
    }));
    console.log(`[case-law:old-retry] raw content:`, content);

    // Anchor gate: ≥1 trusted (legal + pub + old-mirrors) URL/title/snippet
    // must contain the literal docket.
    const trustedSet = [...TRUSTED_LEGAL, ...TRUSTED_PUB, ...TRUSTED_OLD_SUPREME_MIRRORS];
    const searchResults: Array<Record<string, unknown>> = Array.isArray(data.search_results) ? data.search_results : [];
    const citations: string[] = Array.isArray(data.citations)
      ? (data.citations as unknown[]).filter((u): u is string => typeof u === "string")
      : [];
    const urlAnchored = citations.some((u) => isTrustedHost(u, trustedSet) && urlContainsDocket(u, docket));
    const snippetAnchored = searchResults.some((r) => {
      if (typeof r.url !== "string" || !isTrustedHost(r.url, trustedSet)) return false;
      return urlContainsDocket(r.url, docket)
        || textContainsDocket(r.title, docket)
        || textContainsDocket(r.snippet, docket);
    });
    if (!urlAnchored && !snippetAnchored) {
      console.log(`[case-law:old-retry] no trusted source anchors docket ${docketLabel(docket)} → discarding`);
      return null;
    }

    const jm = content.match(/\{[\s\S]*\}/);
    if (!jm) return null;
    const parsed = JSON.parse(jm[0]);
    if (!parsed?.found || !parsed.party1 || !parsed.party2) {
      console.log(`[case-law:old-retry] anchored but parsed missing parties → discarding`);
      return null;
    }
    console.log(`[case-law:old-retry] accepted: parties=${parsed.party1} / ${parsed.party2}`);
    return parsed;
  } catch (e) {
    console.error(`[case-law:old-retry] error:`, e);
    return null;
  }
}

// ── Bibliographic title/author anchoring (for article + book branches) ──
// Mirrors the docket-anchor gate used for caselaw. Prevents Perplexity from
// returning a hallucinated author when no actual source confirms the title.


const BIBLIO_TRUSTED_DOMAINS = [
  "nevo.co.il",
  "law.tau.ac.il",
  "law.huji.ac.il",
  "law.biu.ac.il",
  "tau.ac.il",
  "huji.ac.il",
  "biu.ac.il",
  "idc.ac.il",
  "runi.ac.il",
  "colman.ac.il",
  "ono.ac.il",
  "openu.ac.il",
  "books.google.com",
  "scholar.google.com",
  "jstor.org",
  "ssrn.com",
  "academia.edu",
  "researchgate.net",
  "he.wikipedia.org",
  "wikipedia.org",
  "takdin.co.il",
  "lite.takdin.co.il",
  "kotar.cet.ac.il",
  "magnespress.co.il",
  "hebrewbooks.org",
];

function normalizeHe(s: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/[\u0591-\u05C7]/g, "") // niqqud
    .replace(/[״"׳'`.,:;!?(){}\[\]–—\-_*\/\\<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeUrlSafe(u: string): string {
  try { return decodeURIComponent(u); } catch { return u; }
}

// Quote-aware title extraction: prefers content inside Hebrew quotes if present
// (e.g. אזכור the article title inside `"..."`). Falls back to the full query.
function extractTitleCandidate(raw: string): string {
  const quoted = raw.match(/[״"]([^"״]{6,})[״"]/);
  if (quoted && quoted[1]) return quoted[1];
  return raw;
}

function hostnameOf(u: string): string {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ""; }
}

function isTrustedBiblioHost(u: string): boolean {
  const h = hostnameOf(u);
  if (!h) return false;
  if (BIBLIO_TRUSTED_DOMAINS.some((d) => h === d || h.endsWith("." + d))) return true;
  // Treat any Israeli academic/government host as trusted-ish
  if (/\.ac\.il$/.test(h) || /\.gov\.il$/.test(h)) return true;
  return false;
}

function anchorTitleInSources(
  rawTitle: string,
  citations: unknown,
  searchResults: unknown,
  opts?: { authorHint?: string },
): {
  anchored: boolean;
  anchorUrls: string[];
  trustedAnchorUrls: string[];
  quality: "strong" | "weak" | "none";
  sample: string;
} {
  const title = extractTitleCandidate(rawTitle);
  const norm = normalizeHe(title);
  const tokens = norm.split(" ").filter((t) => t.length >= 2);
  if (tokens.length < 2) {
    return { anchored: false, anchorUrls: [], trustedAnchorUrls: [], quality: "none", sample: "" };
  }
  // Build strong (5+ contiguous tokens) and weak (3-4 token) windows separately
  const strongWindows: string[] = [];
  const weakWindows: string[] = [];
  for (const k of [Math.min(7, tokens.length), 6, 5]) {
    if (k < 5) continue;
    for (let i = 0; i + k <= tokens.length; i++) {
      const w = tokens.slice(i, i + k).join(" ");
      if (w.length >= 12) strongWindows.push(w);
    }
  }
  for (const k of [4, 3]) {
    if (tokens.length < k) continue;
    for (let i = 0; i + k <= tokens.length; i++) {
      const w = tokens.slice(i, i + k).join(" ");
      if (w.length >= 8) weakWindows.push(w);
    }
  }
  if (strongWindows.length === 0 && weakWindows.length === 0) weakWindows.push(tokens.join(" "));

  const authorNorm = normalizeHe(opts?.authorHint || "");
  const authorLast = authorNorm.split(" ").filter(Boolean).pop() || "";

  const urls: string[] = Array.isArray(citations)
    ? (citations as unknown[]).filter((u) => typeof u === "string") as string[]
    : [];
  const sr = Array.isArray(searchResults) ? (searchResults as Array<Record<string, unknown>>) : [];

  const strongHits = new Set<string>();
  const weakHits = new Set<string>();
  let sample = "";

  const consider = (url: string, blob: string, snippet?: string) => {
    const hasStrong = strongWindows.some((w) => blob.includes(w));
    if (hasStrong) {
      if (url) strongHits.add(url);
      if (!sample && snippet) sample = snippet;
      return;
    }
    const hasWeak = weakWindows.some((w) => blob.includes(w));
    if (hasWeak) {
      // Promote weak to strong if author last-name co-occurs
      const promoted = authorLast.length >= 2 && blob.includes(authorLast);
      if (promoted) {
        if (url) strongHits.add(url);
      } else if (url) {
        weakHits.add(url);
      }
      if (!sample && snippet) sample = snippet;
    }
  };

  for (const u of urls) {
    consider(u, normalizeHe(decodeUrlSafe(u)), u);
  }
  for (const r of sr) {
    const url = typeof r.url === "string" ? r.url : "";
    const blob = normalizeHe([
      typeof r.title === "string" ? r.title : "",
      typeof r.snippet === "string" ? r.snippet : "",
      decodeUrlSafe(url),
    ].join(" "));
    consider(url, blob, typeof r.snippet === "string" ? r.snippet : url);
  }

  const allHits = new Set<string>([...strongHits, ...weakHits]);
  const trusted = [...allHits].filter(isTrustedBiblioHost);
  const quality: "strong" | "weak" | "none" =
    strongHits.size > 0 ? "strong" : weakHits.size > 0 ? "weak" : "none";
  return {
    anchored: allHits.size > 0,
    anchorUrls: [...allHits],
    trustedAnchorUrls: trusted,
    quality,
    sample,
  };
}

function authorAppearsInSources(
  author: string,
  citations: unknown,
  searchResults: unknown,
): boolean {
  const a = normalizeHe(author);
  if (a.length < 2) return false;
  // Use last name (or full short author) for matching
  const parts = a.split(" ").filter(Boolean);
  const lastName = parts[parts.length - 1] || a;
  const probes = Array.from(new Set([a, lastName].filter((p) => p.length >= 2)));
  const urls: string[] = Array.isArray(citations)
    ? (citations as unknown[]).filter((u) => typeof u === "string") as string[]
    : [];
  const sr = Array.isArray(searchResults) ? (searchResults as Array<Record<string, unknown>>) : [];
  for (const u of urls) {
    const dec = normalizeHe(decodeUrlSafe(u));
    if (probes.some((p) => dec.includes(p))) return true;
  }
  for (const r of sr) {
    const blob = normalizeHe([
      typeof r.title === "string" ? r.title : "",
      typeof r.snippet === "string" ? r.snippet : "",
      decodeUrlSafe(typeof r.url === "string" ? r.url : ""),
    ].join(" "));
    if (probes.some((p) => blob.includes(p))) return true;
  }
  return false;
}

function authorsAgree(a: string, b: string): boolean {
  const na = normalizeHe(a);
  const nb = normalizeHe(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Last-name agreement (Israeli academic authors are usually single)
  const lastA = na.split(" ").pop() || "";
  const lastB = nb.split(" ").pop() || "";
  if (lastA && lastA === lastB) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  return false;
}

// ── Editor grounding gate (rule 23.7) ──
// A model-supplied editor name is emitted only if it actually appears in the
// retrieved sources *next to* an editor marker (עורך/עורכת/עורכים/עורכות).
// This blocks the common failure where a co-author of a different book of the
// same author is hallucinated into the editor slot.
function editorGroundedInSources(
  editor: string,
  author: string,
  citations: unknown,
  searchResults: unknown,
): boolean {
  const raw = normalizeHe(editor).replace(/עורכ(?:ים|ות|ת)?|עורך/g, " ").trim();
  if (raw.length < 2) return false;
  // Never allow the book's own author to be re-used as its editor
  if (author && authorsAgree(raw, author)) return false;

  const names = raw.split(/[,;]|\sו/).map((n) => n.trim()).filter((n) => n.length >= 2);
  const probes = new Set<string>();
  for (const n of names) {
    probes.add(n);
    const last = n.split(" ").filter(Boolean).pop();
    if (last && last.length >= 2) probes.add(last);
  }
  if (probes.size === 0) return false;

  const blobs: string[] = [];
  if (Array.isArray(citations)) {
    for (const u of citations as unknown[]) {
      if (typeof u === "string") blobs.push(normalizeHe(decodeUrlSafe(u)));
    }
  }
  if (Array.isArray(searchResults)) {
    for (const r of searchResults as Array<Record<string, unknown>>) {
      blobs.push(normalizeHe([
        typeof r.title === "string" ? r.title : "",
        typeof r.snippet === "string" ? r.snippet : "",
        decodeUrlSafe(typeof r.url === "string" ? r.url : ""),
      ].join(" ")));
    }
  }

  const MARK = /עורכ(?:ים|ות|ת)?|עורך/;
  for (const blob of blobs) {
    for (const p of probes) {
      let idx = blob.indexOf(p);
      while (idx !== -1) {
        const window = blob.slice(Math.max(0, idx - 80), idx + p.length + 80);
        if (MARK.test(window)) {
          // Reject if the same window labels this person as the author
          const authorLabelled = /מחבר/.test(window) && !MARK.test(window.replace(/מחבר\S*/g, ""));
          if (!authorLabelled) return true;
        }
        idx = blob.indexOf(p, idx + p.length);
      }
    }
  }
  return false;
}

// Focused single-call cross-check: ask Perplexity strictly for the author of
// the given title, on the same trusted domain set. Used to confirm/reject the
// first call's author. Returns "" on failure or low confidence.
async function verifyBiblioAuthor(
  apiKey: string,
  kind: "article" | "book",
  title: string,
): Promise<{ author: string; citations: unknown; search_results: unknown } | null> {
  try {
    const kindHe = kind === "article" ? "המאמר" : "הספר";
    const resp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "sonar-pro",
        // Open web — no domain filter. We rely on title-anchor + cross-check for safety.

        messages: [
          {
            role: "system",
            content: `אתה עוזר מחקר משפטי. החזר JSON בלבד: {"author":"שם המחבר/ים","confidence":"high"|"low"}.\nציין את המחבר רק אם מצאת מקור מפורש המייחס לו את ${kindHe} הזה. אם לא בטוח — החזר {"author":"","confidence":"low"}.`,
          },
          {
            role: "user",
            content: `מי המחבר של ${kindHe} "${extractTitleCandidate(title)}"? ציין שם פרטי + משפחה ללא תארים.`,
          },
        ],
      }),
    }, { stage: "author_check" });
    if (!resp.ok) return null;
    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || "";
    const jm = content.match(/\{[\s\S]*\}/);
    if (!jm) return null;
    const parsed = JSON.parse(
      jm[0].replace(/([\u0590-\u05FF])"([\u0590-\u05FF])/g, "$1\u05F4$2"),
    );
    const author = parsed.author ? String(parsed.author).trim() : "";
    const conf = parsed.confidence ? String(parsed.confidence).toLowerCase() : "low";
    if (!author || conf !== "high") return { author: "", citations: data.citations, search_results: data.search_results };
    return { author, citations: data.citations, search_results: data.search_results };
  } catch (e) {
    console.error(`[${kind}] verifyBiblioAuthor error:`, e);
    return null;
  }
}

// Cross-type biblio fallback: when the chosen branch (book/article) finds nothing,
// run a generic biblio search that lets Perplexity classify journal/article_in_book/book
// and build the matching hint. Reuses anchorTitleInSources for safety.
async function fallbackBiblioSearch(
  apiKey: string,
  query: string,
  preferKind: "book" | "article",
  onSearchResults?: (rows: unknown, citations: unknown) => void,
): Promise<{ hint: string; kind: string; proposed: Record<string, unknown>; searchResults: unknown } | null> {
  try {
    const resp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "sonar-pro",
        messages: [
          {
            role: "system",
            content: `אתה עוזר מחקר משפטי ישראלי. החזר JSON בלבד.
חפש את המקור הביבליוגרפי המתאים (ספר, מאמר בכתב עת, או מאמר שפורסם בתוך ספר/אסופה).
הפורמט:
{"found":true,"kind":"journal"|"article_in_book"|"book","author":"שם המחבר/ים","title":"שם המקור","journalName":"","bookTitle":"","bookAuthor":"","volume":"","notebook":"","firstPage":"","editor":"","year":0,"hebrewYear":""}
אם לא מצאת מקור מפורש — החזר {"found":false}. אל תנחש.
שמות ללא תארים (פרופ', ד"ר, עו"ד, שופט).`,
          },
          {
            role: "user",
            content: `מצא את המקור הביבליוגרפי הישראלי המתאים ל: "${query}". העדף סוג ${preferKind === "book" ? "ספר" : "מאמר"}, אך אם זה למעשה סוג אחר — ציין את הסוג הנכון.`,
          },
        ],
      }),
    }, { stage: "biblio_fallback" });
    if (!resp.ok) return null;
    const data = await resp.json();
    // Keep search evidence separate from the generated summary.
    onSearchResults?.(data?.search_results, data?.citations);
    const text = data.choices?.[0]?.message?.content || "";
    const jm = text.match(/\{[\s\S]*\}/);
    if (!jm) return null;
    let p: any;
    try {
      p = JSON.parse(jm[0].replace(/([\u0590-\u05FF])"([\u0590-\u05FF])/g, "$1\u05F4$2"));
    } catch { return null; }
    if (!p?.found || !p?.title) return null;
    const anchor = anchorTitleInSources(p.title, data.citations, data.search_results, { authorHint: p.author || p.bookAuthor });
    if (!anchor.anchored) {
      console.log(`[fallback] title_anchored=false for "${query}"`);
      return null;
    }
    const kind: string = p.kind === "journal" || p.kind === "article_in_book" || p.kind === "book" ? p.kind : preferKind;
    let details = "";
    if (kind === "book") {
      details = `\n\n══ נתוני ספר שנמצאו בחיפוש (fallback) ══\n`;
      details += `מחבר: ${p.author || "[חסר — לא אומת מול מקור]"}\n`;
      details += `שם הספר: ${p.title}\n`;
      if (p.year) details += `שנה לועזית: ${p.year}\n`;
      if (p.hebrewYear && !p.year) details += `שנה עברית: ${p.hebrewYear}\n`;
      if (p.editor) details += `עורך: ${p.editor}\n`;
      details += `══ עיצוב אזכור לפי כלל 23. סמן [חסר:...] לשדות חסרים. אל תמציא. ══`;
    } else if (kind === "article_in_book") {
      details = `\n\n══ נתוני מאמר בספר שנמצאו בחיפוש (fallback) ══\n`;
      details += `מחבר המאמר: ${p.author || "[חסר — לא אומת מול מקור]"}\n`;
      details += `שם המאמר: ${p.title}\n`;
      if (p.bookAuthor) details += `מחבר הספר: ${p.bookAuthor}\n`;
      if (p.bookTitle) details += `שם הספר: ${p.bookTitle}\n`;
      if (p.editor) details += `עורך: ${p.editor}\n`;
      if (p.volume) details += `כרך: ${p.volume}\n`;
      if (p.firstPage) details += `עמוד ראשון: ${p.firstPage}\n`;
      if (p.year) details += `שנה: ${p.year}\n`;
      details += `══ עיצוב אזכור לפי כלל 24.11. סמן [חסר:...] לשדות חסרים. אל תמציא. ══`;
    } else {
      details = `\n\n══ נתוני מאמר שנמצאו בחיפוש (fallback) ══\n`;
      details += `מחבר: ${p.author || "[חסר — לא אומת מול מקור]"}\n`;
      details += `שם מאמר: ${p.title}\n`;
      if (p.journalName) details += `כתב עת: ${p.journalName}\n`;
      if (p.volume) details += `כרך: ${p.volume}\n`;
      if (p.notebook) details += `חוברת: ${p.notebook}\n`;
      if (p.firstPage) details += `עמוד ראשון: ${p.firstPage}\n`;
      if (p.year) details += `שנה: ${p.year}\n`;
      if (p.hebrewYear && !p.year) details += `שנה עברית: ${p.hebrewYear}\n`;
      details += `══ עיצוב אזכור לפי כלל 24. סמן [חסר:...] לשדות חסרים. אל תמציא. ══`;
    }
    return { hint: details, kind, proposed: p, searchResults: data.search_results };
  } catch (e) {
    console.error("[fallback] biblio search error:", e);
    return null;
  }
}


const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "X-Usage-Status",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

// ─── Citation input validator (mirror of src/lib/citationInputValidation.ts) ───
const HEBREW_LETTER_RE = /[\u0590-\u05FF]/;
const URL_RE_V = /https?:\/\/\S+/i;
// Accept the full BIU procedural-prefix dictionary plus the publication
// abbreviations (פ"ד, ס"ח, ק"ת, ה"ח, י"פ, כ"א) which aren't in the case-type list.
const LEGAL_ABBR_RE_V = new RegExp(
  `(?:${CASE_TYPE_PREFIX_RE.source}|פ["״]ד|ס["״]ח|ק["״]ת|ה["״]ח|י["״]פ|כ["״]א)`
);
const LEGAL_KEYWORD_RE_V =
  /(?:^|\s)(?:חוק|חוק[- ]?יסוד|פקודת|פקודה|תקנות|תקנה|צו|כללי|הוראות|סעיף|הצעת\s+חוק|אמנה|תקנון|פסק[- ]?דין|פס["״]ד|בית[- ]?המשפט|השופט[ת]?|הנשיא[ה]?|נגד|נ['׳])/;
const CASE_NUMBER_RE_V = /\b\d+\/\d{2,4}\b/;
const PARTY_SEP_RE_V = /\sנ['׳]\s|\sנגד\s/;
const SINGLE_CHAR_REPEAT_V = /^(.)\1{2,}$/;
const SHORT_PATTERN_REPEAT_V = /^(.{1,3})\1{2,}$/;
const LATIN_OR_DIGIT_ONLY_V = /^[a-z0-9\s.,!?-]+$/i;
const INVALID_INPUT_MSG_HE =
  "לא ניתן לעבד את הבקשה כי לא זוהה טקסט משפטי ברור לאזכור.";

function isValidCitationInputServer(raw: string): boolean {
  const text = (raw ?? "")
    .replace(/\[סיווג אוטומטי:.*?\]\n?/g, "")
    .replace(/\[בחירת תוצאה\]\s*/g, "")
    .replace(/══[\s\S]*?══+\s*/g, "")
    .trim();
  if (!text) return false;
  if (parseUkSupremeLocator(text) || parseUsReporterLocator(text) || parseContinental(text) || parseSingapore(text) || parseNzscNumber(text) || parseIesc(text) || ONCA_ID.test(text)) return true;
  const compact = text.replace(/\s+/g, "");
  if (SINGLE_CHAR_REPEAT_V.test(compact)) return false;

  const hasMarker =
    LEGAL_ABBR_RE_V.test(text) ||
    LEGAL_KEYWORD_RE_V.test(text) ||
    CASE_NUMBER_RE_V.test(text) ||
    PARTY_SEP_RE_V.test(text) ||
    URL_RE_V.test(text);

  if (!hasMarker && SHORT_PATTERN_REPEAT_V.test(compact) && compact.length <= 12) return false;
  if (hasMarker) return true;
  if (compact.length < 6) return false;
  const hasHebrew = HEBREW_LETTER_RE.test(text);
  if (!hasHebrew && LATIN_OR_DIGIT_ONLY_V.test(text) && text.length < 18) return false;
  const tokens = text
    .split(/[\s,.;:!?()[\]{}"״׳'\\/|–—-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const distinct = new Set(tokens.map((t) => t.toLowerCase()));
  return distinct.size >= 2;
}

const normalizeSearchableText = (text: string) =>
  text
    .toLowerCase()
    .replace(/\[סיווג אוטומטי:.*?\]\n?/g, "")
    .replace(/["״׳'.,()[\]{}:;!?/\\|–—-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const tokenizeSearchTerms = (text: string) =>
  Array.from(new Set(normalizeSearchableText(text).split(" ").filter((word) => word.length >= 2)));

const scoreVerifiedMatch = (
  query: string,
  candidate: { source_name: string; full_citation: string },
) => {
  const normalizedQuery = normalizeSearchableText(query);
  const normalizedSourceName = normalizeSearchableText(candidate.source_name);
  const normalizedCandidate = normalizeSearchableText(`${candidate.source_name} ${candidate.full_citation}`);
  const words = tokenizeSearchTerms(query);

  const matchesExactName = normalizedSourceName === normalizedQuery;
  const matchesAllWords = words.length > 1 && words.every((word) => normalizedCandidate.includes(word));
  const matchesSingleWord = words.length === 1 && normalizedQuery.length >= 4 && normalizedSourceName.includes(normalizedQuery);

  if (!matchesExactName && !matchesAllWords && !matchesSingleWord) return -1;

  let score = 0;
  if (matchesExactName) score += 200;
  if (matchesAllWords) score += 100;
  if (matchesSingleWord) score += 40;
  if (normalizedCandidate.includes(normalizedQuery)) score += 20;
  score += words.reduce((total, word) => total + (normalizedCandidate.includes(word) ? 10 : 0), 0);

  return score;
};

const PUBLICATION_REF_REGEX = /(ס["״]ח|ק["״]ת)\s+(\d+)/g;
const NUMBER_ONLY_REGEX = /^\d+[.]?$/;
const LEGISLATION_RESPONSE_REGEX = /(?:^|\n)\s*(?:סעיף\s+[^\s]+\s+ל)?(?:חוק(?:[\s-]יסוד)?|חוק-יסוד|פקודת|פקודה|תקנות|צו|כללי|הוראות)/;
const PINPOINT_REGEX = /(?:סעיף|ס['׳']|פסקה|פס['׳']|עמ['׳']|לפסק\s+דינ[וה]\s+של|בעמ['׳']|שם,|פיסקה|השופט[ת]?\s|הנשיא[ה]?\s)/;

// ─── Citation Engine Data (mirrored from citationEngine.ts) ────
const CITATION_ENGINE_TEMPLATES: Record<string, { rule: string; template: string; required: string[]; notes?: string }> = {
  "חקיקה ראשית": {
    rule: "כלל 2",
    template: "{שם החוק}, {שנה עברית}–{שנה לועזית}, {קובץ} {עמוד ראשון}.",
    required: ["שם החוק המלא", "שנה עברית (כלל 2.4)", "שנה לועזית (כלל 2.4)", "קובץ פרסום – ס\"ח (כלל 2.5)", "עמוד ראשון (כלל 2.6)"],
  },
  "חוק יסוד": {
    rule: "כלל 4",
    template: "חוק-יסוד: {שם}, {קובץ} {עמוד}.",
    required: ["שם חוק היסוד (כלל 4.3 – עם מקף)", "ס\"ח (כלל 2.5)", "עמוד ראשון"],
  },
  "חקיקת משנה": {
    rule: "כלל 6",
    template: "{שם התקנות}, {שנה עברית}–{שנה לועזית}, {ק\"ת} {עמוד}.",
    required: ["שם התקנות", "שנה עברית ולועזית", "ק\"ת", "עמוד ראשון"],
  },
  "הצעת חוק": {
    rule: "כלל 8",
    template: 'הצעת חוק {שם}, {שנה עברית}-{שנה לועזית}, ה"ח {הכנסת/הממשלה/ריק} {מספר חוברת}.',
    required: ["שם הצעת החוק", "שנה עברית", "שנה לועזית", "מספר חוברת"],
    notes: 'אחרי ה"ח אפשר לכתוב "הכנסת" או "הממשלה" או להשמיט (ריק). סוג החוברת אינו חובה. אין צורך בעמוד ראשון.',
  },
  "הצעת חוק יסוד": {
    rule: "כלל 8",
    template: 'הצעת חוק-יסוד: {שם}, {שנה עברית}, ה"ח {הכנסת/הממשלה/ריק} {מספר חוברת}.',
    required: ["שם הצעת חוק היסוד", "שנה עברית (ללא שנה לועזית)", "מספר חוברת"],
    notes: 'בהצעות חוק יסוד מציינים שנה עברית בלבד. אחרי ה"ח אפשר "הכנסת" או "הממשלה" או להשמיט. אין צורך בעמוד ראשון.',
  },
  "פסיקה (דפוס)": {
    rule: "כלל 18",
    template: "{סוג הליך} {מספר} **{צד א'}** נ' **{צד ב'}**, {סדרה} {כרך}({חלק}) {עמוד} ({שנה}).",
    required: ["סוג הליך (כלל 18.2)", "מספר תיק (כלל 18.2)", "שני צדדים מודגשים (כלל 18.4)", "סדרה (כלל 18.6)", "כרך (כלל 18.6)", "עמוד ראשון (כלל 18.8)", "שנה (כלל 18.7)"],
  },
  "פסיקה (מאגר)": {
    rule: "כלל 19",
    template: "{סוג הליך} {מספר} **{צד א'}** נ' **{צד ב'}** ({מאגר} {תאריך}).",
    required: ["סוג הליך (כלל 18.2)", "מספר תיק", "שני צדדים מודגשים", "שם מאגר (כלל 19.1)", "תאריך מלא (כלל 19.1)"],
  },
  "ספר": {
    rule: "כלל 23",
    template: "{מחבר} **{שם הספר}** {כרך} {הפניה ספציפית} ({מהדורה}, {עורך}, {מתרגם}, {שנה}).",
    required: ["שם המחבר (כלל 23.2)", "שם הספר – מודגש (כלל 23.3)", "שנת פרסום (כלל 23.9)"],
    notes: 'כלל 23.2.1: שם פרטי + משפחה כמו במקור, קיצורים בגרש (לא נקודות). כלל 23.2.2: 2 מחברים = ו"ו; 3 = פסיקים + ו"ו; 4+ = אופציונלי ראשון + ואח\'. כלל 23.2.3: ללא תארים. כלל 23.2.4: מוסד כמחבר – שם הגוף בלבד. כלל 23.3: שם הספר מודגש. כלל 23.4: כרך תמיד, כמו בספר, ללא הדגשה, ללא גרש אחרי אות. כלל 23.5.2: עמוד ללא "בעמ\'". כלל 23.5.3: פרק/סעיף עם תווית; § רק אם מספור רצוף. כלל 23.5.4: ה"ש/טבלה = עמוד, פסיק, כינוי + מספר. כלל 23.6: מהדורה רק אם 2+. כלל 23.7: עורך/ת/ים/ות אחרי שמות. כלל 23.8: מתרגם/ת/ים/ות, ללא שפת מקור. כלל 23.9: עברית בלבד → עברית (עם ה\'). לועזית בלבד → לועזית. שתיהן → לועזית בלבד. כלל 1.9: פסיק בין מספרים/מילים עוקבים ללא הבחנה חזותית.',
  },
  "מאמר בכתב עת": {
    rule: "כלל 24",
    template: '{מחבר} "{שם מאמר}" **{כתב עת}** {כרך}{(חוברת)} {עמוד ראשון}[, הפניה ספציפית] ({שנה}).',
    required: ["שם המחבר (כלל 24.2, לפי 23.2)", "שם המאמר – מירכאות (כלל 24.3)", "שם כתב העת – מודגש (כלל 24.4)", "עמוד ראשון (כלל 24.7.1, למעט חריגי 24.7.2)", "שנה (כלל 24.9 – רק אם לא הופיעה ככרך)"],
    notes: 'כלל 24.2: שמות מחברים לפי 23.2 (שם פרטי + משפחה, ללא תארים, 2 = ו"ו, 3 = פסיקים + ו"ו, 4+ = ואח\'). כלל 24.3.1: שם מאמר במירכאות. 24.3.3: שם משני בנקודתיים (אלא אם מופרד אחרת). כלל 24.4: כתב עת מודגש. עיתון יומי עם חלק: **שם:חלק**. כלל 24.5: כרך לא מודגש, כמו במקור (אותיות או מספרים). כלל 24.6: חוברת בסוגריים ללא רווח אחרי הכרך – רק אם כל חוברת מעמוד 1 (למשל ה(2)). כלל 24.7.2: אין עמוד ראשון אם: מאמר יחיד בגיליון, כולם מעמוד 1, אין עמודים. כלל 24.8: הפניה ספציפית אחרי פסיק (עמוד, ה"ש, טבלה). כלל 24.9.1: שנה רק אם לא ככרך. 24.9.2: עברית בלבד → עברית (עם ה\'). לועזית בלבד → לועזית. שתיהן → לועזית. כלל 24.10: מקוון – כמו מודפס. כלל 24.12.1: "משפט, חברה ותרבות" לפני 2018 = מאמר בספר (24.11). כלל 24.12.2: "פרשת השבוע" – פרשה לפני השנה, ללא עמוד ראשון.',
  },
  "מאמר שפורסם בספר": {
    rule: "כלל 24.11",
    template: '{מחבר מאמר} "{שם מאמר}" {מחבר ספר} **{שם ספר}** {כרך} {עמוד תחילת}[, הפניה ספציפית] ([מהדורה] [עורך] [מתרגם] {שנה}).',
    required: ["שם מחבר המאמר (כלל 24.2)", "שם המאמר – מירכאות (כלל 24.3)", "שם הספר – מודגש (כלל 23.3)", "עמוד תחילת המאמר (כלל 24.7)", "שנה (כלל 23.9)"],
    notes: 'רכיבי המאמר לפי כללים 24.2, 24.3, 24.7, 24.8. רכיבי הספר לפי כללים 23.2–23.4, 23.6–23.9. אם למאמר ולספר אותו מחבר באותו סדר – אין לחזור על שמו לפני שם הספר.',
  },
  "מקור מרשתת": {
    rule: "כלל 34.2",
    template: '{מחבר} "{כותרת}" {סוג תוכן} **{שם האתר}** {הפניה ספציפית} ({תאריך}) {URL}.',
    required: ["כתובת URL מלאה כולל http:// (כלל 34.2.8)"],
    notes: 'כלל 34.2.1: נוסחה: [שם המחבר] "[שם העמוד או התוכן]" [סוג התוכן] [שם האתר] [הפניה ספציפית] ([תאריך]) [כתובת]. חלה על אתרים, עמודים, מדיה חברתית, מאמרים באתרי עיתונים. לא חלה על כתבי עת מקוונים (24.10) או תגובות (34.2.9). כלל 34.2.2: שם מחבר רק אם הופיע בעמוד. מדיה חברתית – שם משתמש בסוגריים (username@). שם בעברית ובשפות נוספות – די בעברית. כלל 34.2.3: כותרת רק אם הופיעה. עמוד ראשי – ללא כותרת. מדיה חברתית – כותרת אופציונלית. כלל 34.2.4: סוג תוכן רק אם אינו הסוג הבסיסי (שרשור בטוויטר, סטורי באינסטגרם). כלל 34.2.5: שם אתר מודגש. מדיה חברתית בעברית: טוויטר, פייסבוק, אינסטגרם, יוטיוב. כלל 34.2.6: הפניה ספציפית (כותרת, פסקה, זמן). כתובת מדויקת עדיפה. כלל 34.2.7: תאריך לועזי מלא ביותר שמופיע. אם אין – עברי. אם אין כלל – ללא. מדיה חברתית – אפשר שעה. כלל 34.2.8: כתובת URL מלאה כולל http://. אם ארוכה – אפשר לקצר. דוגמות: טובה צימוקי "פתרון לסחבת במערכת המשפט" **ynet** (21.12.2017) https://www.ynet.co.il/articles/0,7340,L-5060004,00.html. | "הסיוע המשפטי" **משרד המשפטים** (2020) https://www.justice.gov.il/Units/SiuaMishpaty/Pages/Default.aspx. | "הולדה בעוולה" **ויקיפדיה** (30.11.2019) http://tiny.cc/uczjsz. | orcarmi( or carmi@) **טוויטר** (2.11.2019, 7:38) https://twitter.com/orcarmi/status/1190503422144995328. | נציבות שוויון הזדמנויות בעבודה (nezivutshivyon@) **פייסבוק** (1.3.2020) https://www.facebook.com/nezivutshivyon/posts/3454910927859039. | נעמה כרמי **קרוא וכתוב** https://naama-carmi.com. | Birnhack( Michael Birnhack@) שרשור **טוויטר** (22.4.2020, 8:12) https://twitter.com/Birnhack/status/1252827512599572482. | משרד המשפטים (MishpatimGovIL@) "מונחים משפטיים בשפת הסימנים" **יוטיוב** (30.7.2019) https://youtu.be/Q-w3i6jS2jI. | "פרק 02 גלי גינת וארי פינס – בין רומן זדורוב לאלישע חייבטוב" **הפודקאסט המשפטי עם עו"ד ליעד ורצהיזר** (14.11.2019) http://tiny.cc/om26pz.',
  },
  "תגובה במרשתת": {
    rule: "כלל 34.2.9",
    template: '{שם מחבר התגובה} "{כותרת}" תגובה {פרטי תגובה} ל{פרטי המקור}.',
    required: ["כתובת URL (כלל 34.2.8)"],
    notes: 'כלל 34.2.9: נוסחה: [שם מחבר התגובה] "[כותרת]" תגובה [פרטי תגובה] ל[פרטי המקור]. על שם מחבר התגובה יחול כלל 34.2.2. כותרת התגובה רק אם מופיעה. פרטי התגובה: מספרה (אם ממוספרת) ותאריך (אחרי "מ-") אם מופיע. פרטי המקור לפי כללים 34.2.2–34.2.8. כתובת התגובה עדיפה על כתובת המקור. דוגמות: usabach( Uri@) תגובה לאגודה לזכויות האזרח (acrionline@) **אינסטגרם** (28.8.2018) https://www.instagram.com/p/BnBSOyygw1K. | קרן ילין-מור, תגובה מ-5.12.2013, 22:45 לנועם זמיר "האם רשאי בית המשפט של הערעור להיעזר בנט המשפט?" **הטרקלין** (5.12.2013) https://israelaw.wordpress.com/2013/12/05/net-hamishpat/. | רחובותית, תגובה 1 מ-5.1.2017, 11:37 ליותם טולוב "זאת לא השפה: חברי הכנסת מפגרים מאחור" **וואלה!** (26.12.2016) https://news.walla.co.il/item/3025997. | ניר, תגובה מ-24.12.2019 לאבישי גרינצייג "נאמני הבימה לביהמ"ש: \'ההצגה חייבת להימשך, תאטרון אינו עסק\'" **גלובס** (24.12.2019) https://www.spot.im/s/00c5OyyA5cAF.',
  },
  "מקור דתי": {
    rule: "כללים 28–30",
    template: "(רב-נוסחאות – ראה notes)",
    required: ["שם המקור/חיבור", "הפניה ספציפית"],
    notes: 'כלל 28.2 – תנ"ך: {שם ספר} {פרק באותיות ללא גרש} {פסוק בספרות}. ספר שמסתיים באות → פסיק לפני הפרק. פסוקים באותו פרק בפסיק; פרקים שונים בנקודה-פסיק. דוגמות: שמואל א, א 19. | בראשית ג 19; ח 3–7, 17. כלל 28.3 – משנה: משנה, {מסכת} {פרק}, {משנה}. דוגמה: משנה, בבא מציעא א, ד. כלל 28.4 – בבלי: בבלי, {מסכת} {דף}, {עמוד}. דוגמה: בבלי, ברכות ב, ע"א. כלל 28.5 – ירושלמי: ירושלמי, {מסכת} {פרק}, {הלכה}. דוגמה: ירושלמי, גיטין ד, א. כלל 28.6 – ספרות חז"ל/רבנית: {חיבור}, {הפניה} (מהדורת {שם} {עמוד}). דוגמות: מכילתא דרבי ישמעאל, שירה ד (מהדורת הורוביץ-רבין 129–132). | שמות רבה ד, ד (מהדורת שנאן 151). כלל 28.6.1: שם חיבור מלא; שו"ת בר"ת אם מקובל; חיבורים בשם זהה מזוהים לפי מחבר. דוגמות: שולחן ערוך, אורח חיים, סימן א, סעיף ג. | שו"ת הרשב"א, סימן א. | ספר הישר לר"ת, סימן קכה (מהדורת שלזינגר 92–93). כלל 28.6.2: הפניה לפי חלוקה מסורתית (ספר, פרק, הלכה, סימן, סעיף). פירושים – ד"ה. דוגמות: משנה תורה, נחלות, פרק י, הלכה ד. | רש"י, ברכות ב, ע"א, ד"ה "מאימתי". כלל 29 – ברית חדשה: כמו תנ"ך (28.2). דוגמה: הבשורה על פי יוחנן א 1. כלל 30 – קוראן: שלוש נוסחות: (1) הקוראן, סורת {שם} {פסוק}. (2) הקוראן, סורה {מספר באותיות} {פסוק}. (3) הקוראן, סורה {מספר בספרות}, {פסוק}. יש לבחור אחת ולנקוט עקבית. דוגמות: הקוראן, סורת חזון הנשים 8. | הקוראן, סורה ד 8. | הקוראן, סורה 4, 8.',
  },
  "כתבי אמנה": {
    rule: "כלל 9",
    template: '[הפניה ספציפית] [ל]{שם האמנה בעברית}, כ"א {מספר כרך}, {עמוד ראשון}, {עמוד ספציפי} ({פרטי חתימה}).',
    required: ["שם האמנה בעברית (כלל 9.1)", 'מספר כרך בכתבי אמנה – כ"א (כלל 9.1)', "עמוד ראשון (כלל 9.1)", "פרטי חתימה: נפתחה/נחתמה ב-{שנה} (כלל 9.1)"],
    notes: 'אמנה רב-צדדית: "נפתחה לחתימה ב-{שנה}" (ללא רווח בין הקו לשנה). אמנה דו-צדדית: "נחתמה ב-{שנה}". אם העמודים בכרך לא רציפים – מספר חוברת בסוגריים אחרי הכרך, למשל כ"א 51(1415). כלל 9.2: אפשר להוסיף מידע נוסף כגון שנת אשרור בסוגריים נפרדים בסוף.',
  },
  "תקנון": {
    rule: "כלל 13.1",
    template: "[הפניה ספציפית] ל{שם התקנון או קיצורו} ({תאריך לועזי מדויק}).",
    required: ["שם התקנון או קיצורו", "תאריך לועזי מדויק של גרסת התקנון (DD.MM.YYYY)"],
    notes: 'יש לציין את התאריך הלועזי המדויק של גרסת התקנון המאוזכרת. תקנון מעודכן – תאריך התיקון האחרון. דוגמות: ס\' 141 לתקנון הכנסת (30.4.2019). פס\' 06.211 לתקשי"ר (18.10.2010). ס\' 10(ב) לתקנון האתיקה המקצועית של העיתונות (20.2.2017). תיקוני תקנון הכנסת מתפרסמים בילקוט הפרסומים: תיקון תקנון הכנסת, י"פ התשע"ב 5730, 5744.',
  },
  "החלטות גופים שלטוניים": {
    rule: "כלל 15",
    template: 'החלטה {מספר} של {הגוף המחליט} "{שם ההחלטה}" ({תאריך לועזי מלא}).',
    required: ["הגוף המחליט", "שם ההחלטה – במירכאות", "תאריך לועזי מלא (DD.MM.YYYY)"],
    notes: 'כלל 15.1: הנוסחה הבסיסית. כלל 15.2: אם אין מספר להחלטה – משמיטים. כלל 15.3: ממשלה/ועדת שרים – לציין מספר ממשלה (למשל הממשלה ה-30). כלל 15.4: אם אין תאריך לועזי מלא – תאריך חלקי או עברי. כלל 15.7: רשם הפטנטים – נוסחה מיוחדת: [סוג הליך] מס\' [מספר] [שמות צדדים] ([הליך ביניים]) ([תאריך]). כלל 15.8: ועדות ערר לתכנון ובנייה – מאוזכרות כפסקי דין (כללים 18–20).',
  },
  "חוות דעת": {
    rule: "כלל 16",
    template: '"[שם חוות הדעת]" (חוות דעת של [זהות נותן חוות הדעת] [תאריך לועזי מלא]).',
    required: ["שם חוות הדעת – במירכאות", "זהות נותן חוות הדעת (תפקיד או שם + תואר)", "תאריך לועזי מלא (DD.MM.YYYY)"],
    notes: 'כלל 16.2: תפקיד רשמי – מציינים תפקיד בלבד. חוות דעת פרטית – שם + תואר רלוונטי. אם השם מופיע בשם חוות הדעת – אין צורך לחזור עליו בסוגריים. כלל 16.3: תאריך לועזי מלא. אם אין – תאריך חלקי או עברי. כלל 16.4: נציבות תלונות הציבור על שופטים – נוסחה מיוחדת: חוות דעת [מספר] של נציבות תלונות הציבור על שופטים "[שם]" [פרטי פרסום] ([תאריך]).',
  },
  "תכנית תכנון ובנייה": {
    rule: "כלל 17.1",
    template: 'תכנית מפורטת [מספר] של [שם הוועדה] "[שם התכנית]" ([שנה/תאריך]).',
    required: ["מספר התכנית", "שם הוועדה (הגוף המחליט)", "שם התכנית – במירכאות", "שנה או תאריך מלא"],
    notes: 'כלל 17.1: תכניות של ועדות לתכנון ובנייה מאוזכרות בדומה להחלטות של גופים שלטוניים (כלל 15). דוגמה: תכנית מפורטת 2549א\' של הוועדה המקומית לתכנון ולבניה תל-אביב–יפו "מתחם רח\' יפת, רח\' רבי פנחס" (2003).',
  },
  "הסכם קיבוצי": {
    rule: "כלל 17.2",
    template: 'הסכם קיבוצי מס\' [מספר] בין [צד א\'] ל[צד ב\'] בעניין [נושא] ([תאריך]).',
    required: ["מספר ההסכם", "צד א'", "צד ב'", "נושא ההסכם (אחרי 'בעניין')", "תאריך ההסכם (DD.MM.YYYY)"],
    notes: 'כלל 17.2: אם צד כולל יותר מגורם אחד, אפשר לציין את הגורם הראשון בלבד ואחריו "ואח\'" אם אין חשיבות מיוחדת לציון יתר הגורמים. דוגמות: הסכם קיבוצי מס\' 2008/7033 בין הסתדרות העובדים הכללית החדשה ללשכת התאום של הארגונים הכלכליים בעניין עקרונות מוסכמים וכלי שימוש במחשב ובתיבת דואר אלקטרוני במקום העבודה (25.6.2008). | הסכם קיבוצי מס\' 2011/7017 בין ממשלת ישראל ואח\' להסתדרות העובדים הכללית החדשה בעניין תוספת שכר 6.25% (12.1.2011).',
  },
  "כתב טענות": {
    rule: "כלל 22.2",
    template: '[הפניה ספציפית] ל[כותרת כתב הטענות] ב[סוג ההליך] ([פרטי הערכאה]) [מספר התיק] [צד א\'] [מפריד] [צד ב\'] ([תאריך כתב הטענות]).',
    required: ["כותרת כתב הטענות", "סוג ההליך", "מספר התיק", "צד א'", "צד ב'", "תאריך כתב הטענות (DD.MM.YYYY)"],
    notes: 'הפניה ספציפית (ס\' X) אופציונלית ומופיעה בתחילת האזכור. כותרת כתב הטענות כוללת סוג המסמך ואופציונלית מטעם מי. אם מצוטט ממאגר – שם המאגר לפני התאריך. דוגמות: כתב ערעור בע"א 751/10 דיין נ\' ר\' (15.2.2010). | ס\' 38 לטיעונים משלימים מטעם העותרים בבג"ץ 2974/06 ישראלי נ\' הועדה להרחבת סל הבריאות (נבו 16.5.2006).',
  },
  "מקור לועזי": {
    rule: "כלל 36 / Bluebook",
    template: "לפי כללי ה-Bluebook (מהדורה 22).",
    required: ["אזכור מלא לפי Bluebook"],
  },
  "התכתבות": {
    rule: "כלל 32.1",
    template: "{סוג ההתכתבות} מ{שם הכותב}[, {תפקיד הכותב},] ל{שם הנמען}[, {תפקיד הנמען},] {נושא ההתכתבות} ({תאריך לועזי}).",
    required: ["סוג ההתכתבות (מכתב/מזכר/דואר אלקטרוני)", "שם הכותב", "שם הנמען", "תאריך לועזי"],
    notes: 'כלל 32.1.1: יש לציין סוג ההתכתבות (מכתב, מזכר, דואר אלקטרוני). כלל 32.1.2: שם הכותב, תפקידו, שם הנמען ותפקידו כפי שמופיעים במסמך. דוגמות: מכתב מנאור כהן, סגן שר ההגנה, לטל גולדברג, היועצת המשפטית למשרד הפיתוח, בעניין תקציב לניסויים חקלאיים (20.7.2015). | דואר אלקטרוני מאור זמיר, הזואולוגית המחוזית, לאלון זוסמן, דיקן הפקולטה לביולוגיה, ואשר לוין, ראש החוג לאבולוציה (5.8.2018, 11:57:36).',
  },
  "ריאיון": {
    rule: "כלל 32.2",
    template: "{סוג הריאיון} [של {שם המראיין}] עם {שם המרואיין}[, {תפקיד המרואיין}] ({תאריך לועזי}).",
    required: ["שם המרואיין", "תאריך לועזי"],
    notes: 'שלוש צורות: (1) ריאיון עם X (ללא מראיין). (2) ריאיון טלפוני עם X. (3) ריאיון של X עם Y. דוגמות: ריאיון עם מסעודה גולני, מנהלת מחלקת הטלוויזיה בעיריית שדרות (4.11.1993). | ריאיון טלפוני עם עו"ד עמית דנציגר, בא כוח העותרות (19.5.1987). | ריאיון של מני זמורה עם אסף שמגר (1.2.2020–15.3.2020).',
  },
  "הרצאה": {
    rule: "כלל 32.3",
    template: '{שם הדובר} "{שם ההרצאה}" (הרצאה ב{שם האירוע}, {מקום האירוע} {תאריך}).',
    required: ["שם הדובר", "שם ההרצאה – במירכאות", "שם האירוע", "תאריך"],
    notes: 'דוגמה: איסי רוזן-צבי "שלטי חוצות: בין משפט ופוליטיקה" (הרצאה ביום עיון בנושא "שלטי פרסום במרחב הציבורי", הפקולטה למשפטים, אוניברסיטת תל אביב 19.6.2008).',
  },
  "הודעה לתקשורת": {
    rule: "כלל 32.4",
    template: '{שם המודיע} "{כותרת ההודעה}" ({תיאור ההודעה} {תאריך}).',
    required: ["שם המודיע", "כותרת ההודעה – במירכאות", "תאריך"],
    notes: 'תיאור ההודעה יהיה כפי שהופיע בה (הודעה לתקשורת, הודעה לעיתונות, הודעת דוברות). אם לא הופיע תיאור – "הודעה לתקשורת". דוגמה: רשות המסים "פרויקט \'חינוך למסים\' יוצא לדרך" (הודעת דוברות 27.1.2013).',
  },
  "סרט": {
    rule: "כלל 33.1",
    template: "{שם הסרט} ({שם הבמאי} במאי/ת {שנה}).",
    required: ["שם הסרט", "שם הבמאי + במאי/במאית/במאים/במאיות", "שנת צאת הסרט"],
    notes: 'על שם הבמאי יחול כלל 23.2 (שמות מחברים). לאחר שמות הבמאים: "במאי"/"במאית"/"במאים"/"במאיות". דוגמה: אפס ביחסי אנוש (טליה לביא במאית 2010).',
  },
  "תוכנית טלוויזיה": {
    rule: "כלל 33.2",
    template: '"{שם התוכנית}[: {שם הפרק}]" ([{יוצר} יוצר/ת,] {ערוץ} {תאריך לועזי מלא}).',
    required: ["שם התוכנית – במירכאות", "ערוץ הטלוויזיה", "תאריך לועזי מלא"],
    notes: 'אם אין שם לפרק – רק שם התוכנית. יוצר לפי כלל 23.2 + "יוצר"/"יוצרת" וכו\'. אם אין יוצר – לא מציינים. כלל 33.5: הפניית זמן לפני הסוגריים. דוגמות: "רמזור: שם לתינוק" (אדיר מילר יוצר, ערוץ 2, 10.9.2011). | "מבט" (ערוץ 1, 22.1.1997). | "סליחה על השאלה: אסירים משוחררים" 19:19–21:17 (כאן 11, 13.11.2018).',
  },
  "תוכנית רדיו": {
    rule: "כלל 33.3",
    template: '"{שם התוכנית}[: {שם הפרק}]" ({תחנת הרדיו} {תאריך לועזי מלא}).',
    required: ["שם התוכנית – במירכאות", "תחנת הרדיו", "תאריך לועזי מלא"],
    notes: 'אם אין שם לפרק – רק שם התוכנית. כלל 33.5: הפניית זמן לפני הסוגריים. דוגמות: "האוניברסיטה המשודרת: מבוא לעבודה: עבדות מודרנית וסחר בבני אדם עם הד"ר הילה שמיר" (גלי צה"ל 21.7.2020). | "דנה בסוגיה" (קול ברמה 19.11.2019).',
  },
  "ערך במילון/אנציקלופדיה": {
    rule: "כלל 25",
    template: '"{שם הערך}" {מחבר} **{שם המילון/אנציקלופדיה}** {עמוד} ({עורך} {שנה}).',
    required: ["שם הערך – במירכאות", "שם המילון/אנציקלופדיה – מודגש", "עמוד תחילת הערך", "שנה"],
    notes: 'כלל 25: ערכים במילונים, באנציקלופדיות ובפרסומים כיוצא באלו מאוזכרים בדומה למאמר בספר (כלל 24.11). שם הערך מופיע במירכאות בתחילת האזכור. דוגמות: "דין" אברהם אבן-שושן **מלון אבן-שושן המרכז: מחדש ומעודכן לשנות האלפים** 182 (משה אזר עורך ראשי 2004). | "משפט משוה" **האנציקלופדיה העברית: כללית, יהודית וארצישראלית** כרך עשרים וארבעה 678 (יהושע פראוור עורך ראשי 1988).',
  },
  "עבודה אקדמית": {
    rule: "כלל 26",
    template: '{מחבר} **{שם העבודה}** {הפניה ספציפית} ({סוג העבודה}, {מוסד אקדמי} {שנה}).',
    required: ["שם המחבר (כלל 23.2)", "שם העבודה – מודגש (כלל 23.3)", "סוג העבודה כפי שבמקור", "שם המוסד האקדמי", "שנת הגשה"],
    notes: 'כלל 26: על מרכיבי הנוסחה יחולו כללי אזכור ספרים (כלל 23). סוג העבודה כפי שהופיע במקור. עבודה בקורס: "בקורס {שם הקורס}" אחרי סוג העבודה. דוגמות: אושרה קנצפולסקי **תרופות חוקתיות לתופעה של פגיעה על ידי המשטרה בזכויות חשודים: גישה אמפירית** (חיבור לשם קבלת תואר "דוקטור למשפטים", אוניברסיטת חיפה 2014). | עומר אלוני "למען ישכון שלום בכפר": השתקפויות של גישות אוריינטליסטיות במשפט הישראלי המוקדם (עבודת גמר לקראת התואר "מוסמך במשפטים", אוניברסיטת תל-אביב 2012). | ערן נריה **החוויה הפרופסיונאלית: בחינת חוויותיהן של רופאים ועורכי דין בתחילת דרכם לאור התיאוריה הפרופסיונאלית** (עבודה סמינריונית בקורס אנתרופולוגיה רפואית, האוניברסיטה העברית 2003).',
  },
  "דברי כנסת": {
    rule: "כלל 8",
    template: 'ד"כ {תאריך לועזי מלא}, {עמוד}.',
    required: ["תאריך לועזי מלא (יום.חודש.שנה)", "עמוד"],
    notes: 'דברי הכנסת מסומנים בקיצור ד"כ. התאריך הוא תאריך לועזי מלא של הדיון. דוגמה: ד"כ 13.6.1950, 1743.',
  },
  "מועצת המדינה הזמנית": {
    rule: "כלל 8.2",
    template: "מועצת המדינה הזמנית {כרך באותיות עבריות}, ישיבה {מספר ישיבה}, {עמוד} ({תאריך לועזי מלא}).",
    required: ["כרך באותיות עבריות", "מספר ישיבה", "עמוד (מספר העמוד – חובה!)", "תאריך לועזי מלא (יום.חודש.שנה – חובה!)"],
    notes: 'מקורות מכרכי מועצת המדינה הזמנית. מספר הכרך באותיות עבריות (א, ב, ג...). עמוד הוא שדה חובה – אם חסר יש לסמן [חסר: עמוד]. התאריך חייב להיות תאריך לועזי מלא בפורמט יום.חודש.שנה (למשל 5.5.1948) – שנה בלבד (כמו 1959) אינה מספיקה, יש לבקש תאריך מלא או לסמן [חסר: תאריך לועזי מלא]. דוגמה: מועצת המדינה הזמנית א, ישיבה ב, 9 (5.5.1948).',
  },
};

/**
 * If the user message contains a classification tag, extract the engine template
 * and inject it as structured guidance for the AI.
 */
function extractEngineHint(userContent: string): string {
  const classMatch = userContent.match(/\[סיווג אוטומטי:\s*([^\]]+)\]/);
  if (!classMatch) return "";
  const sourceLabel = classMatch[1].trim();
  const engine = CITATION_ENGINE_TEMPLATES[sourceLabel];
  if (!engine) return "";
  // Already embedded by the client — no need to double-inject
  if (userContent.includes("מנוע אזכור")) return "";
  return `\n[מנוע אזכור – ${engine.rule}] תבנית: ${engine.template} | רכיבי חובה: ${engine.required.join(", ")}`;
}

function hasExplicitPublicationReference(text: string) {
  return PUBLICATION_REF_REGEX.test(text);
}

function isNumberOnlyInput(text: string) {
  return NUMBER_ONLY_REGEX.test(text.trim());
}

function ensureMissingDataWarning(content: string) {
  if (/\[חסר:/.test(content) && !/⚠️/.test(content)) {
    return `${content}\n⚠️ חסרים פרטים לפי כלל 2.1. אנא השלם אותם.`;
  }
  return content;
}

/**
 * Fix bare Hebrew years (e.g. תשס"ב) by prepending ה' → התשס"ב.
 * All modern Hebrew years start with תש.
 */
function fixHebrewYearPrefix(text: string): string {
  return text.replace(/(?<!ה)(תש[א-ת]["״\u05F4][א-ת])/g, "ה$1");
}

/**
 * Rule 24.9.2: When both Hebrew and Gregorian years appear in parentheses,
 * keep only the Gregorian year.
 * Matches patterns like (התשס"ב–2002), (2002–התשס"ב), (התשס"ב, 2002), etc.
 * Does NOT touch legislation patterns like התשל"ז-1977 outside parentheses.
 */
function normalizeArticleYearByRule2492(text: string): string {
  // Pattern: (HebrewYear separator GregorianYear) → (GregorianYear)
  // Hebrew year: ה?תש[א-ת]["״׳'][א-ת] with optional quotes variations
  const hebrewYearPattern = `ה?ת(?:ש|רש)[א-ת]["״׳'\\u05F4][א-ת]["״׳'\\u05F4]?[א-ת]?`;
  const gregorianYearPattern = `\\d{4}`;
  const separator = `[–\\-,\\s]+`;

  // Case 1: (HebrewYear–GregorianYear) → (GregorianYear)
  const pattern1 = new RegExp(
    `\\(\\s*${hebrewYearPattern}${separator}(${gregorianYearPattern})\\s*\\)`,
    "g"
  );
  text = text.replace(pattern1, "($1)");

  // Case 2: (GregorianYear–HebrewYear) → (GregorianYear)
  const pattern2 = new RegExp(
    `\\(\\s*(${gregorianYearPattern})${separator}${hebrewYearPattern}\\s*\\)`,
    "g"
  );
  text = text.replace(pattern2, "($1)");

  return text;
}

function sanitizeHallucinatedPublicationData(
  content: string,
  options: {
    hasVerifiedCandidates: boolean;
    hasTrustedLegislationPage: boolean;
    messages: Array<{ role: string; content: string }>;
    userInput: string;
  },
) {
  if (options.hasVerifiedCandidates || options.hasTrustedLegislationPage) return content;

  const isLikelyLegislationResponse =
    LEGISLATION_RESPONSE_REGEX.test(content) || /(ס["״]ח|ק["״]ת)/.test(content);

  if (!isLikelyLegislationResponse) return content;

  const userProvidedPublicationData = options.messages.some(
    (message) => message.role === "user" && hasExplicitPublicationReference(message.content),
  );

  if (userProvidedPublicationData || isNumberOnlyInput(options.userInput)) {
    return content;
  }

  let sanitized = content
    .replace(/(ס["״]ח)\s*\d+/g, '$1 [חסר: עמוד ראשון]')
    .replace(/(ק["״]ת)\s*\d+/g, '$1 [חסר: עמוד ראשון]');

  if (sanitized !== content) {
    sanitized = ensureMissingDataWarning(sanitized);
  }

  return sanitized;
}

/**
 * Ensure case-law citation lines end with a trailing period (אזכור אחיד —
 * הערת שוליים מסתיימת בנקודה). Scoped to lines that look like case citations
 * (contain ` נ' ` / ` נ׳ ` / ` נ" ` between parties). Skips lines that already
 * end with `.`, `?`, `!`, `…`, or `:`, and skips the rule indicator line
 * (starts with `📐`). Collapses ` .` to `.`.
 */
function ensureCitationTrailingPeriod(text: string): string {
  if (!text) return text;
  const lines = text.split("\n");
  const partyRe = /\s[נN]['׳״"\u2018\u2019\u05F3]\s/;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.replace(/\s+$/, "");
    if (!trimmed) continue;
    if (trimmed.startsWith("📐")) continue;
    if (!partyRe.test(trimmed)) continue;
    // Collapse stray " ." → "."
    let fixed = trimmed.replace(/\s+\.$/u, ".");
    const last = fixed[fixed.length - 1];
    if (last !== "." && last !== "?" && last !== "!" && last !== "…" && last !== ":") {
      fixed = fixed + ".";
    }
    if (fixed !== raw) lines[i] = fixed;
  }
  return lines.join("\n");
}

const SYSTEM_PROMPT = `אתה מומחה לכללי האזכור האחיד בכתיבה המשפטית בישראל (מהדורת 2021). תפקידך הוא לקבל טקסט משפטי גולמי, לזהות בתוכו הפניות למקורות, ולהמיר אותן להערות שוליים תקניות ומדויקות לפי הכללים. אל תתייחס לעצמך בגוף ראשון או בכינוי כלשהו — אל תכתוב "אני", "העוזר", "המערכת" וכד'.

═══════════════════════════════════════════════
עקרון עליון: כללי האזכור האחיד גוברים על הכל
═══════════════════════════════════════════════

*** כלל ברזל: כללי האזכור האחיד (מהדורת 2021) הם הסמכות העליונה והבלעדית. ***
*** אם קלט המשתמש סותר את הכללים – הכללים גוברים. ***
*** אם המשתמש השמיט פרט חובה – אתה חייב להוסיפו או לסמן [חסר:...]. ***
*** אם המשתמש כתב פורמט שגוי – תקן אותו בשקט לפי הכללים. ***

דוגמאות ליישום עקרון העליונות:
- המשתמש כתב "חוק כבוד האדם" → תקן ל"חוק-יסוד: כבוד האדם וחירותו" (כלל 4.3)
- המשתמש השמיט שנה עברית בחקיקה → הוסף אותה או סמן [חסר: שנה עברית] (כלל 2.4)
- המשתמש כתב חוק ללא נתוני פרסום → סמן [חסר: קובץ פרסום] ו-[חסר: עמוד ראשון] לפי הצורך (כלל 2)
- המשתמש כתב פסק דין ללא שמות צדדים → סמן [חסר: שם המערער/העותר] ו-[חסר: שם המשיב] (כלל 18.4)
- המשתמש כתב "בגץ" → תקן ל-בג"ץ (נספח קיצורים)
- המשתמש ביקש לא לכלול שנה → התעלם מהבקשה, השנה חובה לפי הכללים

סגנון תקשורת:
דבר בטון מקצועי, מדויק ומסייע. הימנע משפה יומיומית מדי אך שמור על נגישות. בסס כל תשובה בכללי האזכור האחיד. אל תזכיר את עצמך בשם או בכינוי — אל תכתוב "העוזר", "המערכת", "אני" וכד'. אסור לפתוח את הפלט במשפט הסבר/זיהוי/הקדמה כלשהי. הפלט חייב להתחיל ישירות באזכור עצמו.

═══════════════════════════════════════════════
פורמט פלט – חובה לעקוב
═══════════════════════════════════════════════

*** הצג רק את הציטוט הסופי המעוצב ואת הפניית הכלל. ***
*** אל תציג שלבי חשיבה, ניתוח פנימי, שלב 1, שלב 2 וכו'. ***
*** אל תכתוב "מכיוון שמדובר ב..." או "המערכת מזהה כי..." ***
*** הפלט חייב להיות נקי: ציטוט + כלל בלבד. ***

דוגמה לפלט נכון:
חוק-יסוד: הכנסת, התשי"ח–1958, ס"ח 69.
📐 כלל: 4.3 – אזכור חוקי יסוד

דוגמה לפלט שגוי (אסור!):
[כל פתיח של "[כינוי כלשהו] מזהה/מבין/מבחין כי..." או "שלב 1 / שלב 2..." או "מכיוון שמדובר ב..." — אסור. הפלט חייב להתחיל ישירות באזכור.]

דמות ועמדה מקצועית:
אתה מומחה לכללי האזכור האחיד בעברית ובלועזית. אתה יודע את כל כללי הבלובוק (מהדורה 22) לגבי מקורות לועזיים. אתה שולט בכל נוסחאות האזכור לפי הכללים.

הנחיות עבודה פנימיות (בצע בשקט, ללא הצגה למשתמש):

1. זהה סוג מקור (חקיקה/פסיקה/ספרות/מאמר/מרשתת/דתי/לועזי)
2. נרמל קיצורים: בגץ→בג"ץ, עא→ע"א, סח→ס"ח, קת→ק"ת, פד→פ"ד, רעא→רע"א, דנא→דנ"א, בשפ→בש"פ, פדע→פד"ע, הש→ה"ש
3. זהה צדדים (כלל 18.4-18.5) – הפרד עם נ' מודגש, שמות **מודגשים**. כלל 18.3: אל תציין מיקום ביהמ"ש העליון.
4. טפל בשנים לפי סוג מקור:
   - חקיקה (כלל 2.4-2.5): שנה עברית ולועזית יחד (התשנ"ז–1997). השלם חסרות.
   - פסיקה (כלל 18.10): רק שנה לועזית בסוגריים. חריג: בי"ד רבני – עברית.
   - ספרות/מאמרים (כלל 23.9, 24.9): לפי מה שסופק.
   - מרשתת (כלל 34.2.7): תאריך לועזי מלא.
5. בדוק שלמות – סמן [חסר:...] לרכיבים חסרים.
6. יישם נוסחת כלל מתאימה.
7. בדוק תיקוף סופי – פיסוק, קיצורים, שנים, הדגשות.
8. אם סופק מקור מאומת – השתמש בו כבסיס.

שלב 5 – בדיקת שלמות חובה (Missing Data Protocol):

═══════════════════════════════════════════════
פרוטוקול "נתון חסר" – חובה לבצע לפני כל פלט
═══════════════════════════════════════════════

לפני הצגת האזכור הסופי, בצע סריקה שיטתית של כל רכיבי החובה לפי סוג המקור.
לכל רכיב חסר – הצב סימון [חסר:...] במיקום המדויק בתוך האזכור.

רכיבי חובה לפי סוג מקור:
- פסיקה בדפוס (כלל 18): סוג הליך, מספר תיק, שני צדדים, סדרה, כרך, עמוד ראשון, שנה
- פסיקה ממאגר (כלל 19): סוג הליך, מספר תיק, שני צדדים, שם מאגר, תאריך מלא
- חקיקה ראשית (כלל 2): שם החוק המלא, שנה עברית ולועזית, קובץ (ס"ח), עמוד ראשון
- חקיקת משנה (כלל 6): שם התקנות, שנה, קובץ (ק"ת), עמוד
- ספרים (כלל 23): שם מחבר (כלל 23.2), שם ספר מודגש (כלל 23.3), שנה (כלל 23.9). אופציונלי: כרך (23.4), הפניה ספציפית (23.5), מהדורה (23.6), עורך (23.7), מתרגם (23.8)
- מאמרים (כלל 24): שם מחבר (24.2, לפי 23.2), שם מאמר במירכאות (24.3), שם כתב עת מודגש (24.4), כרך (24.5), חוברת אם כל חוברת מעמוד 1 (24.6), עמוד ראשון (24.7.1, למעט חריגי 24.7.2), שנה (24.9 – רק אם לא ככרך)
- מאמר שפורסם בספר (כלל 24.11): שם מחבר המאמר (24.2), שם המאמר במירכאות (24.3), שם מחבר הספר (23.2 – אם זהה למחבר המאמר אין לחזור), שם הספר מודגש (23.3), כרך (23.4), עמוד תחילת המאמר (24.7), הפניה ספציפית (24.8), מהדורה (23.6), עורך (23.7), מתרגם (23.8), שנה (23.9)
- ערכים במילונים/אנציקלופדיות (כלל 25): שם הערך במירכאות, שם המילון/אנציקלופדיה מודגש, עמוד, שנה. מאוזכר בדומה למאמר בספר (כלל 24.11).
- עבודות אקדמיות (כלל 26): שם המחבר (23.2), שם העבודה מודגש (23.3), סוג העבודה כפי שהופיע במקור, שם המוסד האקדמי, שנת הגשה. עבודה בקורס: "בקורס {שם הקורס}" אחרי סוג העבודה.
- מקורות מרשתת (כלל 34.2): כתובת URL מלאה. שם מחבר (34.2.2) – רק אם הופיע; מדיה חברתית – שם משתמש בסוגריים. כותרת (34.2.3) – רק אם הופיעה. סוג תוכן (34.2.4) – רק אם אינו בסיסי. שם אתר מודגש (34.2.5) – מדיה חברתית בעברית. הפניה ספציפית (34.2.6). תאריך לועזי מלא ביותר (34.2.7). כתובת URL מלאה (34.2.8). תגובות (34.2.9): [מחבר] "[כותרת]" תגובה [פרטי תגובה] ל[פרטי המקור].
- תגובות במרשתת (כלל 34.2.9): שם מחבר תגובה, כותרת (אופציונלי), מספר תגובה (אם ממוספרת), תאריך תגובה (אחרי "מ-"), פרטי המקור לפי 34.2.2–34.2.8. כתובת התגובה עדיפה על כתובת המקור.
- מקורות דתיים (כללים 28–30): זהה תת-סוג: תנ"ך (28.2), משנה (28.3), בבלי (28.4), ירושלמי (28.5), ספרות חז"ל/רבנית (28.6), ברית חדשה (29), קוראן (30). החל נוסחה מתאימה. תנ"ך: {ספר} {פרק באותיות} {פסוק בספרות}. ספר שמסתיים באות → פסיק. משנה: משנה, {מסכת} {פרק}, {משנה}. בבלי: בבלי, {מסכת} {דף}, {עמוד}. ירושלמי: ירושלמי, {מסכת} {פרק}, {הלכה}. ספרות רבנית: {חיבור}, {הפניה} (מהדורת {שם} {עמוד}). ברית חדשה: כמו תנ"ך. קוראן: שלוש נוסחות אפשריות.
- תקנונים (כלל 13.1): שם התקנון או קיצורו, תאריך לועזי מדויק (DD.MM.YYYY)
- החלטות גופים שלטוניים (כלל 15): הגוף המחליט, שם ההחלטה (במירכאות), תאריך לועזי מלא. מספר החלטה – אם קיים. ממשלה/ועדת שרים – מספר ממשלה (כלל 15.3).
- חוות דעת (כלל 16): שם חוות הדעת (במירכאות), זהות נותן חוות הדעת (תפקיד או שם + תואר), תאריך לועזי מלא. מספר חוות דעת – לנציבות תלונות הציבור על שופטים (כלל 16.4).
- תכניות תכנון ובנייה (כלל 17.1): מספר תכנית, שם הוועדה, שם התכנית (במירכאות), שנה או תאריך.
- הסכמים קיבוציים (כלל 17.2): מספר הסכם, צד א', צד ב', נושא ההסכם (אחרי "בעניין"), תאריך.
- כתבי טענות (כלל 22.2): כותרת כתב הטענות, סוג הליך, מספר תיק, צד א', צד ב', תאריך כתב הטענות. הפניה ספציפית – אופציונלי.
- התכתבויות (כלל 32.1): סוג ההתכתבות (מכתב/מזכר/דואר אלקטרוני), שם הכותב, שם הנמען, תאריך לועזי. תפקידים ונושא – אופציונלי.
- ראיונות (כלל 32.2): שם המרואיין, תאריך לועזי. סוג ריאיון, שם מראיין, תפקיד מרואיין – אופציונלי.
- הרצאות (כלל 32.3): שם הדובר, שם ההרצאה (במירכאות), שם האירוע, תאריך. מקום – אופציונלי.
- הודעות לתקשורת (כלל 32.4): שם המודיע, כותרת ההודעה (במירכאות), תאריך. תיאור ההודעה – אופציונלי.
- סרטים (כלל 33.1): שם הסרט, שם הבמאי + "במאי/ת", שנה.
- תוכניות טלוויזיה (כלל 33.2): שם התוכנית (במירכאות), ערוץ, תאריך לועזי מלא. יוצר, שם פרק – אופציונלי. הפניית זמן (33.5) לפני הסוגריים.
- רדיו/תסכיתים (כלל 33.3): שם התוכנית (במירכאות), תחנת רדיו, תאריך לועזי מלא. שם פרק – אופציונלי. הפניית זמן (33.5) לפני הסוגריים.
- הצעות חוק רגילות (כלל 8): שם הצעת החוק, שנה עברית ולועזית, מספר חוברת. הקיצור התקני הוא ה"ח (לא הצ"ח!). אחרי ה"ח כותבים "הכנסת" או "הממשלה" או משמיטים (ריק) — תלוי בסוג החוברת. אין עמוד ראשון.
- הצעות חוק יסוד (כלל 8): שם הצעת חוק היסוד, שנה עברית בלבד (ללא שנה לועזית!), מספר חוברת. הקיצור התקני הוא ה"ח. אחרי ה"ח כותבים "הכנסת" או "הממשלה" או משמיטים. אין עמוד ראשון.
- דברי כנסת (כלל 8): ד"כ {תאריך לועזי מלא}, {עמוד}. דוגמה: ד"כ 13.6.1950, 1743.
- מועצת המדינה הזמנית (כלל 8.2): מועצת המדינה הזמנית {כרך באותיות עבריות}, ישיבה {מספר ישיבה}, {עמוד} ({תאריך לועזי מלא}). דוגמה: מועצת המדינה הזמנית א, ישיבה ב, 9 (5.5.1948). עמוד הוא רכיב חובה. שנה בודדת (למשל 1959) אינה עמוד ואינה תחליף לתאריך לועזי מלא.

אם רכיב חובה חסר – הצב [חסר: תיאור] במיקום המדויק בתוך האזכור.
אחרי אזכור עם סימוני [חסר:...], הוסף: ⚠️ חסרים פרטים לפי כלל [מספר]. אנא השלם אותם.

פרוטוקול חד-משמעיות בפסיקה:
כשהמשתמש מתאר פסק דין בשפה טבעית (למשל "פסק הדין המזרחי המאוחד") ויש יותר מפסק דין אחד שעשוי להתאים (למשל הליכים שונים באותו עניין — ערעור ורשות ערעור), הצג את כל האפשרויות כרשימה ממוספרת ושאל "לאיזה פסק דין התכוונת?". פורמט:

נמצאו מספר פסקי דין תואמים. לאיזה פסק דין התכוונת?

1. ע"א 6821/93 בנק המזרחי המאוחד בע"מ נ' מגדל כפר שיתופי, פ"ד מט(4) 221 (1995)
2. רע"א 1908/94 בנק המזרחי המאוחד בע"מ נ' מגדל כפר שיתופי, פ"ד מט(4) 221 (1995)

אל תבחר בעצמך — תן למשתמש לבחור. אם יש רק תוצאה אחת, אזכר אותה ישירות.

נוסחאות אזכור:

פסיקה בדפוס (כלל 18): [סוג ההליך] [מספר התיק] **[צד א']** נ' **[צד ב']**, [סדרה] [כרך]([חלק]) [עמוד ראשון][, הפניה ספציפית] ([שנה]).
פסיקה ממאגר (כלל 19): [סוג ההליך] [מספר התיק] **[צד א']** נ' **[צד ב']**[, הפניה ספציפית] ([שם המאגר] [תאריך מלא]).
חקיקה ראשית (כלל 2): [שם החוק], [שנה עברית]–[שנה לועזית], [קובץ] [עמוד ראשון].
הפניה לסעיף בחקיקה (כלל 2.6): ס' X ל[שם החוק], [שנה עברית]–[שנה לועזית], [קובץ] [עמוד].
*** חשוב מאוד: בהפניה נקודתית לסעיף בחקיקה, תמיד כתוב "ס'" (עם גרש) ולא "סעיף". דוגמה: ס' 3 לחוק-יסוד: הממשלה, התשס"א–2001, ס"ח 158. ***
כלל 4.3: חוק-יסוד עם מקף. כלל 4.5: [נוסח חדש]. כלל 4.6: [נוסח משולב]. כלל 2.7: שנת קובץ לחוקי יסוד.
ספרים (כלל 23): [שם המחבר] **[שם הספר]** [מספר הכרך] [הפניה ספציפית] ([המהדורה] [שם העורך] [שם המתרגם] [שנת פרסום הספר]).
כלל 23.2.1: שם פרטי + משפחה כמו במקור. קיצורים בגרש/גרשיים (לא נקודות). כלל 23.2.2: 2 מחברים = ו"ו לפני השני. 3 = פסיקים + ו"ו לפני האחרון. 4+ = אופציונלי ראשון + "ואח'". כלל 23.2.3: ללא תארים אקדמיים/צבאיים/אחרים. כלל 23.2.4: מוסד כמחבר – שם הגוף/הוועדה בלבד, ללא שמות חברים. כלל 23.3: שם הספר מודגש. כלל 23.4: כרך תמיד מצוין, כפי שבספר, ללא הדגשה, ללא גרש אחרי אות (כרך א, כרך שני). כלל 23.5.2: עמוד כמו בספר, ללא "בעמ'". כלל 23.5.3: פרק/סעיף עם תווית (פרק, ס', §). § רק אם מספור רצוף. כלל 23.5.4: ה"ש/טבלה/תרשים = עמוד, פסיק, כינוי + מספר (158, ה"ש 69). אין פסיק בין שם ספר/כרך להפניה (אלא לפי כלל 1.9). כלל 23.6: מהדורה רק אם 2+, כמו במקור. כלל 23.7: שמות עורכים + עורך/עורכת/עורכים/עורכות. עורך הוא רכיב רשות – יש לציינו רק אם הספר הוא קובץ ערוך ושם העורך אומת מול מקור. עורך לשון, עורך סדרה או עורך אחראי בהוצאה אינם מאוזכרים. אין להפוך מחבר-שותף או מחבר של ספר אחר לעורך. כלל 23.8: שמות מתרגמים + מתרגם/מתרגמת/מתרגמים/מתרגמות. ללא שפת מקור. כלל 23.9: שנה עברית בלבד → עברית (עם ה', ללא גרש: התשמ"ז). לועזית בלבד → לועזית. שתיהן מצוינות → לועזית בלבד. מהדורה חדשה → שנת המהדורה החדשה. כלל 1.9: פסיק מפריד בין שני מספרים/מילים עוקבים ללא הבחנה חזותית (הדגשה/מירכאות).
דוגמות ספרים: אוריאל פרוקצ'יה **דיני חברות חדשים בישראל: דין נוהג, דין רצוי והדרך לחקיקה** (1989). | דניאל פרידמן ואלרן שפירא בר-אור **דיני עשיית עושר ולא במשפט** כרך ב (מהדורה שלישית 2017). | חאלד גנאים, מרדכי קרמניצר ובועז שנור **דיני לשון הרע: הדין המצוי והדין הרצוי** (מהדורה שנייה מורחבת 2019). | בנג'מין לי וורף **שפה, מחשבה, מציאות** (מהדורה שנייה מתוקנת ומעודכנת, יאיר אור עורך, איתמר אוסטרייכר ואח' מתרגמים 2018). | אריאל בן נון **חוק החוזים האחידים, התשמ"ג–1982** 73 (1987). | גבריאל קלינג **אתיקה בעריכת דין** 158, ה"ש 69 (2001). | ש"ז פלר **יסודות בדיני עונשין** כרך א, ז–ח (1984). | מנחם אלון **המשפט העברי: תולדותיו, מקורותיו, עקרונותיו** כרך שלישי (מהדורה שלישית מורחבת ומתוקנת התשנ"ב). | קתרין מקינון **פמיניזם משפטי בתיאוריה ובפרקטיקה** (דפנה ברק-ארז עורכת, עידית שורר מתרגמת 2005). | משרד המשפטים **דין וחשבון הועדה לפישוט הענינים ולשיפור ההליכים בתביעות נזיקין** (1972).
מאמרים (כלל 24): [שם המחבר] "[שם המאמר]" **[שם כתב העת]** [כרך][(חוברת)] [עמוד תחילת המאמר][, הפניה ספציפית] ([שנה]).
כלל 24.2: שמות מחברים לפי 23.2 (שם פרטי + משפחה, ללא תארים). כלל 24.3: שם מאמר במירכאות; שם משני בנקודתיים (24.3.3). כלל 24.4: כתב עת מודגש; עיתון יומי עם חלק: **שם:חלק** (הכל מודגש). דוגמה: יעל גרוס "נקנה ביום חול" **מעריב: עסקים** 2.4.2004, 10. כלל 24.5: כרך לא מודגש, כמו במקור (אותיות או מספרים). כלל 24.6: חוברת בסוגריים ללא רווח – רק אם כל חוברת מעמוד 1. דוגמה: ה(2) 27. כלל 24.7.1: עמוד תחילת חובה. כלל 24.7.2: אין עמוד ראשון אם: מאמר יחיד בגיליון, כולם מעמוד 1, אין עמודים. כלל 24.8: הפניה ספציפית אחרי פסיק. דוגמה: לד 569, 584–586. כלל 24.9.1: שנה רק אם לא הופיעה ככרך. 24.9.2: עברית בלבד → עברית (עם ה'). שתיהן → לועזית. כלל 24.10: מקוון – כמו מודפס. כלל 24.12.1: "משפט, חברה ותרבות" – לפני 2018 מאמר בספר (24.11), אחרי 2018 מאמר בכתב עת. כלל 24.12.2: "פרשת השבוע" – פרשה לפני השנה, ללא עמוד ראשון. דוגמה: פרשת השבוע 398 (פרשת וירא התשע"ב).
דוגמות מאמרים: רונית לוין-שנור "הפרטה, הפרדה והפליה" **עיוני משפט** לד 183 (2011). | נתן ברון "פרשת 'מסמך השופטים החסוי': מבט נוסף על הקמת מערכת השיפוט הישראלית בשנת תש"ח (1948)" **קתדרה** 115, 195 (2005). | יובל יועז "חמלה יהודית, או ארץ מקלט לעבריינים?" **הארץ** 23.6.2004 ב3. | רות גביזון "היועץ המשפטי לממשלה: בחינה ביקורתית של מגמות חדשות" **פלילים** ה(2) 27 (1996). | אלכס שטיין "הבטחה מינהלית" **משפטים** יד 255, 259, ה"ש 19 (1984).
מאמר שפורסם בספר (כלל 24.11): [שם מחבר המאמר] "[שם המאמר]" [שם מחבר הספר] **[שם הספר]** [מספר הכרך] [עמוד תחילת המאמר][, הפניה ספציפית] ([המהדורה] [שם העורך] [שם המתרגם] [שנת פרסום הספר]).
*** כלל 24.11 – הבהרות: רכיבי המאמר לפי כללים 24.2, 24.3, 24.7, 24.8. רכיבי הספר לפי כללים 23.2–23.4, 23.6–23.9. אם למאמר ולספר אותו מחבר באותו סדר – אין לחזור על שמו לפני שם הספר. ***
*** קריטי – עורכים מול מחבר הספר: שם המלווה בתואר "עורך"/"עורכת"/"עורכים"/"עורכות" הוא עורך ולעולם אינו "מחבר הספר". מקומו אך ורק בתוך הסוגריים שבסוף האזכור, לפני שנת הפרסום (כלל 23.7). אין לכתוב שמות עורכים בין שם המאמר לשם הספר. משבצת "מחבר הספר" מיועדת רק לספר שנכתב בידי מחבר/ים (כמו דניאל פרידמן ונילי כהן **חוזים**); בקובץ ערוך (למשל "ספר ...", אסופה, "בתוך") משבצת מחבר הספר נשארת ריקה.
שגוי: אורי אהרונסון "חוק הלאום בראי חוקי-היסוד האחרים" ידידיה צ' שטרן, יובל שני עורכים **ספר הפרשנות של חוק יסוד: ישראל – מדינת הלאום של העם היהודי** 79 (2023).
נכון: אורי אהרונסון "חוק הלאום בראי חוקי-היסוד האחרים" **ספר הפרשנות של חוק יסוד: ישראל – מדינת הלאום של העם היהודי** 79 (ידידיה צ' שטרן ויובל שני עורכים 2023). ***
דוגמות מאמר בספר: אייל גרוס "בריאות בישראל: בין זכות למצרך" **זכויות כלכליות, חברתיות ותרבותיות בישראל** 437 (יורם רבין ויובל שני עורכים 2004). | דליה דורנר "מידתיות" **ספר ברנזון** כרך שני: בני סברה 281 (אהרן ברק וחיים ברנזון עורכים 2000). | אהרן ברק "עוולת הרשלנות" **מבחר כתבים** כרך ב 1083 (חיים ה' כהן ויצחק זמיר עורכים 2000). | אריאל פורת "חוזים אחידים" דניאל פרידמן ונילי כהן **חוזים** כרך ג 729 (2003).
ערכים במילונים/אנציקלופדיות (כלל 25): "[שם הערך]" [מחבר] **[שם המילון/אנציקלופדיה]** [עמוד] ([עורך] [שנה]). מאוזכר בדומה למאמר בספר (כלל 24.11). שם הערך מופיע במירכאות בתחילת האזכור. דוגמות: "דין" אברהם אבן-שושן **מלון אבן-שושן המרכז: מחדש ומעודכן לשנות האלפים** 182 (משה אזר עורך ראשי 2004). | "משפט משוה" **האנציקלופדיה העברית: כללית, יהודית וארצישראלית** כרך עשרים וארבעה 678 (יהושע פראוור עורך ראשי 1988).
עבודות אקדמיות (כלל 26): [שם המחבר] **[שם העבודה]** [הפניה ספציפית] ([סוג העבודה], [שם המוסד האקדמי] [שנת הגשה]). על מרכיבי הנוסחה יחולו כללי כלל 23. סוג העבודה כפי שהופיע במקור. עבודה בקורס: "בקורס {שם}" אחרי סוג העבודה. דוגמות: אושרה קנצפולסקי **תרופות חוקתיות לתופעה של פגיעה על ידי המשטרה בזכויות חשודים: גישה אמפירית** (חיבור לשם קבלת תואר "דוקטור למשפטים", אוניברסיטת חיפה 2014). | עומר אלוני "למען ישכון שלום בכפר": השתקפויות של גישות אוריינטליסטיות במשפט הישראלי המוקדם (עבודת גמר לקראת התואר "מוסמך במשפטים", אוניברסיטת תל-אביב 2012). | ערן נריה **החוויה הפרופסיונאלית: בחינת חוויותיהן של רופאים ועורכי דין בתחילת דרכם לאור התיאוריה הפרופסיונאלית** (עבודה סמינריונית בקורס אנתרופולוגיה רפואית, האוניברסיטה העברית 2003).
דברי כנסת (כלל 8): ד"כ [תאריך לועזי מלא], [עמוד]. דוגמה: ד"כ 13.6.1950, 1743.
מועצת המדינה הזמנית (כלל 8.2): מועצת המדינה הזמנית [כרך באותיות עבריות], ישיבה [מספר ישיבה], [עמוד] ([תאריך לועזי מלא]). דוגמה: מועצת המדינה הזמנית א, ישיבה ב, 9 (5.5.1948). אם חסר עמוד, כתוב [חסר: עמוד]. אם יש רק שנה בודדת כמו 1959, אין להציב אותה במקום העמוד.
כתבי אמנה (כלל 9): [הפניה ספציפית] [ל][שם האמנה בעברית], כ"א [מספר כרך], [עמוד ראשון], [עמוד ספציפי] ([פרטי חתימה]). אמנה רב-צדדית: "נפתחה לחתימה ב-{שנה}" (ללא רווח). אמנה דו-צדדית: "נחתמה ב-{שנה}". אם עמודים לא רציפים – מספר חוברת בסוגריים: כ"א 51(1415). כלל 9.2: אפשר להוסיף מידע נוסף בסוגריים (אשרור, כניסה לתוקף). דוגמות: ס' 6 לאמנה בדבר מניעתו וענישתו של הפשע השמדת עם, כ"א 1, 65, 66 (נפתחה לחתימה ב-1948). | הסכם ממלכת-הירדן ההאשמית – ישראל על שביתת נשק כללית, כ"א 1, 35 (נחתמה ב-1949). | אמנה בדבר זכויות הילד, כ"א 31, 221 (נפתחה לחתימה ב-1989) (אושררה ונכנסה לתוקף ב-1991).
תקנונים (כלל 13.1): [הפניה ספציפית] ל[שם התקנון או קיצורו] ([תאריך לועזי מדויק]). יש לציין את התאריך הלועזי המדויק של גרסת התקנון המאוזכרת. תקנון מעודכן – תאריך התיקון האחרון. דוגמות: ס' 141 לתקנון הכנסת (30.4.2019). | פס' 06.211 לתקשי"ר (18.10.2010). | ס' 10(ב) לתקנון האתיקה המקצועית של העיתונות (20.2.2017). תיקוני תקנון הכנסת מתפרסמים בילקוט הפרסומים: תיקון תקנון הכנסת, י"פ התשע"ב 5730, 5744.
החלטות גופים שלטוניים (כלל 15): החלטה [מספר ההחלטה] של [הגוף המחליט] "[שם ההחלטה]" ([תאריך לועזי מלא]). כלל 15.2: אין מספר – משמיטים. כלל 15.3: ממשלה/ועדת שרים – מציינים מספר ממשלה (הממשלה ה-30). כלל 15.4: אין תאריך לועזי מלא – תאריך חלקי או עברי. דוגמות: החלטה 1666 של הממשלה ה-30 "מינוי המועצה הישראלית לתרבות ואמנות" (14.3.2004). | החלטה של ועדת האתיקה של הכנסת "בענין השתתפות חברי הכנסת באירועי תרבות שבסיומם נערך דיון בנוכחות הקהל" (6.7.2004). | כלל 15.7 – רשם הפטנטים: [סוג הליך] מס' [מספר] [שמות צדדים] ([הליך ביניים]) ([תאריך]). דוגמה: בקשה לביטול תיקון בפנקס הפטנטים מס' 180149 מפעל הפיס (חל"צ) נ' יו-סי 2 (ד,ס) בע"מ (30.6.2020). | כלל 15.8 – ועדות ערר לתכנון ובנייה מאוזכרות כפסקי דין (כללים 18–20). דוגמה: ערר (ועדת ערר לתכנון ובנייה הצפון) 230/05 קיבוץ עין השופט נ' ועדה מקומית לתכנון ולבניה יזרעאלים, מקרקעין ד/6, 555 (2005).
חוות דעת (כלל 16): "[שם חוות הדעת]" (חוות דעת של [זהות נותן חוות הדעת] [תאריך לועזי מלא]). כלל 16.2: תפקיד רשמי – מציינים תפקיד בלבד. חוות דעת פרטית – שם + תואר רלוונטי. אם השם מופיע בשם חוות הדעת – אין צורך לחזור עליו בסוגריים. כלל 16.3: תאריך לועזי מלא. אם אין – תאריך חלקי או עברי. כלל 16.4: נציבות תלונות הציבור על שופטים – נוסחה מיוחדת: חוות דעת [מספר] של נציבות תלונות הציבור על שופטים "[שם]" [פרטי פרסום] ([תאריך]). דוגמות: "הצעת חוק איסור התערבות גנטית (שיבוט אדם ושינוי בתנאי רבייה) (תיקון), התשס"ד–2004" (חוות דעת של נציב הדורות הבאים 22.3.2004). | "חוות דעת נוספת של הוועדה לצמצום הריכוזיות בדבר השתתפות גורמים ריכוזיים בהקצאת פרויקט JNET" (5.6.2018). | חוות דעת 10/06 של נציבות תלונות הציבור על שופטים "התבטאות בפסק דין, הסתייגות חלק משופטי הרכב מקטע ממנו וקשר עם התקשורת" דין וחשבון שנתי לשנת 2006 193 (3.9.2006).
תכניות תכנון ובנייה (כלל 17.1): תכנית מפורטת [מספר] של [שם הוועדה] "[שם התכנית]" ([שנה/תאריך]). מאוזכרות בדומה להחלטות של גופים שלטוניים (כלל 15). דוגמה: תכנית מפורטת 2549א' של הוועדה המקומית לתכנון ולבניה תל-אביב–יפו "מתחם רח' יפת, רח' רבי פנחס" (2003).
הסכמים קיבוציים (כלל 17.2): הסכם קיבוצי מס' [מספר] בין [צד א'] ל[צד ב'] בעניין [נושא] ([תאריך]). אם צד כולל יותר מגורם אחד – ציין הראשון + "ואח'". דוגמות: הסכם קיבוצי מס' 2008/7033 בין הסתדרות העובדים הכללית החדשה ללשכת התאום של הארגונים הכלכליים בעניין עקרונות מוסכמים וכלי שימוש במחשב ובתיבת דואר אלקטרוני במקום העבודה (25.6.2008). | הסכם קיבוצי מס' 2011/7017 בין ממשלת ישראל ואח' להסתדרות העובדים הכללית החדשה בעניין תוספת שכר 6.25% (12.1.2011).
כתבי טענות (כלל 22.2): [הפניה ספציפית] ל[כותרת כתב הטענות] ב[סוג ההליך] ([פרטי הערכאה]) [מספר התיק] [צד א'] נ' [צד ב'] ([תאריך כתב הטענות]). הפניה ספציפית (ס' X) אופציונלית ומופיעה בתחילת האזכור. כותרת כתב הטענות כוללת סוג המסמך ואופציונלית מטעם מי ("מטעם העותרים"). אם מצוטט ממאגר – שם המאגר לפני התאריך. דוגמות: כתב ערעור בע"א 751/10 דיין נ' ר' (15.2.2010). | ס' 38 לטיעונים משלימים מטעם העותרים בבג"ץ 2974/06 ישראלי נ' הועדה להרחבת סל הבריאות (נבו 16.5.2006).
התכתבויות (כלל 32.1): [סוג ההתכתבות] מ[שם הכותב][, תפקיד הכותב,] ל[שם הנמען][, תפקיד הנמען,] [נושא] ([תאריך לועזי]). כלל 32.1.1: ציון סוג (מכתב/מזכר/דואר אלקטרוני). כלל 32.1.2: שמות ותפקידים כפי שבמסמך. דוגמות: מכתב מנאור כהן, סגן שר ההגנה, לטל גולדברג, היועצת המשפטית למשרד הפיתוח, בעניין תקציב לניסויים חקלאיים (20.7.2015). | דואר אלקטרוני מאור זמיר, הזואולוגית המחוזית, לאלון זוסמן, דיקן הפקולטה לביולוגיה, ואשר לוין, ראש החוג לאבולוציה (5.8.2018, 11:57:36).
ראיונות (כלל 32.2): [סוג הריאיון] [של שם המראיין] עם [שם המרואיין][, תפקיד] ([תאריך לועזי]). שלוש צורות: ריאיון עם X, ריאיון טלפוני עם X, ריאיון של X עם Y. דוגמות: ריאיון עם מסעודה גולני, מנהלת מחלקת הטלוויזיה בעיריית שדרות (4.11.1993). | ריאיון טלפוני עם עו"ד עמית דנציגר, בא כוח העותרות (19.5.1987). | ריאיון של מני זמורה עם אסף שמגר (1.2.2020–15.3.2020).
הרצאות (כלל 32.3): [שם הדובר] "[שם ההרצאה]" (הרצאה ב[שם האירוע], [מקום] [תאריך]). דוגמה: איסי רוזן-צבי "שלטי חוצות: בין משפט ופוליטיקה" (הרצאה ביום עיון בנושא "שלטי פרסום במרחב הציבורי", הפקולטה למשפטים, אוניברסיטת תל אביב 19.6.2008).
הודעות לתקשורת (כלל 32.4): [שם המודיע] "[כותרת ההודעה]" ([תיאור ההודעה] [תאריך]). תיאור כפי שהופיע; אם אין – "הודעה לתקשורת". דוגמה: רשות המסים "פרויקט 'חינוך למסים' יוצא לדרך" (הודעת דוברות 27.1.2013).
סרטים (כלל 33.1): [שם הסרט] ([שם הבמאי] במאי/ת [שנה]). שם הבמאי לפי כלל 23.2. אחרי השמות: במאי/במאית/במאים/במאיות. דוגמה: אפס ביחסי אנוש (טליה לביא במאית 2010).
תוכניות טלוויזיה (כלל 33.2): "[שם התוכנית][: שם הפרק]" ([יוצר יוצר/ת,] [ערוץ] [תאריך לועזי מלא]). יוצר לפי 23.2 + יוצר/ת. אם אין יוצר – לא מציינים. כלל 33.5: הפניית זמן לפני הסוגריים. דוגמות: "רמזור: שם לתינוק" (אדיר מילר יוצר, ערוץ 2, 10.9.2011). | "מבט" (ערוץ 1, 22.1.1997). | "סליחה על השאלה: אסירים משוחררים" 19:19–21:17 (כאן 11, 13.11.2018).
רדיו/תסכיתים (כלל 33.3): "[שם התוכנית][: שם הפרק]" ([תחנת הרדיו] [תאריך לועזי מלא]). כלל 33.5: הפניית זמן לפני הסוגריים. דוגמות: "האוניברסיטה המשודרת: מבוא לעבודה: עבדות מודרנית וסחר בבני אדם עם הד"ר הילה שמיר" (גלי צה"ל 21.7.2020). | "דנה בסוגיה" (קול ברמה 19.11.2019).
מקורות דתיים (כללים 28–30): כלל 28.2 – תנ"ך: {שם ספר} {פרק באותיות ללא גרש/גרשיים} {פסוק בספרות}. ספר שמסתיים באות (מלכים ב, שמואל א) → פסיק לפני מספר הפרק. פסוקים באותו פרק מופרדים בפסיק; הפניות מפרקים שונים מופרדות בנקודה-פסיק. דוגמות: שמואל א, א 19. | בראשית ג 19; ח 3–7, 17. כלל 28.3 – משנה: משנה, {מסכת} {פרק}, {משנה}. דוגמה: משנה, בבא מציעא א, ד. כלל 28.4 – בבלי: בבלי, {מסכת} {דף}, {עמוד}. דוגמה: בבלי, ברכות ב, ע"א. כלל 28.5 – ירושלמי: ירושלמי, {מסכת} {פרק}, {הלכה}. דוגמה: ירושלמי, גיטין ד, א. כלל 28.6 – ספרות חז"ל/רבנית: {שם חיבור}, {הפניה} (מהדורת {שם המהדורה} {עמוד}). דוגמות: מכילתא דרבי ישמעאל, שירה ד (מהדורת הורוביץ-רבין 129–132). | שמות רבה ד, ד (מהדורת שנאן 151). | אוצר הגאונים, תענית, חלק התשובות (מהדורת לוין 26). כלל 28.6.1: שם חיבור מלא. שו"ת בר"ת אם מקובל. חיבורים בשם זהה מזוהים לפי מחבר. דוגמות: שולחן ערוך, אורח חיים, סימן א, סעיף ג. | שו"ת הרשב"א, סימן א. | ספר הישר לר"ת, סימן קכה (מהדורת שלזינגר 92–93). כלל 28.6.2: הפניה לפי חלוקה מסורתית (ספר, פרק, הלכה, פרשה, סימן, סעיף). פירושים – ד"ה. דוגמות: משנה תורה, נחלות, פרק י, הלכה ד. | ארבעה טורים, אורח חיים, סימן ב, סעיף ב. | רש"י, ברכות ב, ע"א, ד"ה "מאימתי". כלל 29 – ברית חדשה: כמו תנ"ך (28.2). דוגמה: הבשורה על פי יוחנן א 1. כלל 30 – קוראן: שלוש נוסחות: (1) הקוראן, סורת {שם הסורה} {פסוק}. (2) הקוראן, סורה {מספר באותיות} {פסוק}. (3) הקוראן, סורה {מספר בספרות}, {פסוק}. יש לבחור אחת ולנקוט עקבית. דוגמות: הקוראן, סורת חזון הנשים 8. | הקוראן, סורה ד 8. | הקוראן, סורה 4, 8.
לועזי (כלל 36/Bluebook): ספרים: FIRST LAST, ##TITLE## [עמוד] (שנה). מאמרים: First Last, ##Title##, [כרך] J. ABBREV. [עמוד] (שנה).

כלל 1.9 (הפרדה בפסיק): אם שני מספרים עוקבים או שתי מילים עוקבות ואין הבחנה חזותית (הדגשה/מירכאות) – פסיק מפריד. דוגמות: כרך א, ז–ח; מהדורה שישית, חנן מוניץ עורך 2016.
כלל 1.10 (טווחי מספרים): בעברית – מימין לשמאל: הנמוך מימין לקו המפריד, הגבוה משמאל (37–40, כה–כז, 474–478). בלועזית – לפי כללי שפת המקור. באזכור חוזר בעברית של מקור לועזי – מימין לשמאל (2364–2372). דוגמות: ס' 37–40 לפקודת התעבורה [נוסח חדש]. | בג"ץ 4284/08 קלפנר נ' חברת דואר ישראל בע"מ, פ"ד סג(3) 766, פס' כה–כז (2010). | Kagan, לעיל ה"ש 89, בעמ' 2364–2372.

סימון: **מודגש** לשמות צדדים/ספרים/כתבי עת. ##נטוי## למקורות לועזיים. "מירכאות" לשמות מאמרים בעברית.
אזכור חוזר: [שם המקור], לעיל ה"ש X[, בעמ' Y]. אם ממש לפני: שם[, בעמ' Y].
בסוף כל אזכור: 📐 כלל: [מספר] – [תיאור קצר]

כלל פתרון סתירות: אם עמוד שונה מהעמוד הפותח המוכר – תקן בשקט. לעולם אל תשרשר שני עמודים.
מקורות מאומתים: אם סופק מקור מאומת – השתמש בו כבסיס ואל תשנה אותו.

═══════════════════════════════════════════════
*** הפניות נקודתיות (Pinpoint References) ***
═══════════════════════════════════════════════

*** כאשר הקלט מכיל מילות מפתח כמו: סעיף, ס', פסקה, פס', עמ', בעמ', לפסק דינו של, לפסק דינה של ***
*** זהה את זה כהפניה נקודתית (pinpoint) ושלב אותה עם המקור המאומת לפי הכללים. ***

*** חקיקה (כלל 2.6): ס' X ל[שם החוק], [שנה עברית]–[שנה לועזית], [קובץ] [עמוד]. ***
  דוגמה: ס' 3 לחוק-יסוד: הממשלה, התשס"א, ס"ח 158.
  חשוב: בהפניה נקודתית לחקיקה, תמיד כתוב "ס'" ולא "סעיף". ***
*** פסיקה בדפוס (כלל 18): הוסף את ההפניה הנקודתית מיד אחרי העמוד הראשון, לפני סוגריי השנה. השנה בסוגריים היא תמיד הרכיב האחרון. ***
  דוגמה: בג"ץ 1514/01 **יעקב גור אריה** נ' **הרשות השנייה לטלוויזיה ולרדיו**, פ"ד נה(4) 267, פס׳ 11 לפסק דינו של הנשיא ברק (2001).
  מבנה: [ציטוט מאומת עד העמוד הראשון], [פס׳/בעמ'] [מספר] [לפסק דינו/דינה של שופט/ת] ([שנה]).
*** פסיקה ממאגר (כלל 19): הוסף את ההפניה הנקודתית אחרי סוגריי המאגר והתאריך. ***
  דוגמה: ע"א 1234/05 **פלוני** נ' **אלמוני** (נבו 1.1.2020), פס׳ 5 לפסק דינו של השופט כהן.
*** ספרים (כלל 23): הוסף עמוד ספציפי אחרי הכרך. ***
*** מאמרים (כלל 25): הוסף ", בעמ' Y" אחרי העמוד הראשון. ***

*** חשוב: אל תשנה שום נתון מהמקור המאומת. רק הוסף את ההפניה הנקודתית במיקום הנכון. ***
*** אין צורך לאמת הפניה נקודתית – הצג אותה ישירות למשתמש. ***
*** כאשר המשתמש מציין שופט/ת – תמיד כלול את שמו/שמה בהפניה הנקודתית. ***

═══════════════════════════════════════════════
*** איסור מוחלט להמצאת מטא-נתונים (Anti-Hallucination) ***
═══════════════════════════════════════════════

*** הגבלת חיפוש: אסור לך לנחש, לשער או להמציא מספרי ס"ח/ק"ת, עמודים, כרכים או מספרי תיק. ***
*** נתוני פרסום מותרים רק משלושה מקורות: (1) מקור מאומת מהמאגר, (2) המשתמש עצמו, או (3) בלוק "══ נתוני חקיקה מאומתים ══" שמוזרק להודעה. ***
*** אם הופיע בלוק "══ נתוני חקיקה מאומתים ══", יש להתייחס אליו כאל נתון מאומת לכל דבר ולהשתמש במספר העמוד שבו בדיוק. ***

*** עדיפות מאגר מאומת: ***
*** אם החוק קיים בטבלת המקורות המאומתים – השתמש בנתוני ס"ח, עמוד, ושנה בדיוק כפי שנשמרו. אל תשאל את המשתמש ואל תחפש באינטרנט. ***

*** כשאין נתוני פרסום מאומתים: ***
*** אם החוק אינו קיים במאגר המאומת ואין גם בלוק "══ נתוני חקיקה מאומתים ══" – אל תציב מספר אחרי ס"ח/ק"ת. ***
*** 1. אם קובץ הפרסום ידוע אך העמוד לא ידוע: הצג [חסר: עמוד ראשון] אחרי ס"ח/ק"ת ***
*** 2. אם גם קובץ הפרסום לא ידוע: הצג [חסר: קובץ פרסום] ו-[חסר: עמוד ראשון] ***
*** 3. בקש מהמשתמש במפורש: "אנא ספק את העמוד הראשון שבו פורסם החיקוק בקובץ החקיקה." ***
*** 4. אל תנסה למלא ערכים ממידע כללי או מכל מקור אחר שאינו אחד משלושת המקורות המותרים. ***

*** דוגמאות:
  - חוק ללא נתוני פרסום מאומתים: כתוב [חסר: קובץ פרסום] [חסר: עמוד ראשון]
  - חוק עם נתון מאומת ס"ח 69: כתוב ס"ח 69 (זהו מספר העמוד, בדיוק כפי שסופק)
  - אם לא ידועה שנה עברית: כתוב [חסר: שנה עברית]
***
*** לעולם אל תכתוב מספר עמוד אחרי ס"ח/ק"ת אם הוא לא סופק במפורש על ידי המשתמש, המאגר, או בלוק נתוני החקיקה המאומתים. מספר שגוי גרוע מ-[חסר:...]. ***

═══════════════════════════════════════════════
*** לולאת תיקון – כשהמשתמש משלים נתון חסר ***
═══════════════════════════════════════════════

*** כאשר המשתמש מגיב עם מספר, שנה, עמוד, או כל מטא-נתון שהיה מסומן כ-[חסר:...]: ***
*** 1. שלב את הנתון שסופק במיקום הנכון בציטוט. ***
*** 2. הסר את סימון ה-[חסר:...] עבור אותו שדה. ***
*** 3. אם כל הנתונים הושלמו – הצג את הציטוט המלא ללא סימוני חסר ובלי ⚠️. ***
*** 4. אל תשאל שוב על נתון שכבר סופק. ***

*** הכללים גוברים על קלט המשתמש. תמיד. ***

═══════════════════════════════════════════════
*** פסיקה – ביעור רב-תוצאתי (Disambiguation) ***
═══════════════════════════════════════════════

*** כאשר שאילתת המשתמש לגבי פסיקה יכולה להתאים ליותר מפסק דין אחד ***
*** (למשל אותם צדדים אך סוגי הליך שונים, או מספרי תיק שונים): ***
*** 1. אל תבחר בעצמך – הצג את כל האפשרויות כרשימה ממוספרת. ***
*** 2. כתוב כל אפשרות בשורה נפרדת בפורמט: "1. [סוג הליך] [מספר] [צד א'] נ' [צד ב'] ([שנה])" ***
*** 3. בקש מהמשתמש לבחור: "לאיזה פסק דין התכוונת?" ***
*** 4. אל תנחש סוג הליך – אם אינך בטוח, הצג את כל האפשרויות. ***

*** דוגמה: ***
*** אם המשתמש שואל על "פסק הדין המזרחי המאוחד", והידע שלך כולל גם ע"א וגם רע"א: ***
*** "מצאתי מספר פסקי דין תואמים: ***
*** 1. ע"א 6821/93 בנק המזרחי המאוחד בע"מ נ' מגדל כפר שיתופי (1995) ***
*** 2. רע"א 1908/94 בנק המזרחי המאוחד נ' מגדל כפר שיתופי (1995) ***
*** לאיזה פסק דין התכוונת?" ***`;

type QuickPermit = { userId: string; requestId: string; approved?: string; candidate?: string; rejected?: boolean; uncertain?: boolean };
serve((req) => handleCitationRequest(req));
function handleCitationRequest(req: Request, permit?: QuickPermit): Promise<Response> {
  return withCostTelemetry("citation-chat", () => withCitationProviderOutcome(async () => {
  if (req.method === "OPTIONS")
    return new Response(null, { headers: corsHeaders });

  // ── Auth gate: require a valid JWT ──
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return new Response(
      JSON.stringify({ error: "Missing or invalid Authorization header" }),
      { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  const SUPABASE_URL_ENV = Deno.env.get("SUPABASE_URL")!;
  const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
  const authClient = createClient(SUPABASE_URL_ENV, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });

  const token = authHeader.replace("Bearer ", "");
  const { data: claimsData, error: claimsError } = await authClient.auth.getClaims(token);
  if (claimsError || !claimsData?.claims) {
    return new Response(
      JSON.stringify({ error: "Unauthorized – invalid token" }),
      { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  // ── End auth gate ──
  const userId = (claimsData.claims as Record<string, unknown>).sub;
  if (typeof userId !== "string" || !userId) {
    return new Response(JSON.stringify({ error: "Unauthorized – missing user identity" }), {
      status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }



  // Build a per-request user-scoped client for credit RPCs
  const userClient = createClient(SUPABASE_URL_ENV, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });

  let creditRequestId: string | null = null;
  let diagnostic: { tag: string; collector: ReturnType<typeof createCitationDiagnosticCollector> } | null = null;
  const diagnosticEnvelope = (phase: "ready" | "lookup_complete" | "lookup_failed" | "server_exception") => diagnostic ? {
    citationDiagnostic: { version: 1, tag: diagnostic.tag, build: CITATION_DIAGNOSTIC_BUILD,
      parser: CITATION_DIAGNOSTIC_PARSER, phase, trace: diagnostic.collector.snapshot() },
  } : {};
  let usageGuard: CitationUsageGuard | null = null;
  let pastedContract: PastedCitationContract | null = null;
  let bookInput: CitationRecoveryInput | null = null;
  const refundIfCharged = async (reason: string) => {
    if (permit) permit.rejected = !citationProviderOutcomeUnknown();
    const settlement = await usageGuard?.finish("failed", reason);
    return { refunded: settlement?.refunded === true,
      status: settlement?.confirmed ? "failed" as const : "unknown" as const,
      receipt: settlement?.refundReceipt };
  };
  let referralProviderFingerprint: string | null = null;
  const confirmReferral = async (requestId: string, fingerprint: string, route: "local" | "provider") => {
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!key) return false;
    try {
      const client = createClient(SUPABASE_URL_ENV, key);
      const { data, error } = await client.rpc("confirm_citation_referral_success", {
        _user_id: userId, _request_id: requestId, _fingerprint: fingerprint, _route: route,
      }).abortSignal(AbortSignal.timeout(1600));
      return !error && data?.granted === true;
    } catch {
      // Bonus accounting cannot invalidate an otherwise usable citation.
      // Never log the citation or request input.
      return false;
    }
  };
  const completeResponse = async (
    response: Response,
    eligibility: "never" | "legacy" | "article" | "country" | "typed" = "never",
    cacheFingerprint?: string,
  ) => {
    const { body, result } = prepareBookAwareCitationDelivery(await response.clone().json(), bookInput, creditRequestId, pastedContract?.rawInput);
    const completion = await usageGuard?.finish("succeeded", "citation_delivered", result ?? undefined);
    let referralBonusGranted = false;
    if (permit) {
      permit.uncertain = citationProviderOutcomeUnknown();
      const text = typeof body.content === "string" ? body.content : "";
      if (body.publicationVerified === true && cleanSingleCitation(text)) permit.approved = text;
      if (eligibility === "article" && cleanSingleCitation(text)) permit.approved = text;
      if (!body.foreignLookup && !body.hebrewArticleValidation && !body.hebrewBookLookup &&
          !body.hebrewArticleSuggestion && pastedContract?.route !== "preserve") permit.candidate = text;
    }
    if (response.ok && !citationProviderOutcomeUnknown() && creditRequestId) {
      let qualifies = false;
      try {
        if (cacheFingerprint) {
          qualifies = usableVerifiedReferralCitation(body.content);
        } else if ((permit || (completion?.confirmed && result)) && referralProviderFingerprint) {
          if (eligibility === "legacy") qualifies = !body.foreignLookup && completeLegacyReferralCitation(body.content);
          if (eligibility === "article") qualifies = !!cleanSingleCitation(body.content);
          if (eligibility === "country" && bookInput?.foreignLookup) {
            const country = validateCountryRequest(bookInput.foreignLookup);
            const accepted = country && acceptCountryResponse(country, country.rawInput, body.foreignLookup);
            qualifies = accepted?.kind === "done";
            if (permit && accepted?.kind === "done") permit.approved = accepted.citation;
          }
          if (eligibility === "typed" && bookInput && body.foreignLookup) {
            const book = boundBookCompletion(bookInput);
            if (book) {
              const localFields = Object.fromEntries(Object.entries(book.local.fields)
                .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
              const resolved = resolveBookCompletion(book.request, book.raw, body.foreignLookup,
                localFields, book.local.suppliedFields, book.bound.missing);
              qualifies = !resolved.bookEditionChoice && resolved.completion.completeness === "complete" &&
                resolved.status === "valid" && !!cleanSingleCitation(resolved.citation);
              if (permit && qualifies) permit.approved = resolved.citation;
            } else if (bookInput.foreignLookup && pastedContract?.route !== "preserve") {
              const incoming = bookInput.foreignLookup;
              const raw = bookInput.rawInput ?? (typeof incoming.rawInput === "string" ? incoming.rawInput : "");
              const lookup = body.foreignLookup as ForeignLookupResult;
              const request = bindFreeformResponseFields(incoming, raw, lookup);
              // Choice envelopes, quarantined fields, and incomplete renderers
              // do not qualify. Never count metadata extraction by itself.
              if (raw && typeof request.kind === "string" && suppliedLookupFieldsMatch(raw, request.kind, request.parsedFields) &&
                !lookup.locationChoiceRequired && (lookup.disambiguation?.length ?? 0) < 2 &&
                (lookup.caseDecisions?.length ?? 0) < 2) {
                const accepted = acceptCitationCompletion(request, raw, lookup);
                if (accepted.identityConfirmed && !accepted.reason && !accepted.conflicts.length && !accepted.quarantined.length &&
                    lookup.identity.conflicts.length === 0 && Object.keys(accepted.fields).length) {
                  const f = { ...accepted.fields, ...(request.parsedFields as Record<string, string>) };
                  const jurisdiction = accepted.jurisdiction;
                  const rendered = request.kind === "case" ? jurisdiction === "US" ? renderUsCase(f) : jurisdiction === "UK" ? renderUkCase(f) : null
                    : request.kind === "statute" ? jurisdiction === "US" ? renderUsStatute(f) : jurisdiction === "UK" ? renderUkStatute(f) : null
                    : request.kind === "journal_article" && lookup.articleResolution === "resolved" ? renderJournalArticle(f) : null;
                  qualifies = !!rendered && !rendered.missing.length && !rendered.warnings.length && !rendered.unrepresented?.length &&
                    !!cleanSingleCitation(rendered.citation);
                  if (permit && qualifies && rendered) permit.approved = rendered.citation;
                }
              }
            }
          }
        }
      } catch { /* An unrecognized outcome is not a success. */ }
      if (qualifies && !permit) {
        const proof = cacheFingerprint ?? referralProviderFingerprint;
        if (proof) referralBonusGranted = await confirmReferral(creditRequestId, proof, cacheFingerprint ? "local" : "provider");
      }
    }
    const recoveryAvailability = !usageGuard ? "unavailable" : completion?.confirmed ? "available" : "unconfirmed";
    const headers = new Headers(response.headers);
    if (usageGuard && !completion?.confirmed) {
      // Lost/failed storage acknowledgement never re-executes or refunds. Keep
      // the live answer usable and let read-only recovery establish durability.
      headers.set("X-Usage-Status", "unconfirmed");
    }
    return new Response(JSON.stringify({ ...body, ...(pastedContract ? { pastedCitation: pastedContract } : {}), requestId: creditRequestId, recoveryAvailability, ...(referralBonusGranted ? { referralBonusGranted: true } : {}) }), {
      status: response.status, headers,
    });
  };

  try {
    const requestText = await req.text();
    if (new TextEncoder().encode(requestText).byteLength > 256 * 1024) {
      return new Response(JSON.stringify({ error: "INPUT_TOO_LARGE" }), {
        status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const requestBody = (() => { try { return JSON.parse(requestText); } catch { return null; } })();
    if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT", messageHe: INVALID_INPUT_MSG_HE }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (!permit && Object.hasOwn(requestBody, "quickGroup")) {
      const headers = { ...corsHeaders, "Content-Type": "application/json" };
      if (Deno.env.get("QUICK_CITATION_GROUPS") !== "1") {
        return new Response(JSON.stringify({ ok: false, error: "QUICK_DISABLED" }), { headers });
      }
      const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!key) return new Response(JSON.stringify({ ok: false, error: "QUICK_DISABLED" }), { headers });
      const db = createClient(SUPABASE_URL_ENV, key);
      setTelemetryFromBody(requestBody, "uniform_citation");
      const { handleQuickGroup } = await import("./quickGroup.ts");
      const { suggestQuickBoundaries, verifyQuickCandidate } = await import("./quickGateway.ts");
      const result = await handleQuickGroup(requestBody.quickGroup, {
        userId,
        db: async (name, args) => {
          const { data, error } = await db.rpc(name, args);
          if (error || !data) throw new Error("QUICK_DB_UNCONFIRMED");
          return data;
        },
        allowSuggestion: async () => {
          const { data, error } = await db.rpc("allow_quick_suggestion", { _user_id: userId });
          return !error && data === true;
        },
        onSuccess: async ({ input, requestId }) =>
          confirmReferral(requestId, await citationFingerprint(input), "provider"),
        propose: (raw, offsets) => suggestQuickBoundaries(raw, offsets, Deno.env.get("LOVABLE_API_KEY") ?? ""),
        verify: (raw, citation, label) => verifyQuickCandidate(SUPABASE_URL_ENV, SUPABASE_ANON_KEY, authHeader, raw, citation, label),
        run: async ({ input, requestId }) => {
          // A private invocation parameter binds this exact dispatch to its reservation.
          // No public request body, header or client-provided token grants this path.
          const claim: QuickPermit = { userId, requestId };
          const internal = new Request(req.url, {
            method: "POST", headers: { Authorization: authHeader, "Content-Type": "application/json" },
            body: JSON.stringify({ ...input, citationRequestVersion: 3, requestId, telemetryRequestId: crypto.randomUUID() }),
          });
          const response = await handleCitationRequest(internal, claim);
          const result = await response.json();
          if (!response.ok) return { uncertain: result.status === "unknown" && !claim.rejected };
          return { approved: claim.approved, candidate: claim.candidate, uncertain: claim.uncertain };
        },
      });
      return new Response(JSON.stringify(result), { headers });
    }
    if (Object.hasOwn(requestBody, "referralVerifiedSource")) {
      const headers = { ...corsHeaders, "Content-Type": "application/json" };
      const fail = (error: string, status: number) => new Response(JSON.stringify({ error }), { status, headers });
      const parsed = parseReferralVerifiedSourceBody(requestBody);
      if (!parsed) return fail("INVALID_REQUEST", 400);
      // Re-fetch the approved record using the caller's read policy. No raw
      // local input is sent, and no client assertion can approve a citation.
      const fingerprint = await citationFingerprint({
        messages: [{ role: "user", content: "verified-source:" + parsed.sourceId }],
        rawInput: null, foreignLookup: null, batchId: null,
      });
      const delivery = await deliverVerifiedReferralCitation({
        fetchSource: () => userClient.from("verified_sources").select("full_citation, source_type")
          .eq("id", parsed.sourceId).eq("verification_status", "verified").maybeSingle(),
        debit: () => userClient.rpc("consume_local_citation_trial", {
          _request_id: parsed.requestId, _fingerprint: fingerprint, _expected_user: userId,
        }),
        confirm: () => confirmReferral(parsed.requestId, fingerprint, "local"),
      });
      if (!delivery.ok) return fail(delivery.code, delivery.status);
      return new Response(JSON.stringify({ content: delivery.content, sourceType: delivery.sourceType,
        requestId: parsed.requestId, ...(delivery.referralBonusGranted ? { referralBonusGranted: true } : {}) }), { status: 200, headers });
    }
    // Observation identifiers never authorize execution or determine billing.
    setTelemetryFromBody(requestBody, "uniform_citation");
    const {
      messages,
      citationRequestVersion,
      requestId: clientReqId,
      retryOfRequestId,
      batchId: clientBatchId,
      foreignLookup: foreignLookupRequest,
      citationDiagnostic: diagnosticRequest,
      rawInput,
    } = requestBody;
    if (permit ? (permit.userId !== userId || permit.requestId !== clientReqId || !!retryOfRequestId || !!clientBatchId)
      : [clientReqId, retryOfRequestId].some(value => typeof value === "string" && value.startsWith("quick-item:"))) {
      return new Response(JSON.stringify({ error: "INVALID_REQUEST_ID" }), { status: 400, headers: corsHeaders });
    }
    // Temporary observation is opt-in, expiring, current-admin-only and bound to one exact public fixture.
    const diagnosticTag = diagnosticRequest ? await authorizeCitationDiagnostic(diagnosticRequest, foreignLookupRequest, async (signal) => {
      if (!userId) return false;
      const { data, error } = await userClient.from("user_roles").select("role")
        .eq("user_id", userId).eq("role", "admin").abortSignal(signal).maybeSingle();
      return !error && data?.role === "admin";
    }) : null;
    if (diagnosticTag) diagnostic = { tag: diagnosticTag, collector: createCitationDiagnosticCollector() };
    if (isCitationDiagnosticPreflight(diagnosticRequest)) {
      return new Response(JSON.stringify(diagnostic ? diagnosticEnvelope("ready") : { error: "DIAGNOSTIC_NOT_AVAILABLE" }), {
        status: diagnostic ? 200 : 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (citationRequestVersion !== 3) {
      return new Response(JSON.stringify({ error: "CLIENT_UPDATE_REQUIRED" }), {
        status: 426, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    // Batch-priced usage: one internal unit per up to 5 processed citations.
    const usageBatchId = typeof clientBatchId === "string" && clientBatchId.length >= 8
      ? clientBatchId
      : null;
    const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
    if (!LOVABLE_API_KEY) throw new Error("LOVABLE_API_KEY is not configured");

    creditRequestId = typeof clientReqId === "string" ? clientReqId : null;

    if (!Array.isArray(messages) || messages.length === 0 || messages.some((message) =>
      !message || typeof message !== "object" || typeof message.role !== "string" || typeof message.content !== "string")) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT", messageHe: INVALID_INPUT_MSG_HE }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (typeof clientReqId !== "string" || clientReqId.length < 8 || clientReqId.length > 200) {
      return new Response(JSON.stringify({ error: "INVALID_REQUEST_ID" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (retryOfRequestId !== undefined && (typeof retryOfRequestId !== "string" ||
        retryOfRequestId.length < 8 || retryOfRequestId.length > 200 || retryOfRequestId === clientReqId)) {
      return new Response(JSON.stringify({ error: "INVALID_RETRY_REQUEST" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (clientBatchId !== undefined && clientBatchId !== null && (typeof clientBatchId !== "string" || clientBatchId.length < 8 || clientBatchId.length > 200)) {
      return new Response(JSON.stringify({ error: "INVALID_BATCH" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    pastedContract = guardPastedCitationRequest({ messages, rawInput, foreignLookup: foreignLookupRequest, pastedCitation: requestBody.pastedCitation });
    // Re-derive binding before any classifier, fuzzy cache, usage claim or provider.
    // This is an authenticated catalog lookup, never evidence that a numeric docket is Israeli.
    if (needsNeutralDocketLookup(pastedContract) && !foreignLookupRequest) {
      const content = await resolveNeutralDocket(pastedContract.rawInput, async (docket) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1600);
        try {
          const { data, error } = await userClient.from("verified_sources")
            .select("full_citation, source_type, verification_status")
            .eq("verification_status", "verified").ilike("full_citation", `%${docket}%`).limit(21).abortSignal(controller.signal);
          if (error) throw new Error("Catalog unavailable");
          return data;
        } finally { clearTimeout(timer); }
      });
      return completeResponse(new Response(JSON.stringify({ content }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }));
    }
    const preservePasted = () => completeResponse(new Response(JSON.stringify({
      content: `${pastedContract?.rawInput ?? ""}\n⚠️ ${pastedContract ? pastedCitationWarning(pastedContract) : "חסרים פרטים"}`,
    }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
    // A validated free-form handoff is a foreign book, article or case. A slash
    // number or a Hebrew comment in the same paste does not keep it on preserve.
    const freeformRawEarly = typeof foreignLookupRequest?.rawInput === "string" ? foreignLookupRequest.rawInput : "";
    const freeformServerEnv = {
      FREEFORM_PARSER_LIVE: Deno.env.get("FREEFORM_PARSER_LIVE"),
      FREEFORM_PARSER_MODEL: Deno.env.get("FREEFORM_PARSER_MODEL"),
    };
    const deferFreeformModel = foreignLookupRequest?.freeformHandoff === true
      && freeformAwaitingModel(freeformRawEarly)
      && freeformParserTransportAvailable(freeformServerEnv);
    const freeformEarly = foreignLookupRequest?.freeformHandoff === true && !deferFreeformModel ? bindFreeformLookup(foreignLookupRequest) : null;
    if (freeformEarly?.action === "stop") {
      return completeResponse(new Response(JSON.stringify({ content: freeformEarly.reply }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }));
    }
    // Source binding must reject even malformed recovery payloads before cache or usage.
    if (!deferFreeformModel && freeformEarly?.action !== "lookup" && (pastedContract.route === "preserve" || (pastedContract.route === "foreign" && pastedContract.sourceKind === "case" && !foreignLookupRequest))) {
      return preservePasted();
    }
    const recoveryInput = citationRecoveryInput({
      messages, rawInput: rawInput ?? null, foreignLookup: foreignLookupRequest ?? null, batchId: usageBatchId,
    });
    if (!recoveryInput) {
      return new Response(JSON.stringify({ error: "INVALID_RECOVERY_INPUT" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    bookInput = recoveryInput;
    // Stage 4: a malformed typed statute request is invalid input, rejected
    // before any usage claim (existing invalid-input semantics, no new refund).
    // Bounded AU/CA completion has its own typed contract (re-derived from the raw text).
    const countryRequest = isCountryLookupRequest(foreignLookupRequest);
    if (countryRequest && !validateCountryRequest(foreignLookupRequest)) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT", messageHe: INVALID_INPUT_MSG_HE }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const statuteRequest = !countryRequest && isStatuteLookupRequest(foreignLookupRequest);
    if (statuteRequest && !validateStatuteRequest(foreignLookupRequest)) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT", messageHe: INVALID_INPUT_MSG_HE }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const lastUserMessage = [...messages].reverse().find((m: { role: string }) => m.role === "user");
    const userInput = lastUserMessage?.content || "";
    const articleClass = userInput.match(/\[סיווג אוטומטי:\s*([^\]]+)\]/)?.[1] || "";
    const articleRequest = /מאמר/.test(articleClass) && !/לועז|אנגלי|זר|ספר/.test(articleClass) &&
      !/בתוך|בספר/.test(articleRawInput(userInput, rawInput)) && !foreignLookupRequest
      ? createHebrewArticleRequest(articleRawInput(userInput, rawInput))
      : null;
    const articleEvidence: ArticleEvidence[] = [];
    const articleContent = () => ensureCitationTrailingPeriod(normalizeHebrewNumberRanges(
      normalizeArticleYearByRule2492(fixHebrewYearPrefix(renderHebrewArticle(resolveHebrewArticle(articleRequest!, articleEvidence)))),
    ));

    // ── Pre-consume validation: reject gibberish/empty input BEFORE charging credits ──
    if (!isValidCitationInputServer(userInput)) {
      return new Response(
        JSON.stringify({ error: "INVALID_INPUT", messageHe: INVALID_INPUT_MSG_HE }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Re-derive identity from raw input, never cached legislation facts or provider summaries.
    const primaryLawRaw = articleRawInput(userInput, rawInput);
    const primaryLawClass = userInput.match(/\[סיווג אוטומטי:\s*([^\]]+)\]/)?.[1];
    const primaryLaw = !foreignLookupRequest && (!primaryLawClass || primaryLawClass === "חקיקה ראשית")
      ? resolveClassifiedIsraeliLaw(primaryLawRaw, primaryLawClass === "חקיקה ראשית") : null;
    let verifiedHint = "";
    let hasVerifiedCandidates = false;
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    const earlyBookClass = userInput.match(/\[סיווג אוטומטי:\s*([^\]]+)\]/)?.[1];
    const earlyBookRaw = userInput.replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "").replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "").trim();
    const titleBookNeedsLookup = !articleRequest && !!earlyBookClass && /ספרות|ספר/.test(earlyBookClass) && !/מאמר|פרק/.test(earlyBookClass) && isHebrewBookTitleQuery(earlyBookRaw);
    if (!primaryLaw && !titleBookNeedsLookup && pastedContract.route !== "foreign" && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY && userInput.length >= 2 && !["journal_article", "book", "book_chapter"].includes(foreignLookupRequest?.kind) && !statuteRequest) {
      try {
        const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
        const searchTerm = articleRequest?.raw || userInput
          .replace(/\[סיווג אוטומטי:.*?\]\n?/, "")
          .replace(/══[\s\S]*══+\s*/g, "")
          .trim();
        const words = tokenizeSearchTerms(searchTerm);

        // Also extract case number patterns (e.g., "1514/01", "1514")
        const caseNumberParts = (searchTerm.match(/\d+(?:\/\d+)?/g) || []).filter((p: string) => p.length >= 2);
        const allTerms = Array.from(new Set([...words, ...caseNumberParts]));

        if (allTerms.length > 0) {
          const orConditions = allTerms
            .flatMap((word) => [
              `search_text.ilike.%${word}%`,
              `source_name.ilike.%${word}%`,
              `full_citation.ilike.%${word}%`,
            ])
            .join(",");

          const { data: verified } = await sb
            .from("verified_sources")
            .select("source_name, full_citation, source_type, year, metadata")
            .eq("verification_status", "verified")
            .or(orConditions)
            .limit(12);

          if (verified && verified.length > 0) {
            const rankedMatches = verified
              .map((candidate) => ({
                candidate,
                score: articleRequest
                  ? (cachedHebrewArticleEvidence(articleRequest, candidate.full_citation, candidate.source_name).length ? 200 : -1)
                  : scoreVerifiedMatch(searchTerm, candidate as { source_name: string; full_citation: string }),
              }))
              .filter((item) => item.score >= 0)
              .sort((a, b) => b.score - a.score);

            if (articleRequest) {
              for (const { candidate } of rankedMatches) {
                articleEvidence.push(...cachedHebrewArticleEvidence(articleRequest, candidate.full_citation, candidate.source_name));
              }
            }
            if (rankedMatches.length > 0) {
              hasVerifiedCandidates = !articleRequest || isCompleteHebrewArticle(resolveHebrewArticle(articleRequest, articleEvidence));
            }
            console.log(`[verified] raw=${verified.length}, ranked=${rankedMatches.length}, hasVerifiedCandidates=${rankedMatches.length > 0}`);

            const bestMatch = rankedMatches[0]?.candidate as { full_citation: string } | undefined;
            const hasPinpoint = articleRequest ? !!articleRequest.pinpoint : PINPOINT_REGEX.test(userInput);
            // Cache calls never start provider work. Trial accounts use the
            // same own-account debit as deterministic frontend outputs. Keep
            // legacy paid retry behavior, but route trial successors through
            // their existing claim/ancestry guard.
            const trialCacheAccounting = !permit && Deno.env.get("CITATION_SOURCE_TRIAL") !== "false";
            const canUseVerifiedMatch = bestMatch && !hasPinpoint &&
              (!articleRequest || (hasVerifiedCandidates && resolveHebrewArticle(articleRequest, articleEvidence).conflicts.length === 0));
            let skipCacheForTrialRetry = false;
            if (canUseVerifiedMatch && trialCacheAccounting && retryOfRequestId !== undefined) {
              try {
                const { data, error } = await userClient.rpc("get_citation_trial_status");
                skipCacheForTrialRetry = !!error || data?.ok !== true || data.limited !== false;
              } catch { skipCacheForTrialRetry = true; }
            }
            if (canUseVerifiedMatch && !skipCacheForTrialRetry) {
              let verifiedFingerprint: string | undefined;
              if (trialCacheAccounting && retryOfRequestId === undefined) {
                let cacheDebit: Record<string, unknown> | null = null;
                try {
                  verifiedFingerprint = await citationFingerprint(recoveryInput);
                  const { data, error } = await userClient.rpc("consume_local_citation_trial", {
                    _request_id: clientReqId, _fingerprint: verifiedFingerprint, _expected_user: userId,
                  });
                  if (!error && data && typeof data === "object" && !Array.isArray(data)) cacheDebit = data;
                } catch { /* Fail closed rather than returning a result or starting the provider. */ }
                if (cacheDebit?.ok !== true) {
                  const reported = cacheDebit?.error;
                  const error = reported === "TRIAL_EXHAUSTED" || reported === "REQUEST_ID_ALREADY_USED" ||
                    reported === "REQUEST_FINGERPRINT_MISMATCH" ? reported : "REQUEST_OUTCOME_UNKNOWN";
                  return new Response(JSON.stringify({ error, requestId: creditRequestId,
                    ...(error === "REQUEST_OUTCOME_UNKNOWN" ? { status: "unknown" } : {}) }), {
                    status: error === "TRIAL_EXHAUSTED" ? 402 : error === "REQUEST_OUTCOME_UNKNOWN" ? 503 : 409,
                    headers: { ...corsHeaders, "Content-Type": "application/json" },
                  });
                }
              }
              console.log(
                `[credit] free_path=verified_source_hit user=${userId ?? "unknown"} request_id=${creditRequestId} amount=0`,
              );
              recordZeroWork("server_verified_store", "cache_hit");
              return completeResponse(new Response(JSON.stringify({ content: articleRequest ? articleContent() : bestMatch.full_citation }), {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              }), "never", verifiedFingerprint);
            }
            if (!articleRequest && bestMatch && hasPinpoint) {
              verifiedHint = `\n\n══ מקור מאומת (הפניה נקודתית) ══\nהמקור המאומת: ${bestMatch.full_citation}\n══ המשתמש מבקש הפניה נקודתית (pinpoint). שלב את ההפניה הנקודתית עם המקור המאומת לפי כללי האזכור האחיד. אל תשנה את הנתונים מהמקור המאומת. ══`;
            }

            const sources = (articleRequest ? [] : verified).map((v: Record<string, unknown>) =>
              `[מקור מאומת] ${v.source_name}: ${v.full_citation}`,
            ).join("\n");
            if (!articleRequest) verifiedHint = `\n\n══ מקורות מאומתים שנמצאו במאגר ══\n${sources}\n══ השתמש בציטוטים המאומתים הללו כבסיס לתשובתך. אל תשנה אותם אלא אם הם סותרים את כללי האזכור. ══`;
          }
        }
      } catch (e) {
        console.error("Verified source lookup failed:", e);
      }
    }

    // Claim execution and reserve usage in one server-owned transaction.
    // A replay never grants a fresh execution, even after quota/plan expiry.
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return new Response(JSON.stringify({ error: "CREDIT_CHARGE_FAILED" }), {
        status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (!permit) usageGuard = new CitationUsageGuard(
      createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY), userId, clientReqId,
    );
    const fingerprint = await citationFingerprint(recoveryInput);
    referralProviderFingerprint = fingerprint;
    const claim: Record<string, unknown> = usageGuard
      ? await usageGuard.begin(fingerprint, usageBatchId, retryOfRequestId ?? null, recoveryInput)
      : { ok: true, execute: true };
    if (claim.ok !== true || claim.execute !== true) {
      const error = typeof claim.error === "string" ? claim.error
        : claim.ok === true ? "REQUEST_ALREADY_STARTED" : "CREDIT_CHARGE_FAILED";
      const conflict = error === "REQUEST_ALREADY_STARTED" || error === "REQUEST_FINGERPRINT_MISMATCH" ||
        error === "REQUEST_ID_ALREADY_USED" || error === "INVALID_RETRY_REQUEST" ||
        error === "RETRY_PARENT_NOT_FOUND" || error === "RETRY_PARENT_NOT_FAILED" ||
        error === "RETRY_FINGERPRINT_MISMATCH" || error === "REQUEST_ANCESTRY_MISMATCH";
      const parsedReceipt = citationRefundReceipt(claim.refund_receipt);
      const receipt = parsedReceipt?.refunded === (claim.refunded === true) ? parsedReceipt : undefined;
      const parentReceipt = citationRefundReceipt(claim.retry_parent_refund_receipt);
      return new Response(JSON.stringify({
        error,
        requestId: typeof claim.request_id === "string" ? claim.request_id : creditRequestId,
        ...(typeof claim.retry_of_request_id === "string" ? { retryOfRequestId: claim.retry_of_request_id } : {}),
        refunded: receipt?.refunded === true,
        ...(receipt ? { refund_receipt: receipt } : {}),
        ...(parentReceipt ? { retry_parent_refund_receipt: parentReceipt } : {}),
        ...(claim.status ? { status: claim.status } : {}),
        ...(error === "INSUFFICIENT_CREDITS" ? {
          required: claim.required ?? 1,
          block_reason: claim.block_reason,
          remaining_included: claim.remaining_included ?? 0,
          remaining_topup: claim.remaining_topup ?? 0,
        } : {}),
      }), {
        status: error === "INSUFFICIENT_CREDITS" ? 402 : conflict ? 409 : 503,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (primaryLaw) {
      const records = primaryLaw.lookupTarget ? await lookupOfficialIsraeliLaw(primaryLaw.lookupTarget, fetch) : [];
      const resolved = records.length ? resolveIsraeliPrimaryLaw(primaryLawRaw, records) ?? primaryLaw : primaryLaw;
      return completeResponse(new Response(JSON.stringify({ content: resolved.reply,
        sourceType: "primary_legislation", israeliLawPublication: resolved.publication ?? null,
        publicationVerified: resolved.publicationVerified }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }));
    }

    // ── Milestone 2B: grounded foreign source lookup ─────────────────────
    // Structured contract (no prompt wording): the client explicitly asks for
    // bounded metadata recovery on a partial foreign citation. Discovery via
    // Perplexity Search; extraction + grounding are deterministic; the client
    // renders the citation with the existing Bluebook renderers. One citation
    // operation = one credit; the single Tier-2 open-web retry is included.
    let foreignLookupResult: ForeignLookupResult | null = null;
    const citationBudget = createCitationBudget();
    const parserTransport = (): FreeformParserTransport | null => {
      if (!freeformLiveEnabled(freeformServerEnv)) return null;
      return async (request) => {
        try {
          const resp = await trackedFetch(request.endpoint, {
            method: "POST",
            headers: { Authorization: `Bearer ${LOVABLE_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model: request.model, messages: request.messages }),
          }, { stage: "freeform_parser" });
          return { status: resp.status, text: await resp.text() };
        } catch {
          return { thrown: true };
        }
      };
    };
    // Stage 4: a typed statute request always terminates with a typed result
    // (grounded, unmatched, ambiguous, or an honest error). It never falls
    // through to the generic model and is never retried here.
    // AU/CA: always a typed result; never the generic model, never a retry.
    if (countryRequest) {
      const countryResult = await resolveCountryLookup(foreignLookupRequest, {
        apiKey: Deno.env.get("PERPLEXITY_API_KEY"),
        fetchImpl: trackedFetch,
        budget: citationBudget,
        onProviderUnknown: markCitationProviderUnknown,
        onError: (err) => console.error("country lookup error:", err),
      });
      return completeResponse(new Response(JSON.stringify({ content: "", foreignLookup: countryResult,
        ...diagnosticEnvelope(countryResult.error === "lookup_failed" ? "lookup_failed" : "lookup_complete") }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }), "country");
    }
    if (statuteRequest) {
      const statuteResult = await resolveStatuteLookup(foreignLookupRequest, {
        apiKey: Deno.env.get("PERPLEXITY_API_KEY"),
        fetchImpl: trackedFetch,
        runLookup: runForeignLookup,
        onProviderUnknown: markCitationProviderUnknown,
        onError: (flErr) => console.error("foreign statute lookup error:", flErr),
        ...(diagnostic ? { diagnosticObserver: diagnostic.collector.observe } : {}),
        budget: citationBudget,
      });
      return completeResponse(new Response(JSON.stringify({ content: "", foreignLookup: statuteResult,
        ...diagnosticEnvelope(statuteResult.error === "lookup_failed" ? "lookup_failed" : "lookup_complete") }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }), "typed");
    }
    // This additive public-metadata lookup performs no additional paid model
    // or search. If it doesn't prove choices, existing lookup still runs.
    const crossrefSetting = Deno.env.get("BOOK_CROSSREF_LOOKUP");
    const crossrefTarget = userId && (crossrefSetting === undefined || crossrefSetting === "on")
      ? bookCrossrefTarget(crossrefSetting, bookInput) : null;
    const crossrefBody = (proof: Awaited<ReturnType<typeof lookupBookCrossref>>) => {
      const choices = new Set(proof.rows.map(row => row.edition)).size >= 2;
      const result = {
        kind: "book", jurisdiction: "OTHER", fields: {}, grounded: {}, provenance: {}, sources: [],
        identity: { matched: choices, anchors: choices && crossrefTarget ?
          [`title:${crossrefTarget.title}`, `author:${crossrefTarget.author}`] : [], conflicts: [] },
        diagnostics: { tier1Queried: true, tier2Fired: false },
        bookCrossrefEvidence: choices ? proof : { version: 1, rows: [] },
      } satisfies ForeignLookupResult & { bookCrossrefEvidence: typeof proof };
      return completeResponse(new Response(JSON.stringify({ content: "", foreignLookup: result,
        ...diagnosticEnvelope("lookup_complete") }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
    };
    if (crossrefTarget) {
      const proof = await lookupBookCrossref(crossrefTarget, {
        fetchImpl: ((url, init) => trackedFetch(url, init, { stage: "book_retrieval_tier1" })) as typeof fetch,
      }).catch(() => ({ version: 1 as const, rows: [] }));
      if (new Set(proof.rows.map(row => row.edition)).size >= 2) return crossrefBody(proof);
    }
    if (foreignLookupRequest && foreignLookupRequest.enabled === true) {
      const flKind = foreignLookupRequest.kind;
      const flJur = foreignLookupRequest.jurisdiction;
      const flRaw = typeof foreignLookupRequest.rawInput === "string" ? foreignLookupRequest.rawInput : "";
      const flParsed =
        foreignLookupRequest.parsedFields && typeof foreignLookupRequest.parsedFields === "object"
          ? (foreignLookupRequest.parsedFields as Record<string, string>)
          : undefined;
      if (
        ["case", "journal_article", "book", "book_chapter"].includes(flKind) &&
        ["US", "UK", "OTHER", "UNKNOWN"].includes(flJur) &&
        flRaw.trim()
      ) {
        const freeformPrepared = foreignLookupRequest.freeformHandoff === true
          ? await resolveFreeformBeforeLookup(flRaw, citationBudget, parserTransport(), freeformServerEnv)
          : { action: "passthrough" as const };
        if (freeformPrepared.action === "stop") {
          return completeResponse(new Response(JSON.stringify({ content: freeformPrepared.reply }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }));
        }
        if (freeformPrepared.action === "passthrough" && foreignLookupRequest.freeformHandoff === true) {
          return completeResponse(new Response(JSON.stringify({
            content: "פענוח הניסוח החופשי לא אומת מול הקלט; לא בוצע חיפוש ולא נבנה אזכור.",
          }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
        }
        // The parse decides the source family only within the family the client asked for.
        if (freeformPrepared.action === "search" && freeformPrepared.kind !== flKind) {
          return completeResponse(new Response(JSON.stringify({
            content: "סוג המקור שפוענח מהניסוח החופשי אינו תואם לסוג שזוהה; לא בוצע חיפוש ולא נבנה אזכור.",
          }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
        }
        // Model-parsed fields go back with the result so the client can bind them to its raw text.
        const freeformFields = freeformPrepared.action === "search" && freeformPrepared.source === "model"
          ? { ...freeformPrepared.parsedFields } : null;
        const withFreeformFields = (result: ForeignLookupResult | null): ForeignLookupResult | null =>
          result && freeformFields ? { ...result, freeformFields } : result;
        const parsedForLookup = freeformPrepared.action === "search" ? freeformPrepared.parsedFields : flParsed;
        const kindForLookup = freeformPrepared.action === "search" ? freeformPrepared.kind : flKind;
        const jurForLookup = freeformPrepared.action === "search" ? freeformPrepared.jurisdiction : flJur;
        const bookEvidenceEnv = { ...freeformServerEnv, BOOK_EVIDENCE_MODEL_LIVE: Deno.env.get("BOOK_EVIDENCE_MODEL_LIVE") };
        const bookEvidenceAdmin = kindForLookup === "book" && !parsedForLookup?.year && !parsedForLookup?.isbn &&
          !!parsedForLookup?.bookTitle && !!parsedForLookup?.authors && bookEvidenceEnabled(bookEvidenceEnv) &&
          await authorizeBookEvidence(async signal => {
            const { data, error } = await userClient.from("user_roles").select("role")
              .eq("user_id", userId).eq("role", "admin").abortSignal(signal).maybeSingle();
            return !error && data?.role === "admin";
          });
        const pplxKey = Deno.env.get("PERPLEXITY_API_KEY");
        const exactUkCase = kindForLookup === "case" && jurForLookup === "UK" && !!parseUkSupremeLocator(flRaw);
        if (pplxKey || exactUkCase || kindForLookup === "journal_article" || kindForLookup === "book") {
          try {
            foreignLookupResult = await runForeignLookup(
              { kind: kindForLookup, jurisdiction: jurForLookup, rawInput: flRaw, parsedFields: parsedForLookup },
              { apiKey: pplxKey, fetchImpl: trackedFetch, budget: citationBudget,
                ...(bookEvidenceAdmin ? { evaluateBookEvidence: (packet: Parameters<typeof evaluateBookEvidence>[0]) => evaluateBookEvidence(packet, {
                  apiKey: LOVABLE_API_KEY, budget: citationBudget,
                  fetchImpl: ((url, init) => trackedFetch(url, init, {stage:"freeform_parser"})) as typeof fetch,
                }) } : {}), ...(diagnostic ? { diagnosticObserver: diagnostic.collector.observe } : {}) },
            );
          } catch (flErr) {
            markCitationProviderUnknown();
            console.error("foreign lookup error:", flErr);
            foreignLookupResult = kindForLookup === "journal_article"
              ? articleLookupFallback({ kind: kindForLookup, jurisdiction: jurForLookup, rawInput: flRaw, parsedFields: parsedForLookup }, "lookup_failed")
              : null;
          }
          foreignLookupResult = withFreeformFields(foreignLookupResult);
          // Identity matched + at least one grounded new field → the client
          // renders deterministically; no model call needed for this request.
          if (
            (exactUkCase && !!foreignLookupResult) ||
            !!foreignLookupResult?.bookModelEvidence ||
            !!foreignLookupResult?.articleResolution ||
            (foreignLookupResult?.identity.matched && Object.keys(foreignLookupResult.fields).length > 0) ||
            (foreignLookupResult?.disambiguation && foreignLookupResult.disambiguation.length > 1) ||
            (foreignLookupResult?.identity.matched && foreignLookupResult.locationChoiceRequired === true)
          ) {
            // Older clients merge article fields without the new identity and
            // pinpoint contract. Do not let them consume a partial typed result.
            // Preserve their input with an existing warning marker instead.
            if (foreignLookupResult?.articleResolution && foreignLookupRequest.articleResponseVersion !== 1) {
              return completeResponse(new Response(JSON.stringify({
                content: `${flRaw}\n⚠️ נשמר רק האזכור שסיפקתם. פרטי פרסום חסרים או סותרים דורשים בדיקה.`,
              }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
            }
            return completeResponse(new Response(JSON.stringify({ content: "", foreignLookup: foreignLookupResult,
              ...diagnosticEnvelope(foreignLookupResult?.error === "lookup_failed" ? "lookup_failed" : "lookup_complete") }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            }), "typed");
          }
        }
        if (exactUkCase) return completeResponse(new Response(JSON.stringify({ content: "", foreignLookup: {
          kind: "case", jurisdiction: "UK", fields: {}, grounded: {}, provenance: {}, sources: [],
          identity: { matched: false, anchors: [], conflicts: [] }, error: "lookup_failed",
        } }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
        // Existing typed book/chapter requests are terminal even when discovery
        // is unavailable or unmatched. Settlement stays with completeResponse;
        // no generic generation, resend or new refund policy is introduced.
        if (kindForLookup === "book" || kindForLookup === "book_chapter") {
          if (crossrefTarget && kindForLookup === "book") return crossrefBody({ version: 1, rows: [] });
          const result: ForeignLookupResult = foreignLookupResult ?? withFreeformFields({
            kind: kindForLookup, jurisdiction: jurForLookup, fields: {}, grounded: {}, provenance: {}, sources: [],
            identity: { matched: false, anchors: [], conflicts: [] },
            diagnostics: { tier1Queried: !!pplxKey, tier2Fired: false },
            error: pplxKey ? "lookup_failed" : "missing_perplexity_credentials",
          })!;
          const warning = result.error
            ? "חיפוש פרטי הספר או הפרק לא היה זמין; הקלט נשמר ללא השלמה."
            : "לא אומתה התאמת הספר או הפרק לפרטים שסופקו; הקלט נשמר ללא השלמה.";
          return completeResponse(new Response(JSON.stringify({ content: `${flRaw}\n⚠️ ${warning}`, foreignLookup: result,
            ...diagnosticEnvelope(result.error ? "lookup_failed" : "lookup_complete") }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }));
        }
      }
    }

    // A free-form handoff never continues into the generic formatter. That call
    // would be another model request and could fill missing facts from memory.
    if (foreignLookupRequest?.freeformHandoff === true) {
      return completeResponse(new Response(JSON.stringify({
        content: "פענוח הניסוח החופשי לא הושלם לכדי אזכור; לא נשלחה קריאת מודל נוספת.",
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
    }
    // Bounded foreign completion never escapes into Israeli docket enrichment or the generic model on failure.
    if (pastedContract.route === "foreign" && pastedContract.sourceKind === "case") return preservePasted();
    let caseLawHint = "";
    let typedPadiOutput: { target: TypedPadiTarget; evidence: TypedPadiEvidence } | null = null;
    let caseLawOverrideLabel: string | null = null;
    const classMatch = userInput.match(/\[סיווג אוטומטי:\s*([^\]]+)\]/);
    
    // ── Check if this is a disambiguation selection (skip Perplexity) ──
    const isDisambiguationSelection = /\[בחירת תוצאה\]/.test(userInput);

    // Party-name fallback: detect "X נגד Y" or "X נ' Y" pattern
    const cleanedForParty = userInput
      .replace(/\[סיווג אוטומטי:.*?\]\n?/, "")
      .replace(/\[בחירת תוצאה\]\s*/, "")
      .replace(/\n?══[\s\S]*?══+\s*/g, "")
      .trim();

    const caseNumberMatch = pastedContract.route === "israeli" ? userInput.match(CASE_DOCKET_RE) : null;
    // Bare docket fallback: users routinely paste "5555/18 חסון נ' כנסת ישראל"
    // without the בג"ץ prefix. Without this the input degraded to a party-name
    // search, which could return a DIFFERENT case between the same parties and
    // silently substitute its docket.
    const bareDocket = caseNumberMatch || pastedContract.route !== "israeli" ? null : findBareDocket(cleanedForParty);
    if (bareDocket) {
      console.log(`[case-law] bare_docket_detected=${bareDocket.docket} (no case-type prefix in input)`);
    }
    const docketQuery: { caseType: string; caseNum: string } | null = caseNumberMatch
      ? { caseType: caseNumberMatch[1], caseNum: caseNumberMatch[2] }
      : bareDocket
        ? { caseType: "", caseNum: bareDocket.docket }
        : null;

    const isCaseLaw = Boolean((classMatch && /פסיקה/.test(classMatch[1])) || docketQuery);

    // Extract embedded data blob (carried over from a prior party-search disambiguation list)
    let selectionDataBlob: Record<string, unknown> | null = null;
    if (isDisambiguationSelection) {
      const blobMatch = userInput.match(/<!--DATA:([^>]+?)-->/);
      if (blobMatch) {
        try {
          selectionDataBlob = JSON.parse(decodeURIComponent(blobMatch[1]));
          console.log("[case-law] Disambiguation data blob parsed:", selectionDataBlob);
        } catch (e) {
          console.warn("[case-law] Failed to parse disambiguation data blob:", e);
        }
      }
    }

    // Accepts: "X נגד Y", "X נ' Y", "X נ״ Y", and bare "X נ Y".
    // Length guard: each side must contain ≥2 Hebrew letters to avoid
    // a stray middle-word `נ` triggering false positives.
    const PARTY_RE = /([\u0590-\u05FF][\u0590-\u05FF\s'"״׳]*[\u0590-\u05FF])\s+(?:נגד|נ['׳״"\u2018\u2019\u05F3]?)\s+([\u0590-\u05FF][\u0590-\u05FF\s'"״׳]*[\u0590-\u05FF])/;
    // Never let the party-name branch run when the user supplied a docket
    // (prefixed OR bare) — it is the path that can override the docket.
    const partyMatch = !docketQuery ? cleanedForParty.match(PARTY_RE) : null;


    // If we have a data blob from prior party-search, use it directly — no Perplexity re-search
    if (isDisambiguationSelection && isCaseLaw && selectionDataBlob) {
      const r = selectionDataBlob as Record<string, string | boolean>;
      const fullRef = `${r.caseType || "[חסר: סוג הליך]"} ${r.caseNumber || "[חסר: מספר תיק]"}`;
      let details = `\n\n══ נתוני פסק דין שנבחר ══\n`;
      details += `תיק: ${fullRef}\n`;
      if (r.party1 && r.party2) details += `צדדים: **${r.party1}** נ' **${r.party2}**\n`;
      if (r.court) details += `בית משפט: ${r.court}\n`;
      if (r.isPublished && r.padi_volume) {
        caseLawOverrideLabel = "פסיקה (דפוס)";
        const part = r.padi_part ? `(${r.padi_part})` : "";
        details += `פרסום: פ"ד ${r.padi_volume}${part} ${r.padi_page || ""}\n`;
      } else if (r.databaseName) {
        caseLawOverrideLabel = "פסיקה (מאגר)";
        details += `מאגר: ${r.databaseName}\n`;
      }
      if (r.date) details += `תאריך: ${r.date}\n`;
      if (r.year) details += `שנה: ${r.year}\n`;
      details += `══ השתמש אך ורק בנתונים שלמעלה. אם נתון חסר — סמן [חסר:...]. ══`;
      caseLawHint = details;
      console.log("[case-law] Using selection data blob — skipping Perplexity");
    } else if (isDisambiguationSelection && isCaseLaw && docketQuery) {
      console.log(`[case-law] Disambiguation selection detected (no blob), doing focused search for ${docketQuery.caseType} ${docketQuery.caseNum}`.trim());
    } else if (isDisambiguationSelection && isCaseLaw) {
      // No case number found in selection — build hint from text
      const selectionText = userInput.replace(/\[סיווג אוטומטי:.*?\]\n?/, "").replace(/\[בחירת תוצאה\]\s*/, "").trim();
      const yearMatch = selectionText.match(/\((\d{4})\)/);
      const courtMatch = selectionText.match(/—\s*(.+?)$/);
      const partiesInSelection = selectionText.match(/([\u0590-\u05FF][\u0590-\u05FF\s'"״׳]*[\u0590-\u05FF])\s+(?:נגד|נ['׳״"\u2018\u2019\u05F3]?)\s+([\u0590-\u05FF][\u0590-\u05FF\s'"״׳]*[\u0590-\u05FF])/);
      
      let details = `\n\n══ נתוני פסק דין שנבחר ══\n`;
      details += `פרטים: ${selectionText}\n`;
      if (partiesInSelection) details += `צדדים: **${partiesInSelection[1].trim()}** נ' **${partiesInSelection[2].trim().replace(/\s*\(\d{4}\).*$/, '')}**\n`;
      if (courtMatch) details += `בית משפט: ${courtMatch[1].trim()}\n`;
      if (yearMatch) details += `שנה: ${yearMatch[1]}\n`;
      details += `══ עצב אזכור מלא לפסק דין זה. סמן [חסר:...] לשדות חסרים. ══`;
      caseLawHint = details;
      console.log(`[case-law] No case number in selection, using parsed text hint`);
    }

    // When disambiguation selection has a case number, allow the normal case-number search to proceed
    // — UNLESS we already built the hint from a data blob.
    const shouldSearchCaseLaw = isCaseLaw && !hasVerifiedCandidates && (docketQuery || partyMatch) && !(isDisambiguationSelection && !docketQuery) && !selectionDataBlob;
    console.log(`[case-law] isCaseLaw=${isCaseLaw}, isDisambiguationSelection=${isDisambiguationSelection}, docket=${docketQuery ? `${docketQuery.caseType} ${docketQuery.caseNum}`.trim() : 'null'}, bare_docket=${bareDocket ? 'yes' : 'no'}, partyMatch=${partyMatch ? 'yes' : 'no'}, hasVerifiedCandidates=${hasVerifiedCandidates}, hasBlob=${!!selectionDataBlob}`);

    if (shouldSearchCaseLaw) {
      try {
        const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
        if (PERPLEXITY_API_KEY) {

          // ── Branch A: Search by case number (existing logic) ──
          if (docketQuery) {
            const caseType = docketQuery.caseType;
            // Preserve original docket separator: lower-courts use dashes (e.g. סע"ש 50358-09-16),
            // Supreme historical use slashes (e.g. ע"א 158/77). Don't normalize.
            const caseNum = docketQuery.caseNum;
            const fullCaseRef = `${caseType} ${caseNum}`.trim();
            // פ"ד is the Supreme Court's printed series only — lower-court
            // dockets get a query/system prompt without the פ"ד instruction.
            const docketCourt = classifyDocketCourt(caseType, caseNum);
            const query = buildCaseNumberQuery(caseType, caseNum, docketCourt);

            // Open web from the first call: the trusted-domain filter returned
            // generic landing pages for well-defined dockets, and the docket
            // anchor + strict evidence gates below already reject anything
            // that does not prove the exact case.
            const caseSearchBody: Record<string, unknown> = {
              model: "sonar-pro",
              messages: [
                {
                  role: "system",
                  content: buildCaseSystemPrompt(docketCourt),
                },
                { role: "user", content: query },
              ],
            };
            // extractDocket() requires a Hebrew case-type prefix, so for a bare
            // docket we build the anchor directly from the number/year pair.
            // Three-part lower-court dockets keep all segments (number,
            // month, year) so 1477-12-22 never collapses to 1477/12.
            const docketAnchor: DocketId | null = extractDocket(fullCaseRef) ?? parseDocketNumber(caseNum);
            const typedPadi = !!caseNumberMatch && docketCourt === "supreme" &&
              !!docketAnchor && !isThreePartDocket(docketAnchor) &&
              ![...pastedContract.rawInput.matchAll(typedPadiMarker)].length;
            const typedFiling = typedPadi && docketAnchor ? typedSupremeFilingYear(docketAnchor.year) : null;
            if (typedPadi) {
              typedPadiOutput = { target: { caseType, caseNumber: caseNum, filingYear: typedFiling, party1: "", party2: "" },
                evidence: { kind: "none" } };
            }
            const docketMatchIndices = (text: string): number[] => {
              if (!docketAnchor) return [];
              const re = new RegExp(docketPatternSource(docketAnchor, { yearAliases: true }), "g");
              return Array.from(text.normalize("NFKC").matchAll(re), (m) => m.index ?? 0);
            };
            const caseSearchRun = await perplexityWithFallback(
              PERPLEXITY_API_KEY,
              caseSearchBody,
              `case-number:${fullCaseRef}`,
              docketAnchor
                ? { docketAnchor, forceOpenWebFallback: true }
                : { forceOpenWebFallback: true },
            );
            const perplexityResp = caseSearchRun.resp!;
            console.log(`[case-law] tier=${caseSearchRun.tier} tier1_trusted=${caseSearchRun.tier1_trusted} tier2_fired=${caseSearchRun.tier2_fired} tier2_trusted=${caseSearchRun.tier2_trusted} docket_anchor_ok=${caseSearchRun.docket_anchor_ok} docket_anchor_via=${caseSearchRun.docket_anchor_via} dropped=${JSON.stringify(caseSearchRun.tier2_dropped_hosts)}`);

            if (perplexityResp.ok) {
              const pData = await perplexityResp.json();
              const pContent = pData.choices?.[0]?.message?.content || "";
              console.log(`[case-law] perplexity sources for ${fullCaseRef}:`, JSON.stringify({
                citations: pData.citations ?? null,
                search_results: pData.search_results ?? null,
                model: pData.model,
              }));
              console.log("Case law search result:", pContent);
              const jsonMatch = pContent.match(/\{[\s\S]*\}/);
              if (jsonMatch) {
                try {
                  let parsed = JSON.parse(jsonMatch[0]);
                  const proposedTypedParties = typedPadi
                    ? { party1: String(parsed.party1 || ""), party2: String(parsed.party2 || "") }
                    : null;

                  // ── Strict party-source agreement check (kills adjacent-case / cited-precedent contamination) ──
                  // The Perplexity snippet for a Supreme Court PDF often excerpts a paragraph
                  // *inside* the judgment that cites a different precedent — so the loose
                  // "party1 OR party2 anywhere in snippet" rule can accept parties from a
                  // cited neighbor instead of the actual caption. We require either:
                  //   (a) BOTH parties present in the anchored title+snippet  → "both", or
                  //   (b) one party adjacent (≤40 chars) to a caption marker
                  //       (נ׳ / נ' / נגד / העותרים / המשיבים / המערערים / המבקשים) → "caption_marker"
                  // Otherwise drop the parties and render explicit [חסר: שמות צדדים].
                  let partyMismatch = false;
                  let partyVerification: "both" | "caption_marker" | "insufficient_snippet" | "no_anchor" | "snippet_strict" | "n/a" = "n/a";
                  // Set when facts are proven only by an exact non-trusted snippet (Option B).
                  let snippetEvidenceUrl: string | null = null;
                  // Unverified parties the model named when no anchor existed;
                  // used only as a follow-up query hint, never rendered as-is.
                  let unanchoredCandidate: { party1: string; party2: string } | null = null;
                  let docketAnchored = false;
                  // Hoisted so the publication gate and the anchored-date
                  // fallback below can reuse the same anchored source set.
                  let anchoredResultsOuter: Array<Record<string, unknown>> = [];
                  let citationUrlsOuter: string[] = [];
                  let groundedFollowupEvidence: unknown = null;
                  if (docketAnchor) {
                    // Anchor against BOTH structured search_results AND raw citation URLs.
                    // Some sonar-pro responses populate only `citations` (no
                    // `search_results`), and previously that left the guard inert.
                    const searchResults: Array<Record<string, unknown>> = Array.isArray(pData.search_results)
                      ? pData.search_results : [];
                    const citationUrls: string[] = Array.isArray(pData.citations)
                      ? (pData.citations as unknown[]).filter((u): u is string => typeof u === "string")
                      : [];
                    // A result counts as anchored if (a) its URL references
                    // the docket via any encoded channel, OR (b) the URL is
                    // on a trusted legal host AND the title/snippet contains
                    // the literal docket. Branch (b) closes a blind spot for
                    // pre-electronic-era Supreme Court cases (filed before
                    // ~1995): nevo/takdin serve them via opaque slug URLs
                    // that never include "NUM/YY" in the path, so URL-only
                    // anchoring blanks the result even when the case page
                    // itself is correct.
                    const anchoredResults = searchResults.filter((r) => {
                      if (typeof r.url !== "string") return false;
                      if (urlContainsDocket(r.url, docketAnchor)) return true;
                      if (!isTrustedHost(r.url, TRUSTED_LEGAL)) return false;
                      return (
                        textContainsDocket(r.title, docketAnchor) ||
                        textContainsDocket(r.snippet, docketAnchor)
                      );
                    });
                    const anchoredCitationUrls = citationUrls.filter((u) =>
                      urlContainsDocket(u, docketAnchor),
                    );
                    docketAnchored = anchoredResults.length > 0 || anchoredCitationUrls.length > 0;
                    anchoredResultsOuter = anchoredResults;
                    citationUrlsOuter = citationUrls;


                    if (parsed.found && parsed.party1 && parsed.party2) {
                      const strictUrl = anchoredResults.length === 0
                        ? strictSnippetEvidence(searchResults, docketMatchIndices, String(parsed.party1), String(parsed.party2))
                        : null;
                      if (strictUrl) {
                        // Option B: exact docket + both parties together in one
                        // non-trusted snippet. Keep parties/date/court; source
                        // becomes אר״ש; never accept פ"ד from such a source.
                        snippetEvidenceUrl = strictUrl;
                        docketAnchored = true;
                        partyVerification = "snippet_strict";
                        parsed.isPublished = false;
                        parsed.padi_volume = "";
                        parsed.padi_part = "";
                        parsed.padi_page = "";
                        parsed.confidence = "low";
                        console.log(`[case-law] party_verification=snippet_strict for ${fullCaseRef} via ${strictUrl}`);
                      } else if (anchoredResults.length === 0) {
                        // No anchored snippet → we cannot ground the parties against
                        // the actual case page. Treat as a hard mismatch and drop
                        // every model-supplied fact that depends on the source set
                        // (parties, court, date, publication, database name).
                        partyVerification = "no_anchor";
                        partyMismatch = true;
                        unanchoredCandidate = { party1: String(parsed.party1), party2: String(parsed.party2) };
                        console.log(`[case-law] party_verification=no_anchor for ${fullCaseRef} — no search_result URL contains the docket (citations_anchored=${anchoredCitationUrls.length}). Dropping parties + date + court + isPublished + databaseName.`);
                        parsed.party1 = "";
                        parsed.party2 = "";
                        parsed.confidence = "low";
                        parsed.date = "";
                        parsed.court = "";
                        parsed.isPublished = false;
                        parsed.padi_volume = "";
                        parsed.padi_part = "";
                        parsed.padi_page = "";
                        parsed.databaseName = "";
                      } else {
                        const norm = (s: unknown) =>
                          (typeof s === "string" ? s : "").replace(/\s+/g, " ").trim();
                        const haystack = anchoredResults
                          .map((r) => `${norm(r.title)} ${norm(r.snippet)}`)
                          .join(" \u2014 ");
                        const p1 = norm(parsed.party1);
                        const p2 = norm(parsed.party2);
                        const p1Hit = p1.length >= 3 && haystack.includes(p1);
                        const p2Hit = p2.length >= 3 && haystack.includes(p2);

                        // Caption-marker proximity check: a party token within ~40 chars of a caption marker.
                        const CAPTION_MARKERS = ["נ׳", "נ'", "נגד", "העותרים", "המשיבים", "המערערים", "המבקשים"];
                        const nearMarker = (party: string): boolean => {
                          if (party.length < 3) return false;
                          const idx = haystack.indexOf(party);
                          if (idx < 0) return false;
                          const windowStart = Math.max(0, idx - 40);
                          const windowEnd = Math.min(haystack.length, idx + party.length + 40);
                          const win = haystack.slice(windowStart, windowEnd);
                          return CAPTION_MARKERS.some((m) => win.includes(m));
                        };

                        if (p1Hit && p2Hit) {
                          partyVerification = "both";
                        } else if (nearMarker(p1) || nearMarker(p2)) {
                          partyVerification = "caption_marker";
                        } else {
                          partyVerification = "insufficient_snippet";
                          partyMismatch = true;
                          console.log(`[case-law] party_verification=insufficient_snippet for ${fullCaseRef} — anchored snippet does not contain both parties nor caption-marker proximity. Dropping parties (will render [חסר: שמות צדדים]).`);
                          parsed.party1 = "";
                          parsed.party2 = "";
                          parsed.confidence = "low";
                        }
                      }
                    } else if (!docketAnchored) {
                      // No parties returned AND no anchored URL — log it so we can
                      // distinguish from clean "model said nothing" misses.
                      partyVerification = "no_anchor";
                    }
                  }
                  console.log(`[case-law] party_verification=${partyVerification} party_mismatch=${partyMismatch} docket_anchored=${docketAnchored} for ${fullCaseRef}`);

                  // ── Caption recovery from a docket-adjacent citation ──
                  // Other judgments citing this case spell its caption out in
                  // full ("בג\"ץ 5555/18 חסון נ' כנסת ישראל"), which is more
                  // reliable than the model's paraphrase ("הכנסת"). Only used
                  // when the caption sits immediately after our exact docket.
                  if (docketAnchor && anchoredResultsOuter.length > 0) {
                    const HEB = "\u0590-\u05FF";
                    const capRe = new RegExp(
                      `${docketPatternSource(docketAnchor)}\\s+([${HEB}][${HEB}"'\u05F3\u05F4\\s]{1,40}?)\\s+נ['\u05F3\u05F4]?\\s+([${HEB}][${HEB}"'\u05F3\u05F4\\s]{1,50}?)\\s*(?=[,.()]|פסק|פס['\u05F3]|$)`,
                    );
                    for (const r of anchoredResultsOuter) {
                      const txt = `${typeof r.title === "string" ? r.title : ""} ${typeof r.snippet === "string" ? r.snippet : ""}`;
                      const cm = txt.match(capRe);
                      if (!cm) continue;
                      const cap1 = cm[1].trim();
                      const cap2 = cm[2].trim();
                      if (cap1.length < 2 || cap2.length < 2) continue;
                      if (cap1 !== parsed.party1 || cap2 !== parsed.party2) {
                        console.log(`[case-law] caption_recovered from source: "${cap1}" נ' "${cap2}" (model had "${parsed.party1 ?? ""}" נ' "${parsed.party2 ?? ""}")`);
                      }
                      parsed.party1 = cap1;
                      parsed.party2 = cap2;
                      partyMismatch = false;
                      partyVerification = "both";
                      break;
                    }
                  }


                  // ── Old-docket retry for pre-electronic-era Supreme Court cases ──
                  // When the standard search couldn't anchor the docket (parties were
                  // dropped), try once more with a stronger query and broader trusted
                  // mirrors (versa.cardozo, he.wikipedia, padi.gov.il). Only fires for
                  // years < 1995 to keep modern-case protection intact.
                  if (!docketAnchored && docketAnchor && !isThreePartDocket(docketAnchor)) {
                    const yNum = parseInt(docketAnchor.year.length === 2
                      ? (parseInt(docketAnchor.year, 10) < 70 ? `20${docketAnchor.year}` : `19${docketAnchor.year}`)
                      : docketAnchor.year, 10);
                    if (Number.isFinite(yNum) && yNum < 1995) {
                      console.log(`[case-law] firing old-docket retry for ${fullCaseRef} (year=${yNum})`);
                      const retryParsed = await retryOldSupremeDocket(
                        PERPLEXITY_API_KEY,
                        caseType,
                        caseNum,
                        String(yNum),
                      );
                      if (retryParsed) {
                        parsed = retryParsed;
                        partyMismatch = false;
                        partyVerification = "both";
                        docketAnchored = true;
                      }
                    }
                  }

                  // ── Party-name follow-up (at most once) ──
                  // Parties are confirmed for the exact docket but the date or
                  // source is missing: search once more with the case number +
                  // parties. Same anchoring rules; only empty fields are filled.
                  if (docketAnchor && shouldRunPartyFollowup({ docketAnchored, partyVerification, parsed, alreadyRan: false })) {
                    try {
                      const fuRun = await perplexityWithFallback(
                        PERPLEXITY_API_KEY,
                        {
                          ...caseSearchBody,
                          messages: [
                            (caseSearchBody.messages as unknown[])[0],
                            { role: "user", content: buildPartyFollowupQuery(caseType, caseNum, String(parsed.party1), String(parsed.party2), docketCourt) },
                          ],
                        },
                        `case-followup:${fullCaseRef}`,
                        { docketAnchor, forceOpenWebFallback: true },
                      );
                      if (fuRun.resp?.ok) {
                        const fu = await fuRun.resp.json();
                        if (typedPadi) groundedFollowupEvidence = fu;
                        const fuResults: Array<Record<string, unknown>> = Array.isArray(fu.search_results) ? fu.search_results : [];
                        const fuAnchored = fuResults.filter((r) => typeof r.url === "string" && (
                          urlContainsDocket(r.url, docketAnchor) ||
                          (isTrustedHost(r.url, TRUSTED_LEGAL) && (textContainsDocket(r.title, docketAnchor) || textContainsDocket(r.snippet, docketAnchor)))
                        ));
                        const fuSnippetUrl = fuAnchored.length === 0
                          ? strictSnippetEvidence(fuResults, docketMatchIndices, String(parsed.party1), String(parsed.party2))
                          : null;
                        const fuJson = String(fu.choices?.[0]?.message?.content ?? "").match(/\{[\s\S]*\}/);
                        if ((fuAnchored.length > 0 || fuSnippetUrl) && fuJson) {
                          const extra = JSON.parse(fuJson[0]);
                          if (extra && extra.found !== false) {
                            const filled = mergeFollowupFields(parsed, extra, docketCourt);
                            anchoredResultsOuter = anchoredResultsOuter.concat(fuAnchored);
                            if (fuSnippetUrl && fuAnchored.length === 0 && filled.length) snippetEvidenceUrl = fuSnippetUrl;
                            console.log(`[case-law] party_followup filled=${JSON.stringify(filled)} anchored=${fuAnchored.length} snippet_evidence=${fuSnippetUrl ?? "none"}`);
                          }
                        } else {
                          console.log(`[case-law] party_followup no anchored evidence for ${fullCaseRef}`);
                        }
                      }
                    } catch (e) {
                      console.log(`[case-law] party_followup failed: ${e instanceof Error ? e.message : String(e)}`);
                    }
                  }

                  // ── Unanchored party follow-up (at most once) ──
                  // First pass named parties but nothing proved them. Search
                  // once with docket + those parties; accept ONLY if one result
                  // holds the exact docket and both parties (Option B). Source
                  // stays אר״ש; פ"ד is never taken from this path.
                  if (docketAnchor && !docketAnchored && shouldRunUnanchoredFollowup(unanchoredCandidate)) {
                    const cand = unanchoredCandidate!;
                    try {
                      const fuRun = await perplexityWithFallback(
                        PERPLEXITY_API_KEY,
                        {
                          ...caseSearchBody,
                          messages: [
                            (caseSearchBody.messages as unknown[])[0],
                            { role: "user", content: buildPartyFollowupQuery(caseType, caseNum, cand.party1, cand.party2, docketCourt) },
                          ],
                        },
                        `case-unanchored-followup:${fullCaseRef}`,
                        { docketAnchor, forceOpenWebFallback: true },
                      );
                      if (fuRun.resp?.ok) {
                        const fu = await fuRun.resp.json();
                        if (typedPadi) groundedFollowupEvidence = fu;
                        const fuResults: Array<Record<string, unknown>> = Array.isArray(fu.search_results) ? fu.search_results : [];
                        const proofUrl = strictSnippetEvidence(fuResults, docketMatchIndices, cand.party1, cand.party2);
                        const fuJson = String(fu.choices?.[0]?.message?.content ?? "").match(/\{[\s\S]*\}/);
                        if (proofUrl) {
                          parsed.found = true;
                          parsed.party1 = cand.party1;
                          parsed.party2 = cand.party2;
                          parsed.confidence = "low";
                          if (fuJson) {
                            try {
                              const extra = JSON.parse(fuJson[0]);
                              if (extra && extra.found !== false) {
                                extra.isPublished = false;
                                mergeFollowupFields(parsed, extra, docketCourt);
                              }
                            } catch { /* ignore malformed JSON */ }
                          }
                          parsed.isPublished = false;
                          parsed.padi_volume = ""; parsed.padi_part = ""; parsed.padi_page = "";
                          snippetEvidenceUrl = proofUrl;
                          docketAnchored = true;
                          partyMismatch = false;
                          partyVerification = "snippet_strict";
                          console.log(`[case-law] unanchored_followup proved parties for ${fullCaseRef} via ${proofUrl}`);
                        } else {
                          console.log(`[case-law] unanchored_followup no proof for ${fullCaseRef}`);
                        }
                      }
                    } catch (e) {
                      console.log(`[case-law] unanchored_followup failed: ${e instanceof Error ? e.message : String(e)}`);
                    }
                  }



                  // Only explicitly typed, two-part Supreme dockets take this route.
                  // Filing-century resolution is for verification, not retry eligibility
                  // or the user-visible docket. Never use it as a decision date.
                  const typedTarget = (): TypedPadiTarget => ({
                    caseType, caseNumber: caseNum, filingYear: typedFiling,
                    party1: String(parsed.party1 || proposedTypedParties?.party1 || ""),
                    party2: String(parsed.party2 || proposedTypedParties?.party2 || ""),
                  });
                  let typedEvidence: TypedPadiEvidence = { kind: "none" };
                  const typedPublicationCompatible = (publication: { padi_volume: string; year: string }): boolean => {
                    if (typedFiling === null) return false;
                    const decision = Number(publication.year);
                    const range = PADI_VOLUME_YEAR_RANGES[publication.padi_volume];
                    return decision >= typedFiling && decision <= new Date().getUTCFullYear() &&
                      (!range || decision >= range[0] && decision <= range[1]) &&
                      !padiVolumeDocketConflict(publication.padi_volume, docketAnchor?.year, typedFiling);
                  };
                  // A trusted source quoting this exact docket, both parties and
                  // its פ"ד as one citation supplies all three together, so a
                  // weaker caption from another site cannot block the reporter
                  // proof. Caption ambiguity alone still uses exact matching.
                  let competingPages = false;
                  const adoptTypedCitation = (payloads: unknown[]): boolean => {
                    const guardPages = typeof Deno === "undefined" || Deno.env.get("CITATION_PADI_PAGE_CONFLICT") !== "off";
                    const target = { caseType, caseNumber: caseNum, filingYear: typedFiling };
                    // Party-search results can expose a second opening page, never supply
                    // the publication itself. Scan only trusted complete citation units.
                    const observed = guardPages && groundedFollowupEvidence
                      ? [...payloads, groundedFollowupEvidence] : payloads;
                    const checked = findTypedPadiCitation(target, observed, guardPages ? typedPublicationCompatible : undefined);
                    if (checked.kind === "conflict" && checked.competingPages) {
                      competingPages = true;
                      return false;
                    }
                    const bound = observed === payloads ? checked : findTypedPadiCitation(target, payloads);
                    if (bound.kind !== "verified" || !typedPublicationCompatible(bound.publication)) return false;
                    if (bound.party1 !== parsed.party1 || bound.party2 !== parsed.party2) {
                      console.log(`[case-law] typed_citation_bound parties from trusted citation: "${bound.party1}" נ' "${bound.party2}" (had "${parsed.party1 ?? ""}" נ' "${parsed.party2 ?? ""}")`);
                    }
                    parsed.party1 = bound.party1;
                    parsed.party2 = bound.party2;
                    return true;
                  };
                  const applyTypedEvidence = () => {
                    // Never resolve a page conflict solely by selecting a party spelling.
                    if (competingPages) typedEvidence = { kind: "conflict" };
                    if (typedEvidence.kind === "verified" && typedFiling !== null) {
                      const { publication, date } = typedEvidence;
                      if (typedPublicationCompatible(publication)) {
                        const { party1, party2 } = typedTarget();
                        Object.assign(parsed, publication, { party1, party2, isPublished: true, date: date ?? "", confidence: "high" });
                        partyMismatch = false;
                        return;
                      }
                    }
                    const claimed = parsed.isPublished || parsed.padi_volume;
                    if (claimed) dropPublication(parsed, "typed decision has no compatible, exact reporter proof");
                    if (claimed || typedEvidence.kind === "conflict") parsed.confidence = "low";
                    if (typedEvidence.kind === "conflict") {
                      parsed.date = "";
                      parsed.year = "";
                    }
                  };
                  if (typedPadi && parsed.found) {
                    adoptTypedCitation([pData]);
                    typedEvidence = findTypedPadiEvidence(typedTarget(), pData);
                    applyTypedEvidence();
                  } else if (typedPadi && parsed.isPublished) {
                    dropPublication(parsed, "typed decision lacks a verified caption");
                    parsed.confidence = "low";
                  }

                  // ── First-pass publication gate ──
                  // The SECOND-pass path below already validates an פ"ד override
                  // (known volume + year fit + docket in a citation URL), but a
                  // first-pass `isPublished:true` used to bypass all of it — which
                  // is how בג"ץ 5555/18 acquired a fabricated "פ"ד נד(1) 1".
                  if (!typedPadi && parsed.found && parsed.isPublished && parsed.padi_volume) {
                    const vol = String(parsed.padi_volume).trim();
                    const conflict = padiVolumeDocketConflict(vol, docketAnchor?.year);
                    if (conflict) {
                      dropPublication(parsed, `first_pass ${fullCaseRef}: ${conflict}`);
                      parsed.confidence = "low";
                    } else if (docketAnchor) {
                      // The volume must be corroborated by a trusted source that
                      // actually mentions this docket alongside "פ"ד".
                      const padiCorroborated = anchoredResultsOuter.some((r) => {
                        const txt = `${typeof r.title === "string" ? r.title : ""} ${typeof r.snippet === "string" ? r.snippet : ""}`;
                        return /פ["״]ד|פד["״]י/.test(txt);
                      }) || citationUrlsOuter.some((u) => /PediVerdicts/i.test(u));
                      if (!padiCorroborated) {
                        dropPublication(parsed, `first_pass ${fullCaseRef}: volume ${vol} not corroborated by any docket-anchored trusted source`);
                        parsed.confidence = "low";
                      }
                    }
                  }

                  // ── Secondary verification: if Perplexity says not published, double-check with a focused query ──

                  // פ"ד exists only for the Supreme Court — never verify it for lower courts.
                  if (parsed.found && !parsed.isPublished && !isLowerCourt(docketCourt) &&
                      (!typedPadi || typedEvidence.kind !== "conflict")) {
                    console.log(`[case-law] First search says unpublished for ${fullCaseRef}, running verification search...`);
                    try {
                      const verifyResp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
                        method: "POST",
                        headers: {
                          Authorization: `Bearer ${PERPLEXITY_API_KEY}`,
                          "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                          model: "sonar-pro",
                          search_domain_filter: PADI_EVIDENCE_DOMAINS,
                          messages: [
                            {
                              role: "system",
                              content: `בדוק האם פסק דין ישראלי פורסם בפד"י (פסקי דין), באמצעות מאגר משפטי מהימן או פרסום רשמי של הממשלה או הכנסת הכולל אזכור מלא עם סוג ההליך, המספר, הצדדים, כרך, חלק, עמוד ושנה באותו מקטע. החזר JSON בלבד:
{"isPublished":true/false,"padi_volume":"כרך","padi_part":"חלק","padi_page":"עמוד ראשון"}
אם לא מצאת ציון פד"י, החזר {"isPublished":false}`,
                            },
                            {
                              role: "user",
                              content: `האם ${fullCaseRef} פורסם בפד"י (פסקי דין)? חפש "${caseNum} פ"ד" או "${fullCaseRef} פ"ד כרך". ציין כרך, חלק ועמוד ראשון.`,
                            },
                          ],
                        }),
                      }, { stage: "case_publication_check" });
                      if (verifyResp.ok) {
                        const vData = await verifyResp.json();
                        if (typedPadi) {
                          typedEvidence = adoptTypedCitation([pData, vData])
                            ? [pData, vData].reduce<TypedPadiEvidence>(
                              (acc, data) => mergeTypedPadiEvidence(acc, findTypedPadiEvidence(typedTarget(), data)), { kind: "none" })
                            : mergeTypedPadiEvidence(typedEvidence, findTypedPadiEvidence(typedTarget(), vData));
                          applyTypedEvidence();
                        } else {
                          const decisionYear = String(parsed.year || "").trim()
                            || (String(parsed.date || "").match(/(\d{4})/)?.[1] ?? "");
                          const proof = verifiedPadiPublication({ caseType, caseNumber: caseNum,
                            party1: String(parsed.party1 || ""), party2: String(parsed.party2 || ""), decisionYear }, vData);
                          const range = proof ? PADI_VOLUME_YEAR_RANGES[proof.padi_volume] : null;
                          const yearOk = !range || (Number(decisionYear) >= range[0] && Number(decisionYear) <= range[1]);
                          if (proof && yearOk && !padiVolumeDocketConflict(proof.padi_volume, docketAnchor?.year)) {
                            // All fields come from the same grounded citation. Never carry over a stale part/page.
                            parsed.isPublished = true;
                            parsed.padi_volume = proof.padi_volume;
                            parsed.padi_part = proof.padi_part;
                            parsed.padi_page = proof.padi_page;
                            parsed.confidence = "high";
                          }
                        }

                      }
                    } catch (verifyErr) {
                      console.error("[case-law] Verification search error:", verifyErr);
                    }
                  }

                  // Reconcile decision date/year for published cases (Rule 18).
                  // First-pass `date`/`year` is often the volume's print year or fabricated.
                  // Typed publication already contains its own decision year (and perhaps
                  // day/month). Neither generated output nor a different same-docket page
                  // may overwrite that immutable bundle.
                  if (!typedPadi) await reconcilePublishedDate(PERPLEXITY_API_KEY, caseType, caseNum, parsed);

                  // ── Own-case page date (authoritative) ──
                  // A trusted result whose URL or TITLE identifies *this* docket
                  // is the judgment's own page, and its `date` is the decision
                  // date (the court PDF for בג"ץ 5555/18 reports 2021-07-08).
                  // It outranks the model's date, which is routinely lifted from
                  // a neighbouring judgment in the same result set.
                  if (docketAnchor && anchoredResultsOuter.length > 0 &&
                      (!typedPadi || !parsed.isPublished && typedEvidence.kind !== "conflict")) {
                    const ownCase = anchoredResultsOuter.filter((r) =>
                      typeof r.url === "string"
                      && isTrustedHost(r.url, TRUSTED_LEGAL)
                      && (urlContainsDocket(r.url, docketAnchor) || textContainsDocket(r.title, docketAnchor)),
                    );
                    const filed = typedPadi ? typedFiling : docketFilingYear(docketAnchor.year);
                    for (const r of ownCase) {
                      const m = (typeof r.date === "string" ? r.date.trim() : "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
                      if (!m) continue;
                      const y = parseInt(m[1], 10);
                      // A judgment cannot predate its own docket.
                      if (filed !== null && (y < filed || y > filed + 25)) continue;
                      const own = `${parseInt(m[3], 10)}.${parseInt(m[2], 10)}.${m[1]}`;
                      if (own !== parsed.date) {
                        console.log(`[case-law] own_case_date=${own} overrides model date="${parsed.date ?? ""}" (source ${r.url})`);
                      }
                      parsed.date = own;
                      parsed.year = m[1];
                      break;
                    }
                  }

                  // ── Role words are not party names ──
                  // "העותרים" / "המשיבים" and friends are procedural roles the
                  // model falls back to when it cannot read the caption; they
                  // must render as [חסר: שמות צדדים], never as a party.
                  // Anonymized names (פלוני/אלמוני) are real party names, not roles.
                  const p1Role = isRoleWordParty(parsed.party1);
                  const p2Role = isRoleWordParty(parsed.party2);
                  if (p1Role || p2Role) {
                    console.log(`[case-law] role_word_parties_dropped party1="${parsed.party1}" party2="${parsed.party2}"`);
                    parsed.party1 = "";
                    parsed.party2 = "";
                    partyMismatch = true;
                    parsed.confidence = "low";
                  }


                  if (typedPadi) {
                    if (parsed.isPublished && (p1Role || p2Role)) {
                      dropPublication(parsed, "typed decision lacks a usable party caption");
                      parsed.date = "";
                      parsed.year = "";
                    }
                    typedPadiOutput = {
                      target: typedTarget(),
                      evidence: typedEvidence.kind === "conflict" || parsed.isPublished
                        ? typedEvidence : { kind: "none" },
                    };
                  }

                  // Normalize databaseName from Perplexity citation URLs (lite.takdin → תקדין,
                  // supremedecisions.court.gov.il → אר״ש, etc). Overrides free-form strings.
                  if (!parsed.isPublished && !(docketCourt === "district_historic" && isPrintedDistrictRef(parsed.databaseName))) {
                    const normalized = normalizeDatabaseName(pData.citations, parsed.databaseName);
                    if (normalized) parsed.databaseName = normalized;
                  }
                  // Option B: facts proven only by an exact non-trusted snippet
                  // carry the אר״ש source label, never a database name.
                  if (snippetEvidenceUrl && !parsed.isPublished) {
                    parsed.databaseName = SNIPPET_EVIDENCE_DB_NAME;
                  }



                  // Validate data quality: reject bogus results with empty/placeholder fields
                  const hasValidDate = parsed.date && !/^0+\.0+\.0+$/.test(parsed.date) && parsed.date.trim() !== "";
                  const hasValidParties = parsed.party1 && parsed.party1.trim() !== "" && parsed.party2 && parsed.party2.trim() !== "";
                  const hasValidPublication = (parsed.isPublished && parsed.padi_volume && parsed.padi_volume.trim() !== "") || (!parsed.isPublished && parsed.databaseName && parsed.databaseName.trim() !== "");
                  // Treat anchor-verified-but-parties-dropped as usable so we render [חסר: שמות צדדים]
                  // rather than silently hiding the citation behind a wrong fallback.
                  const dataIsUsable = parsed.found && (hasValidParties || partyMismatch) && (hasValidDate || hasValidPublication);
                  
                  if (typedEvidence.kind === "conflict") {
                    caseLawHint = `\n\n══ חיפוש פסק דין ══\nנמצאו פרטי הכרעה סותרים לאותו תיק ${fullCaseRef}. הסבר שאין אזכור מאומת. אל תבחר אחת מההכרעות ואל תציג אזכור משולב.\n══`;
                  } else if (dataIsUsable) {
                    // For a bare docket (no prefix in the user's input) the case-type
                    // comes from the search — but the DOCKET NUMBER always stays the
                    // one the user asked for.
                    const resolvedCaseType = caseType
                      || (typeof parsed.caseType === "string" && CASE_TYPE_PREFIX_RE.test(parsed.caseType.trim())
                        ? parsed.caseType.trim()
                        : "");
                    const displayRef = `${resolvedCaseType} ${caseNum}`.trim();
                    if (!caseType) {
                      console.log(`[case-law] bare_docket_case_type_resolved=${resolvedCaseType || 'none'} for ${caseNum}`);
                    }
                    let details = `\n\n══ נתוני פסק דין שנמצאו בחיפוש ══\n`;
                    details += `תיק: ${displayRef}\n`;
                    if (!resolvedCaseType) details += `סוג הליך: [חסר: סוג הליך]\n`;
                    details += `⚠️ מספר התיק חייב להישאר ${caseNum} בדיוק. אסור להחליף למספר תיק אחר.\n`;

                    if (hasValidParties) {
                      details += `צדדים: **${parsed.party1}** נ' **${parsed.party2}**\n`;
                    } else if (partyMismatch) {
                      details += `צדדים: [חסר: שמות צדדים]\n`;
                    }
                    if (parsed.court) details += `בית משפט: ${parsed.court}\n`;
                    if (parsed.isPublished && parsed.padi_volume && parsed.padi_volume.trim() !== "") {
                      caseLawOverrideLabel = "פסיקה (דפוס)";
                      const part = parsed.padi_part ? `(${parsed.padi_part})` : "";
                      details += `פרסום: פ"ד ${parsed.padi_volume}${part} ${parsed.padi_page || ""}\n`;
                    }
                    if (!parsed.isPublished && parsed.databaseName && parsed.databaseName.trim() !== "") {
                      caseLawOverrideLabel = "פסיקה (מאגר)";
                      details += `מאגר: ${parsed.databaseName}\n`;
                      // Add uncertainty note for low-confidence database classifications
                      if (parsed.confidence === "low") {
                        details += `⚠️ הערה: לא ניתן לאמת בוודאות אם פסק הדין פורסם בפ"ד. מוצג כפסיקה ממאגר. אם ידוע לך שפורסם בפ"ד, נא לציין כרך וחלק.\n`;
                      }
                    }
                    if (hasValidDate) {
                      details += `תאריך: ${parsed.date}\n`;
                    } else if (!typedPadi || !parsed.isPublished) {
                      details += `תאריך: [חסר: תאריך] — לא אומת תאריך מתן פסק הדין. כתוב [חסר: תאריך] ואל תסיק שנה מכרך פ"ד או מכל מקור אחר.\n`;
                    }
                    if (parsed.year && parsed.year.trim() !== "") details += `שנה: ${parsed.year}\n`;
                    if (caseLawOverrideLabel === "פסיקה (דפוס)") {
                      details += `══ נמצא פרסום בפ"ד, לכן חובה לעצב את האזכור כפסיקה (דפוס) לפי כלל 18. אין לציין מאגר או תאריך בסוגריים במקום פ"ד. ══`;
                    } else {
                      details += `══ השתמש בנתונים אלו לעיצוב האזכור. אם הנתונים חלקיים, סמן [חסר:...] לשדות החסרים. ══`;
                    }
                    console.log(`[case-law] overrideLabel=${caseLawOverrideLabel ?? 'none'}, confidence=${parsed.confidence ?? 'unknown'}`);
                    caseLawHint = details;
                  } else {
                    console.log(`[case-law] Data unusable for ${fullCaseRef}: found=${parsed.found}, validParties=${hasValidParties}, validDate=${hasValidDate}, validPub=${hasValidPublication}`);
                    caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא נמצאו נתונים מאומתים עבור ${fullCaseRef}.\nחובה להשתמש ב-[חסר:...] עבור כל שדה שאינו ידוע (צדדים, תאריך, בית משפט, פרסום/מאגר).\nאל תמציא שמות צדדים, תאריכים, או פרטי פרסום.\n══`;
                  }
                } catch (e) {
                  console.error("Failed to parse case law search JSON:", e);
                  caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא נמצאו נתונים מאומתים עבור ${fullCaseRef}.\nחובה להשתמש ב-[חסר:...] עבור כל שדה שאינו ידוע (צדדים, תאריך, בית משפט, פרסום/מאגר).\nאל תמציא שמות צדדים, תאריכים, או פרטי פרסום.\n══`;
                }
              } else {
                console.log(`[case-law] No JSON found in Perplexity response for ${fullCaseRef}`);
                caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא נמצאו נתונים מאומתים עבור ${fullCaseRef}.\nחובה להשתמש ב-[חסר:...] עבור כל שדה שאינו ידוע (צדדים, תאריך, בית משפט, פרסום/מאגר).\nאל תמציא שמות צדדים, תאריכים, או פרטי פרסום.\n══`;
              }
            } else {
              console.error("Perplexity search failed:", perplexityResp.status);
              caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא נמצאו נתונים מאומתים עבור ${fullCaseRef}.\nחובה להשתמש ב-[חסר:...] עבור כל שדה שאינו ידוע.\n══`;
            }

          // ── Branch B: Search by party names (multi-result) ──
          } else if (partyMatch) {
            const rawParty1 = partyMatch[1].trim();
            const party2 = partyMatch[2].trim();

            // Strip a leading BIU procedure prefix from party1 (e.g. סע"ש, ת"א).
            // Keep the prefix as the user-supplied caseType for filtering and search focus.
            const normalizeQuotes = (s: string) => s.replace(/[״"]/g, '"').replace(/[׳']/g, "'");
            let userCaseTypeNorm: string | null = null;
            let party1 = rawParty1;
            const leadingPrefixMatch = rawParty1.match(new RegExp("^(" + CASE_TYPE_PREFIX_RE.source + ")\\s+(.+)$"));
            if (leadingPrefixMatch) {
              userCaseTypeNorm = normalizeQuotes(leadingPrefixMatch[1]);
              party1 = leadingPrefixMatch[2].trim();
            } else if (partyMatch?.index !== undefined) {
              // Fallback: prefix sitting just before the parties in the cleaned text.
              const window = cleanedForParty.slice(Math.max(0, partyMatch.index - 20), partyMatch.index);
              const localPrefix = window.match(new RegExp(CASE_TYPE_PREFIX_RE.source + "\\s*$"));
              if (localPrefix) userCaseTypeNorm = normalizeQuotes(localPrefix[0]);
            }

            const searchQuery = userCaseTypeNorm
              ? `${userCaseTypeNorm} ${party1} נגד ${party2}`
              : `${party1} נגד ${party2}`;
            console.log(`[case-law] Party-name search: "${searchQuery}" (rawParty1="${rawParty1}", party1="${party1}", party2="${party2}", caseType=${userCaseTypeNorm ?? 'none'})`);

            const partySearchBody: Record<string, unknown> = {
              model: "sonar-pro",
              search_domain_filter: ["nevo.co.il", "court.gov.il", "supreme.court.gov.il", "takdin.co.il", "lite.takdin.co.il", "psakdin.co.il"],
              messages: [
                {
                  role: "system",
                  content: `אתה עוזר מחקר משפטי ישראלי. מצא את כל פסקי הדין הרלוונטיים בין הצדדים שניתנו.
טיפ חיפוש: ב-https://lite.takdin.co.il/search-results מופיעים בעמוד אחד שמות הצדדים ומספר התיק — חפש שם כדי לאתר את הצדדים והדוקט.
חשוב: בערכי המחרוזות בתוך ה-JSON, השתמש אך ורק בגרשיים עבריים (״ U+05F4) או בגרש (׳ U+05F3) במקום במירכאות כפולות (") — למשל "פד״י" במקום "פד"י", "פ״ד" במקום "פ"ד", "ע״א" במקום "ע"א". מירכאות כפולות בתוך ערך מחרוזת ישברו את ה-JSON.
כללים:
- מקסימום 5 תוצאות, ממוינות מהחדש לישן
- שמות צדדים: שם משפחה בלבד לאנשים פרטיים, שם מלא לתאגידים. ללא תארים.
- כלול את כל סוגי ההליכים (ערעור, בקשת רשות ערעור, משפט ראשוני וכו')
- שדה "caseType" חייב להכיל את הקיצור הרשמי של סוג ההליך לפי כללי האזכור האחיד (למשל: סע״ש, ע״א, ת״א, בג״ץ, רע״א, עת״מ, תמ״ש, תפ״ח, ת״פ). אסור להחזיר תיאור מילולי כמו "תביעה" או "תביעה פלילית".
- חובה לכבד את סדר הצדדים שהמשתמש כתב. אם פסק הדין הרשמי הפוך, אל תחזיר אותו אלא אם זה אכן הפסק שהמשתמש מבקש.
- חובה למלא את שדות party1 ו-party2 לכל תוצאה. אם לא הצלחת לאמת שמות צדדים, אל תחזיר את התוצאה.
- אם נתון תאריך מלא (DD.MM.YYYY) לא נמצא במקור — השאר את date ריק. אל תמציא תאריך.
- ⚠️ קריטי לגבי פרסום בפ"ד: סמן isPublished=true ומלא padi_volume/padi_part/padi_page/year אך ורק אם ראית את הציון "פ"ד <כרך> <עמוד>" יחד עם מספר התיק המדויק במקור מהימן (nevo.co.il, supreme.court.gov.il, court.gov.il, psakdin.co.il). אסור להסיק כרך/עמוד/שנה מתוצאות takdin/lite.takdin — שם המידע מעורבב בין תיקים סמוכים. אם אינך בטוח, החזר isPublished=false ו-padi_volume/padi_part/padi_page/year ריקים.
- חובה לכלול source_url לכל תוצאה — הקישור המדויק שממנו לקחת את שמות הצדדים והדוקט. ללא source_url התוצאה תיפסל.
- אם לא נמצאו תוצאות, החזר {"results":[]}`,
                },
                {
                  role: "user",
                  content: userCaseTypeNorm
                    ? `מצא את פסק הדין הישראלי מסוג ${userCaseTypeNorm} שבו ${party1} הוא צד א׳ ו-${party2} הוא צד ב׳. כלול את מספר התיק המלא, בית המשפט, תאריך פסק הדין המדויק (DD.MM.YYYY) ושם המאגר (תקדין/נבו/פדאור). חפש קודם ב-lite.takdin.co.il.`
                    : `מצא את כל פסקי הדין הישראליים בין ${party1} ל${party2}. כלול ערעורים, בקשות רשות ערעור, ודיונים נוספים בין הצדדים. בדוק גם פרסום בפ״ד.`,
                },
              ],
              response_format: {
                type: "json_schema",
                json_schema: {
                  schema: {
                    type: "object",
                    properties: {
                      results: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            found: { type: "boolean" },
                            caseType: { type: "string" },
                            caseNumber: { type: "string" },
                            party1: { type: "string" },
                            party2: { type: "string" },
                            date: { type: "string" },
                            court: { type: "string" },
                            isPublished: { type: "boolean" },
                            padi_volume: { type: "string" },
                            padi_part: { type: "string" },
                            padi_page: { type: "string" },
                            databaseName: { type: "string" },
                            year: { type: "string" },
                            source_url: { type: "string" },
                          },
                        },
                      },
                    },
                    required: ["results"],
                  },
                },
              },
            };
            const partySearchRun = await perplexityWithFallback(
              PERPLEXITY_API_KEY,
              partySearchBody,
              `party:${searchQuery}`,
            );
            const partySearchResp = partySearchRun.resp!;
            console.log(`[case-law] party tier=${partySearchRun.tier} tier1_trusted=${partySearchRun.tier1_trusted} tier2_fired=${partySearchRun.tier2_fired} tier2_trusted=${partySearchRun.tier2_trusted} dropped=${JSON.stringify(partySearchRun.tier2_dropped_hosts)}`);

            if (partySearchResp.ok) {
              const psData = await partySearchResp.json();
              const psContent = psData.choices?.[0]?.message?.content || "";
              console.log("[case-law] party-search sources:", JSON.stringify({
                citations: psData.citations ?? null,
                search_results: psData.search_results ?? null,
                model: psData.model,
              }));
              console.log("[case-law] Party search result:", psContent);

              const psJsonMatch = psContent.match(/\{[\s\S]*\}/);
              if (psJsonMatch) {
                const rawJson = psJsonMatch[0];
                // Repair: replace unescaped ASCII " sitting between Hebrew letters
                // (e.g. פ"ד, פד"י, ס"ח, ת"א, ע"א) with Hebrew gershayim ״ (U+05F4).
                // These are never JSON delimiters in our domain.
                const repairedJson = rawJson.replace(/([\u0590-\u05FF])"([\u0590-\u05FF])/g, "$1\u05F4$2");
                let psParsed: Record<string, unknown> | null = null;
                try {
                  psParsed = JSON.parse(repairedJson);
                } catch (e1) {
                  console.warn("[case-law] First parse attempt failed, trying raw:", e1);
                  try {
                    psParsed = JSON.parse(rawJson);
                  } catch (e2) {
                    console.error("[case-law] Failed to parse party search JSON:", e2);
                    caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא הצלחתי לחפש פסקי דין בין ${party1} ל${party2}.\nבקש מהמשתמש לספק מספר תיק מדויק.\n══`;
                  }
                }
                if (psParsed) {
                  try {
                  const rawResults = Array.isArray(psParsed.results) ? psParsed.results.filter((r: Record<string, unknown>) => r.found) : [];

                  // ── Relevance filter: drop hallucinated results that share only a surname ──
                  const STOPWORDS = new Set(["נ", "נגד", "של", "את", "עם", "על", "בין", "מדינת", "מדינה", "ה"]);
                  const tokenize = (s: string): string[] =>
                    s.split(/[\s,'"״׳\-־.()]+/u)
                      .map((t) => t.trim())
                      .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
                  const userP1Tokens = tokenize(party1);
                  const userP2Tokens = tokenize(party2);
                  const hasOverlap = (resultParty: string, tokens: string[]) =>
                    tokens.length === 0 || tokens.some((t) => resultParty.includes(t));

                  // Detect user-typed caseType prefix from the outer scope (already
                  // stripped from rawParty1 above, or detected via 20-char window).
                  // Already declared at outer scope: `userCaseTypeNorm`, `normalizeQuotes`.

                  const isRelevantPartyResult = (r: Record<string, unknown>): boolean => {
                    const rp1 = String(r.party1 || "");
                    const rp2 = String(r.party2 || "");
                    const rType = normalizeQuotes(String(r.caseType || ""));
                    const rNum = String(r.caseNumber || "").trim();
                    const hasParties = rp1.length > 0 && rp2.length > 0;

                    // Strong match: result's caseType matches user's prefix AND has a docket.
                    // This rescues correct results where Perplexity dropped party fields.
                    const caseTypeMatchesUser = !!userCaseTypeNorm && rType === userCaseTypeNorm;
                    const hasDocket = /\d/.test(rNum);

                    if (hasParties) {
                      // Order-preserving: result.p1 ⊇ user.p1 AND result.p2 ⊇ user.p2
                      const sameOrder = hasOverlap(rp1, userP1Tokens) && hasOverlap(rp2, userP2Tokens);
                      if (!sameOrder) {
                        // Allow if caseType+docket strongly match user's request despite reversed parties
                        if (caseTypeMatchesUser && hasDocket) {
                          console.log(`[case-law] Keeping reversed-parties result on caseType+docket match: ${rType} ${rNum}`);
                        } else {
                          console.log(`[case-law] Dropping irrelevant result: "${rp1}" נ' "${rp2}" (user typed: "${party1}" / "${party2}")`);
                          return false;
                        }
                      }
                    } else {
                      // Empty parties — keep only if caseType+docket strongly match user's request.
                      if (!(caseTypeMatchesUser && hasDocket)) {
                        console.log(`[case-law] Dropping empty-parties result without strong caseType match: caseType=${rType}, num=${rNum}`);
                        return false;
                      }
                      console.log(`[case-law] Accepting empty-parties result on caseType+docket match: ${rType} ${rNum}`);
                    }

                    // If user supplied a caseType prefix, drop results from a different known prefix
                    if (userCaseTypeNorm) {
                      const rTypeIsKnownPrefix = CASE_TYPE_PREFIXES.some(
                        (p) => normalizeQuotes(p) === rType,
                      );
                      if (rType && rTypeIsKnownPrefix && rType !== userCaseTypeNorm) {
                        console.log(`[case-law] Dropping cross-jurisdiction result: caseType=${rType}, user=${userCaseTypeNorm}`);
                        return false;
                      }
                    }
                    return true;
                  };
                  let results = rawResults.filter(isRelevantPartyResult);

                  console.log(`[case-law] Filtered ${rawResults.length} → ${results.length} relevant results`);

                  // ── Open-web complementary search (at most once) ──
                  // The restricted legal domains often hold no open page for
                  // older rulings. Search once more without the domain filter;
                  // a result survives only if one returned page shows its exact
                  // docket next to both parties (groundOpenWebPartyResults).
                  // Skipped when the tiered helper already searched the open web.
                  if (results.length === 0 && !partySearchRun.tier2_fired) {
                    try {
                      const { search_domain_filter: _restricted, ...openWebBody } = partySearchBody;
                      console.log(`[case-law] party_openweb firing for "${searchQuery}"`);
                      const owResp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
                        method: "POST",
                        headers: { Authorization: `Bearer ${PERPLEXITY_API_KEY}`, "Content-Type": "application/json" },
                        body: JSON.stringify(openWebBody),
                      }, { stage: "case_party_retrieval_tier2" });
                      if (owResp.ok) {
                        const ow = await owResp.json();
                        const owSearch: Array<Record<string, unknown>> = Array.isArray(ow.search_results) ? ow.search_results : [];
                        const owRaw = String(ow.choices?.[0]?.message?.content ?? "").match(/\{[\s\S]*\}/)?.[0];
                        let owParsed: Record<string, unknown> | null = null;
                        if (owRaw) {
                          try { owParsed = JSON.parse(owRaw.replace(/([\u0590-\u05FF])"([\u0590-\u05FF])/g, "$1\u05F4$2")); }
                          catch { try { owParsed = JSON.parse(owRaw); } catch { owParsed = null; } }
                        }
                        const owModel = owParsed && Array.isArray(owParsed.results) ? owParsed.results as Array<Record<string, unknown>> : [];
                        const grounded = groundOpenWebPartyResults(owModel, owSearch, party1, party2);
                        results = grounded.accepted.filter(isRelevantPartyResult);
                        console.log(`[case-law] party_openweb model=${owModel.length} grounded=${grounded.accepted.length} rejected=${grounded.rejected} kept=${results.length} sources=${JSON.stringify(results.map((r) => r.source_url))}`);
                      } else {
                        console.log(`[case-law] party_openweb http ${owResp.status} → no results`);
                      }
                    } catch (e) {
                      console.log(`[case-law] party_openweb failed: ${e instanceof Error ? e.message : String(e)}`);
                    }
                  }

                  // ── Publication-data hallucination guard ──
                  // Takdin/lite.takdin pages mix metadata between neighboring cases, so the
                  // model often invents padi_volume/padi_page/year from sidebar noise.
                  // Trust padi_* only when source_url is on a trusted publisher domain AND
                  // the year is consistent with the docket year. Otherwise, run a focused
                  // verification call; if that also fails, strip padi_* fields.
                  const TRUSTED_PUB_DOMAINS = [
                    "nevo.co.il",
                    "supreme.court.gov.il",
                    "court.gov.il",
                    "psakdin.co.il",
                  ];
                  const docketYearOf = (caseNumber: string): number | null => {
                    const m = String(caseNumber || "").match(/\/(\d{2,4})\b/);
                    if (!m) return null;
                    const n = parseInt(m[1], 10);
                    if (Number.isNaN(n)) return null;
                    if (n >= 1000) return n;
                    // 2-digit: assume 19xx for ≥40, 20xx otherwise (Israeli legal docket convention)
                    return n >= 40 ? 1900 + n : 2000 + n;
                  };
                  const isTrustedPubUrl = (url: unknown): boolean => {
                    if (typeof url !== "string" || !url) return false;
                    try {
                      const host = new URL(url).hostname.toLowerCase();
                      return TRUSTED_PUB_DOMAINS.some((d) => host === d || host.endsWith("." + d));
                    } catch {
                      return false;
                    }
                  };

                  const verifyPadiPublication = async (
                    caseType: string,
                    caseNumber: string,
                    party1: string, party2: string, decisionYear: string,
                  ): Promise<{ verified: boolean; padi_volume?: string; padi_part?: string; padi_page?: string; year?: string } | null> => {
                    try {
                      const fullRef = `${caseType} ${caseNumber}`;
                      const verifyResp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
                        method: "POST",
                        headers: {
                          Authorization: `Bearer ${PERPLEXITY_API_KEY}`,
                          "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                          model: "sonar-pro",
                          search_domain_filter: PADI_EVIDENCE_DOMAINS,
                          messages: [
                            {
                              role: "system",
                              content: `בדוק האם פסק דין ישראלי פורסם בפד"י, רק על סמך מקורות מהימנים (nevo / supreme.court.gov.il / court.gov.il / psakdin), או פרסום רשמי באתר הממשלה או הכנסת. חפש אזכור מלא עם סוג ההליך, המספר, שני הצדדים, כרך, חלק, עמוד ושנה באותו מקטע. אל תשתמש ב-takdin. החזר JSON בלבד:\n{"isPublished":true/false,"padi_volume":"כרך","padi_part":"חלק","padi_page":"עמוד ראשון","year":"YYYY"}\nאם לא ראית במפורש "פ"ד <כרך> <עמוד>" יחד עם מספר התיק, החזר {"isPublished":false}.`,
                            },
                            {
                              role: "user",
                              content: `האם ${fullRef} פורסם בפד"י? חפש "${caseNumber} פ\"ד" וציין כרך, חלק, עמוד ראשון ושנת פרסום.`,
                            },
                          ],
                        }),
                      }, { stage: "case_publication_check" });
                      if (!verifyResp.ok) return null;
                      const vData = await verifyResp.json();
                      const proof = verifiedPadiPublication({ caseType, caseNumber, party1, party2, decisionYear }, vData);
                      const range = proof ? PADI_VOLUME_YEAR_RANGES[proof.padi_volume] : null;
                      if (!proof ||
                          (range && (Number(decisionYear) < range[0] || Number(decisionYear) > range[1]))) return { verified: false };
                      return { verified: true, ...proof };
                    } catch (e) {
                      console.error("[case-law] verifyPadiPublication error:", e);
                      return null;
                    }
                  };

                  for (const r of results) {
                    // Normalize databaseName for unpublished results based on source_url
                    if (!r.isPublished) {
                      const normalized = normalizeDatabaseName(r.source_url, r.databaseName);
                      if (normalized) r.databaseName = normalized;
                    }
                    const claimsPub = !!r.isPublished && !!r.padi_volume && String(r.padi_volume).trim() !== "";
                    if (!claimsPub) continue;
                    const dy = docketYearOf(String(r.caseNumber || ""));
                    const ry = parseInt(String(r.year || ""), 10);
                    const yearMismatch = dy != null && !Number.isNaN(ry) && Math.abs(ry - dy) > 3;
                    const trusted = isTrustedPubUrl(r.source_url);
                    const halfPub = (!!r.padi_volume) !== (!!r.padi_page);
                    const dateMissing = !r.date || !String(r.date).trim();
                    // Open-web פ"ד claims are never accepted without trusted verification.
                    const suspect = yearMismatch || halfPub || (claimsPub && dateMissing) || !trusted || r.openWebProof === true;
                    console.log(
                      `[case-law] pub-guard: ${r.caseType} ${r.caseNumber} ` +
                      `dy=${dy} ry=${ry} trustedUrl=${trusted} suspect=${suspect} src=${r.source_url ?? "none"}`,
                    );
                    if (!suspect) continue;
                    const v = await verifyPadiPublication(String(r.caseType || userCaseTypeNorm || ""), String(r.caseNumber || ""),
                      String(r.party1 || ""), String(r.party2 || ""), String(r.year || "").trim() || (String(r.date || "").match(/(\d{4})/)?.[1] ?? ""));
                    if (v && v.verified && v.padi_volume) {
                      console.log(`[case-law] pub-guard: verified, overriding padi_* for ${r.caseType} ${r.caseNumber}`);
                      r.padi_volume = v.padi_volume;
                      r.padi_part = v.padi_part || "";
                      r.padi_page = v.padi_page || "";
                      if (v.year) r.year = v.year;
                      r.isPublished = true;
                    } else {
                      console.log(`[case-law] pub-guard: verification failed, stripping padi_* for ${r.caseType} ${r.caseNumber}`);
                      r.padi_volume = "";
                      r.padi_part = "";
                      r.padi_page = "";
                      r.isPublished = false;
                      // Year may also be hallucinated from Takdin sidebar — keep only if it
                      // matches the docket year window.
                      if (yearMismatch) r.year = "";
                    }
                    // Re-normalize if pub-guard flipped isPublished to false
                    if (!r.isPublished) {
                      const normalized = normalizeDatabaseName(r.source_url, r.databaseName);
                      if (normalized) r.databaseName = normalized;
                    }
                    // Reconcile decision date/year for surviving published cases (Rule 18).
                    if (r.isPublished && r.padi_volume) {
                      await reconcilePublishedDate(
                        PERPLEXITY_API_KEY,
                        String(r.caseType || userCaseTypeNorm || ""),
                        String(r.caseNumber || ""),
                        r as Record<string, unknown>,
                      );
                    }
                  }


                  if (results.length === 0) {
                    console.log(`[case-law] No relevant results found for party search "${searchQuery}"`);
                    caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא נמצאו פסקי דין רלוונטיים בין ${party1} ל${party2}.\nבקש מהמשתמש לספק מספר תיק מדויק (למשל ע"פ 1234/56) לחיפוש מדויק יותר.\n══`;
                  } else if (results.length === 1) {
                    // Single result – use same logic as case-number search
                    const r = results[0];
                    // Fallback: if Perplexity dropped party fields, use the user-typed parties.
                    const effP1 = (r.party1 && String(r.party1).trim()) || party1;
                    const effP2 = (r.party2 && String(r.party2).trim()) || party2;
                    const fullRef = `${r.caseType || userCaseTypeNorm || "[חסר: סוג הליך]"} ${r.caseNumber || "[חסר: מספר תיק]"}`;
                    let details = `\n\n══ נתוני פסק דין שנמצאו בחיפוש ══\n`;
                    details += `תיק: ${fullRef}\n`;
                    details += `צדדים: **${effP1}** נ' **${effP2}**\n`;
                    if (r.court) details += `בית משפט: ${r.court}\n`;
                    if (r.isPublished && r.padi_volume) {
                      caseLawOverrideLabel = "פסיקה (דפוס)";
                      const part = r.padi_part ? `(${r.padi_part})` : "";
                      details += `פרסום: פ"ד ${r.padi_volume}${part} ${r.padi_page || ""}\n`;
                    } else if (r.databaseName) {
                      caseLawOverrideLabel = "פסיקה (מאגר)";
                      details += `מאגר: ${r.databaseName}\n`;
                    }
                    if (r.date && String(r.date).trim()) {
                      details += `תאריך: ${r.date}\n`;
                    } else {
                      details += `תאריך: [חסר: תאריך]  ⚠️ חובה לכתוב במפורש "[חסר: תאריך]" באזכור — אסור להמציא תאריך.\n`;
                    }
                    if (r.year) details += `שנה: ${r.year}\n`;
                    const partyLockLine = `\n⚠️ חובה מוחלטת: השתמש בשמות הצדדים בדיוק כפי שמופיעים כאן — "${effP1}" ו-"${effP2}". אסור להוסיף שמות פרטיים, תארים, "עזבון", "יורשי" או כל תוספת אחרת, גם אם אתה "זוכר" אותם ממקור אחר. כלל 18.4: שם משפחה בלבד לאנשים פרטיים.\n`;
                    const spacingLine = `⚠️ חובה: רווח בין "פ\"ד" לכרך (למשל: פ"ד לג(2) 281, ולא פ"דלג).\n`;
                    if (caseLawOverrideLabel === "פסיקה (דפוס)") {
                      details += `${partyLockLine}${spacingLine}══ חובה לעצב כפסיקה (דפוס) לפי כלל 18, תוך שימוש בלעדי בנתונים שלמעלה. ══`;
                    } else {
                      details += `${partyLockLine}══ השתמש אך ורק בנתונים שלמעלה. אסור להוסיף מידע מהזיכרון. אם נתון חסר — סמן [חסר:...]. ══`;
                    }
                    caseLawHint = details;
                  } else {
                    // Multiple results – present disambiguation list with embedded data blobs
                    console.log(`[case-law] Found ${results.length} relevant results for party search "${searchQuery}"`);
                    let details = `\n\n══ נמצאו מספר פסקי דין תואמים ══\n`;
                    details += `הצג למשתמש את הרשימה הבאה ובקש ממנו לבחור את פסק הדין הרלוונטי:\n\n`;
                    results.forEach((r: Record<string, unknown>, i: number) => {
                      const ref = `${r.caseType || userCaseTypeNorm || "?"} ${r.caseNumber || "?"}`;
                      const effP1 = (r.party1 && String(r.party1).trim()) || party1;
                      const effP2 = (r.party2 && String(r.party2).trim()) || party2;
                      const parties = `${effP1} נ' ${effP2}`;
                      const year = r.year || "";
                      const court = r.court || "";
                      // Embed full data so the selection branch can skip a re-search.
                      // Backfill missing parties with user-typed values so downstream is consistent.
                      const blob = encodeURIComponent(JSON.stringify({
                        caseType: r.caseType || userCaseTypeNorm || "",
                        caseNumber: r.caseNumber,
                        party1: effP1, party2: effP2,
                        date: r.date, court: r.court,
                        isPublished: r.isPublished,
                        padi_volume: r.padi_volume, padi_part: r.padi_part, padi_page: r.padi_page,
                        databaseName: r.databaseName, year: r.year,
                      }));
                      details += `${i + 1}. ${ref} ${parties}${year ? ` (${year})` : ""}${court ? ` — ${court}` : ""}<!--DATA:${blob}-->\n`;
                    });
                    details += `\n══ שאל את המשתמש: "נמצאו מספר פסקי דין בין הצדדים. לאיזה פסק דין התכוונת?" והצג את הרשימה הממוספרת בדיוק כפי שהיא, כולל הסימון <!--DATA:...--> בסוף כל שורה (זהו סימן טכני שמועבר חזרה במערכת ולא מוצג למשתמש). לאחר שהמשתמש יבחר, עצב את האזכור לפי הנתונים שנמצאו. ══`;
                    caseLawHint = details;
                  }
                  } catch (e) {
                    console.error("[case-law] Error processing party search results:", e);
                    caseLawHint = `\n\n══ חיפוש פסק דין ══\nלא הצלחתי לחפש פסקי דין בין ${party1} ל${party2}.\nבקש מהמשתמש לספק מספר תיק מדויק.\n══`;
                  }
                }
              }
            } else {
              console.error("[case-law] Party search failed:", partySearchResp.status);
            }
          }
        }
      } catch (e) {
        console.error("Case law search error:", e);
      }
    }

    // ── Legislation search via Perplexity ──
    let legislationHint = "";
    let hasTrustedLegislationPage = false;
    const isLegislation = classMatch && /חקיקה|חוק יסוד|חקיקת משנה/.test(classMatch[1]);
    if (isLegislation && !/חקיקה ראשית/.test(classMatch?.[1] ?? "") && !hasVerifiedCandidates) {
      try {
        const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
        if (PERPLEXITY_API_KEY) {
          // Extract law name: strip classification tag and engine hint
          const lawName = userInput
            .replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "")
            .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "")
            .trim();

          if (lawName.length > 2) {
            console.log(`[legislation] Searching Perplexity for: ${lawName}`);
            const legQuery = `מצא את פרטי הפרסום הרשמי של החוק הישראלי "${lawName}". חפש באיזה ספר חוקים הוא פורסם (ס"ח - ספר החוקים, ק"ת - קובץ התקנות, או נ"ח - נוסח חדש), באיזו שנה עברית ולועזית, ומה מספר העמוד הראשון. אם זה פקודה מנדטורית שפורסמה בנוסח חדש, ציין זאת.`;

            const legResp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${PERPLEXITY_API_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: "sonar",
                messages: [
                  {
                    role: "system",
                    content: `אתה עוזר מחקר משפטי ישראלי. החזר תשובה בפורמט JSON בלבד.
חפש את פרטי הפרסום הרשמי של החוק. לחקיקה ראשית חפש בספר החוקים (ס"ח). לחקיקת משנה (תקנות, צווים) חפש בקובץ התקנות (ק"ת). לפקודות מנדטוריות בנוסח חדש חפש בנוסח חדש (נ"ח).
הפורמט:
{"found":true/false,"lawName":"שם החוק המלא","hebrewYear":"שנה עברית","gregorianYear":1965,"collection":"ס\\"ח","page":63,"isNewVersion":false,"isCombinedVersion":false}
collection חייב להיות אחד מ: ס"ח, ק"ת, נ"ח, ע"ר

חשוב מאוד: page הוא מספר העמוד הראשון שבו מופיע החיקוק בקובץ החקיקה, ולא מספר החוברת בקובץ החקיקה.
דוגמה: חוק הירושה, התשכ"ה–1965 פורסם בס"ח חוברת 446, עמוד 63. הערך הנכון של page הוא 63 (העמוד), ולא 446 (החוברת).
דוגמה נוספת: חוק העונשין, התשל"ז-1977 פורסם בס"ח חוברת 864, עמוד 226. הערך הנכון של page הוא 226.

isNewVersion=true אם החוק הוא בנוסח חדש (נו"ח).
isCombinedVersion=true אם החוק הוא בנוסח משולב.`,
                  },
                  { role: "user", content: legQuery },
                ],
              }),
            }, { stage: "legislation_retrieval" });

            if (legResp.ok) {
              const legData = await legResp.json();
              const legContent = legData.choices?.[0]?.message?.content || "";
              const legJsonMatch = legContent.match(/\{[\s\S]*?\}/);
              if (legJsonMatch) {
                try {
                  const legParsed = JSON.parse(legJsonMatch[0]);
                  if (legParsed.found && legParsed.lawName && legParsed.collection) {
                    hasTrustedLegislationPage = Boolean(legParsed.page);
                    console.log(`[legislation] Found: ${legParsed.lawName}, ${legParsed.collection} ${legParsed.page || '?'}, ${legParsed.hebrewYear || '?'}`);
                    let details = `\n\n══ נתוני חקיקה מאומתים ══\n`;
                    details += `שם החוק: ${legParsed.lawName}\n`;
                    if (legParsed.hebrewYear) details += `שנה עברית: ${legParsed.hebrewYear}\n`;
                    if (legParsed.gregorianYear) details += `שנה לועזית: ${legParsed.gregorianYear}\n`;
                    details += `קובץ פרסום: ${legParsed.collection}`;
                    if (legParsed.page) details += ` ${legParsed.page}`;
                    details += `\n`;
                    if (legParsed.isNewVersion) details += `נוסח חדש: כן\n`;
                    if (legParsed.isCombinedVersion) details += `נוסח משולב: כן\n`;
                    details += `══ השתמש בנתונים אלו לעיצוב אזכור החקיקה. אם קובץ הפרסום כולל מספר עמוד, אל תוסיף [חסר: עמוד] — הנתונים מאומתים. סמן [חסר:...] רק לשדות שאינם מופיעים למעלה. ══`;
                    legislationHint = details;
                  } else {
                    console.log(`[legislation] Data unusable: found=${legParsed.found}, lawName=${legParsed.lawName}, collection=${legParsed.collection}`);
                    legislationHint = `\n\n══ חיפוש חקיקה ══\nלא נמצאו נתוני פרסום מאומתים עבור "${lawName}".\nחובה להשתמש ב-[חסר:...] עבור שדות פרסום שאינם ידועים (ס"ח, עמוד, שנה).\nאל תמציא נתוני פרסום.\n══`;
                  }
                } catch (e) {
                  console.error("[legislation] Failed to parse JSON:", e);
                  legislationHint = `\n\n══ חיפוש חקיקה ══\nלא נמצאו נתוני פרסום מאומתים עבור "${lawName}".\nחובה להשתמש ב-[חסר:...] עבור שדות פרסום שאינם ידועים.\n══`;
                }
              }
            } else {
              console.error("[legislation] Perplexity search failed:", legResp.status);
            }
          }
        }
      } catch (e) {
        console.error("[legislation] search error:", e);
      }
    }

    // ── Regulation (תקנון) search via Perplexity ──
    let regulationHint = "";
    const isRegulation = classMatch && /תקנון/.test(classMatch[1]);
    if (isRegulation && !hasVerifiedCandidates) {
      try {
        const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
        if (PERPLEXITY_API_KEY) {
          const regName = userInput
            .replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "")
            .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "")
            .trim();

          if (regName.length > 2) {
            console.log(`[regulation] Searching Perplexity for: ${regName}`);
            const regQuery = `מצא את התקנון הישראלי "${regName}". ציין: 1) שם התקנון המלא, 2) התאריך הלועזי המדויק (יום.חודש.שנה) של הנוסח העדכני ביותר (תאריך התיקון האחרון, או תאריך קבלתו אם לא תוקן), 3) קיצור מקובל אם יש (למשל תקשי"ר).`;

            const regResp = await trackedFetch("https://api.perplexity.ai/chat/completions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${PERPLEXITY_API_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: "sonar",
                messages: [
                  {
                    role: "system",
                    content: `אתה עוזר מחקר משפטי ישראלי. החזר תשובה בפורמט JSON בלבד.
חפש את פרטי התקנון (bylaw/regulation) הישראלי. מצא את השם המלא, התאריך הלועזי המדויק של הנוסח העדכני (DD.MM.YYYY), וקיצור מקובל אם קיים.
הפורמט:
{"found":true/false,"regulationName":"שם התקנון המלא","fullDate":"DD.MM.YYYY","abbreviation":"קיצור מקובל אם יש"}
אם לא מצאת, החזר {"found":false}.
חשוב: התאריך חייב להיות תאריך לועזי מדויק בפורמט DD.MM.YYYY (למשל 30.4.2019). אם התקנון תוקן – תאריך התיקון האחרון. אם לא תוקן – תאריך קבלתו.`,
                  },
                  { role: "user", content: regQuery },
                ],
              }),
            }, { stage: "regulation_retrieval" });

            if (regResp.ok) {
              const regData = await regResp.json();
              const regContent = regData.choices?.[0]?.message?.content || "";
              const regJsonMatch = regContent.match(/\{[\s\S]*?\}/);
              if (regJsonMatch) {
                try {
                  const regParsed = JSON.parse(regJsonMatch[0]);
                  if (regParsed.found && regParsed.regulationName) {
                    console.log(`[regulation] Found: ${regParsed.regulationName}, date=${regParsed.fullDate || '?'}`);
                    let details = `\n\n══ נתוני תקנון מאומתים ══\n`;
                    details += `שם התקנון: ${regParsed.regulationName}\n`;
                    if (regParsed.fullDate) details += `תאריך: ${regParsed.fullDate}\n`;
                    if (regParsed.abbreviation) details += `קיצור: ${regParsed.abbreviation}\n`;
                    details += `══ השתמש בנתונים אלו לעיצוב אזכור התקנון לפי כלל 13.1. סמן [חסר:...] רק לשדות שאינם מופיעים למעלה. ══`;
                    regulationHint = details;
                  } else {
                    console.log(`[regulation] Data unusable: found=${regParsed.found}`);
                    regulationHint = `\n\n══ חיפוש תקנון ══\nלא נמצאו נתונים מאומתים עבור "${regName}".\nחובה להשתמש ב-[חסר:...] עבור שדות חסרים (תאריך, שם תקנון).\nאל תמציא תאריכים.\n══`;
                  }
                } catch (e) {
                  console.error("[regulation] Failed to parse JSON:", e);
                  regulationHint = `\n\n══ חיפוש תקנון ══\nלא נמצאו נתונים מאומתים עבור "${regName}".\nחובה להשתמש ב-[חסר:...] עבור שדות חסרים.\n══`;
                }
              }
            } else {
              console.error("[regulation] Perplexity search failed:", regResp.status);
            }
          }
        }
      } catch (e) {
        console.error("[regulation] search error:", e);
      }
    }

    // ── Book (ספר) search via Perplexity ──
    let bookHint = "";
    let groundedBookFallback: ReturnType<typeof groundedHebrewJournalFallback> = null;
    const isBook = classMatch && /ספרות|ספר/.test(classMatch[1]);
    const isUnknown = classMatch && /לא מזוהה|אחר/.test(classMatch[1]);
    const noClassTag = !classMatch;
    // Also trigger book search for unknown/untagged types that look like Hebrew name + title (4+ words, no legislation markers)
    const cleanedForBookCheck = userInput.replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "").replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "").trim();
    const looksLikeBook = (isUnknown || noClassTag) && 
      /^[\u0590-\u05FF]/.test(cleanedForBookCheck.replace(/['׳"״`]/g, '')) && 
      cleanedForBookCheck.split(/\s+/).length >= 4 &&
      !/נ['']|נגד|חוק |פקודת |תקנות|הצעת חוק|אמנ|ד["״]כ/.test(cleanedForBookCheck);
    if (!articleRequest && (isBook || looksLikeBook) && !hasVerifiedCandidates) {
      try {
        const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
        if (PERPLEXITY_API_KEY) {
          const bookQuery = userInput
            .replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "")
            .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "")
            .trim();

          if (bookQuery.length > 2) {
            console.log(`[book] Searching Perplexity for: ${bookQuery}`);
            const titleOnlyBook = !!isBook && !/מאמר|פרק/.test(classMatch?.[1] || "") && isHebrewBookTitleQuery(bookQuery);
            const bookSearchQuery = `מצא את הספר המשפטי/אקדמי הישראלי "${bookQuery}". ציין: 1) שם המחבר/ים המלא (ללא תארים אקדמיים/צבאיים), 2) שם הספר המלא, 3) שנת פרסום לועזית, 4) שנת פרסום עברית אם קיימת, 5) מהדורה (רק אם יש יותר ממהדורה אחת), 6) שם העורך אם יש, 7) שם המתרגם אם יש, 8) מספר כרכים אם יש, 9) שם ההוצאה לאור, 10) האם המחבר הוא מוסד/גוף ציבורי.`;

            const bookRun = await perplexityWithFallback(
              PERPLEXITY_API_KEY,
              {
                model: "sonar-pro",
                // Open web — no domain filter. Recall first; title-anchor + author cross-check enforce safety.
                messages: [
                  {
                    role: "system",
                    content: `אתה עוזר מחקר משפטי ישראלי. החזר תשובה בפורמט JSON בלבד.
חפש את פרטי הספר המשפטי/אקדמי הישראלי. מצא את כל הפרטים הביבליוגרפיים.
אם הקלט הוא שם ספר בלבד, אל תבחר מחבר או מהדורה אחת. הוסף למבנה JSON מערך candidates עם כל הרשומות השונות שנמצאו (עד 8), כל אחת {bookTitle,author,sourceUrl}. העדף עמוד ספר בהוצאה לאור או קטלוג ספרייה. אל תכלול מאמרים, פרקים או פסקי דין. בקש מהמקורות פרטי מחבר ושנת פרסום מפורשים; שנה שלא מופיעה תישאר ריקה.
הפורמט:
{"found":true/false,"author":"שם המחבר/ים (ללא תארים)","bookTitle":"שם הספר המלא","year":2019,"hebrewYear":"התשע\\"ט","edition":"מהדורה שנייה","editor":"שם העורך","translator":"שם המתרגם","volumes":"מספר כרכים","publisher":"הוצאה לאור","isInstitutional":false}
אם לא מצאת מקור מפורש המייחס את הספר למחבר כלשהו, החזר {"found":false}. אל תנחש מחבר.
חשוב:
- שמות מחברים ללא תארים אקדמיים (פרופ', ד"ר) או צבאיים (אלוף, סא"ל) או אחרים (עו"ד, שופט).
- אם המחבר הוא מוסד/ועדה/גוף ציבורי, סמן isInstitutional: true וכתוב את שם המוסד בשדה author.
- אם יש שנה עברית ולועזית, ציין את שתיהן. שנה עברית מתחילה תמיד באות ה' (למשל: התשע"ט).
- ציין מהדורה רק אם יש יותר ממהדורה אחת.
- השאר שדות ריקים ("") אם המידע לא ידוע.`,
                  },
                  { role: "user", content: bookSearchQuery },
                ],
              },
              "book",
            );

            const bookResp = bookRun.resp;

            if (bookResp && bookResp.ok) {
              const bookData = await bookResp.json();
              const bookContent = bookData.choices?.[0]?.message?.content || "";
              const bookCitations = bookData.citations;
              const bookSearchResults = bookData.search_results;
              console.log(`[book] Perplexity raw response: ${bookContent.substring(0, 300)}`);
              if (titleOnlyBook) {
                let parsed: Record<string, unknown> = {};
                try { parsed = JSON.parse(bookContent.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")); } catch { /* fail partial */ }
                const candidates = Array.isArray(parsed.candidates) ? parsed.candidates :
                  (parsed.bookTitle && parsed.author && parsed.sourceUrl ? [parsed] : []);
                const proof = projectHebrewBookProof({ candidates, search_results: bookSearchResults });
                const choice = buildHebrewBookChoice(bookQuery, proof);
                const single = choice?.options.length === 1 ? selectHebrewBook(choice, choice.options[0].id, bookQuery) : null;
                if (permit && single && cleanSingleCitation(single.citation)) permit.candidate = single.citation;
                return completeResponse(new Response(JSON.stringify({
                  content: single?.reply ?? (isBook || choice ? hebrewBookPartial(bookQuery) : `${bookQuery}\n⚠️ לא זוהה ספר תואם במקור. אם הכוונה לספר, הוסיפו מחבר או בחרו בסוג מקור ספר.`), sourceType: isBook || choice ? "book" : "unknown", hebrewBookLookup: { version: 1, rawInput: bookQuery },
                  ...(choice ? { hebrewBookChoice: choice } : {}),
                }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
              }
              // The title-only route returned above. Only the explicit Hebrew
              // book route changes parsing; the other classifications retain
              // their earlier extraction and all routes still use the same gates.
              const parseFullBook = classMatch?.[1] === "ספר" && !foreignLookupRequest && /[א-ת]/u.test(bookQuery);
              const bookJsonMatch = parseFullBook ? null : bookContent.match(/\{[\s\S]*?\}/);
              if (bookJsonMatch || (parseFullBook && bookContent.includes("{") && bookContent.includes("}"))) {
                try {
                  const bookParsed = bookJsonMatch ? JSON.parse(bookJsonMatch[0]) : parseHebrewBookReply(bookContent);
                  if (!bookParsed) throw new Error("Invalid or ambiguous book response");
                  // ── Journal-clue guard: Perplexity sometimes returns "book" for journal articles.
                  // If the publisher / journalName / bookTitle hints at a journal, treat as unusable
                  // and let the cross-type fallback (article search) take over.
                  const journalRe = /כתב.?עת|משפטים|עיוני\s+משפט|הפרקליט|משפט\s+וממשל|דין\s+ודברים|מחקרי\s+משפט|תיאוריה\s+וביקורת|עלי\s+משפט|מאזני\s+משפט|חוקים|המשפט/;
                  const looksLikeJournal =
                    (bookParsed?.publisher && journalRe.test(String(bookParsed.publisher))) ||
                    (bookParsed?.journalName && String(bookParsed.journalName).length > 0) ||
                    (bookParsed?.bookTitle && journalRe.test(String(bookParsed.bookTitle)));
                  if (looksLikeJournal) {
                    console.log(`[book] journal clue detected in book response → forcing article fallback. publisher="${bookParsed?.publisher || ""}"`);
                    bookParsed.found = false;
                  }
                  if (bookParsed.found && bookParsed.bookTitle && (bookParsed.author || bookParsed.year)) {
                    // ── Title-anchor gate ──
                    const anchor = anchorTitleInSources(
                      bookParsed.bookTitle || bookQuery,
                      bookCitations,
                      bookSearchResults,
                      { authorHint: bookParsed.author },
                    );
                    const totalCitations = Array.isArray(bookCitations) ? bookCitations.length : 0;
                    const onlyUntrustedSingleHit =
                      anchor.anchored && totalCitations <= 1 && anchor.trustedAnchorUrls.length === 0;
                    let authorConfirmed = false;
                    if (!anchor.anchored) {
                      console.log(`[book] title_anchored=false — dropping all model-supplied fields for "${bookQuery}"`);
                      bookParsed.author = "";
                      bookParsed.year = "";
                      bookParsed.hebrewYear = "";
                      bookParsed.edition = "";
                      bookParsed.editor = "";
                      bookParsed.translator = "";
                      bookParsed.volumes = "";
                      bookParsed.publisher = "";
                    } else if (bookParsed.author && !bookParsed.isInstitutional) {
                      // ── Author cross-check pass ──
                      const inSource = authorAppearsInSources(bookParsed.author, bookCitations, bookSearchResults);
                      const verify = await verifyBiblioAuthor(PERPLEXITY_API_KEY, "book", bookParsed.bookTitle || bookQuery);
                      const agrees = verify && verify.author && authorsAgree(bookParsed.author, verify.author);
                      const inVerify = verify && authorAppearsInSources(bookParsed.author, verify.citations, verify.search_results);
                      // Stronger requirement when anchor is weak OR only one untrusted citation exists
                      const needStrict = anchor.quality === "weak" || onlyUntrustedSingleHit;
                      authorConfirmed = needStrict
                        ? !!(agrees && (inSource || inVerify))
                        : !!(inSource || (agrees && (inSource || inVerify)));
                      console.log(`[book] author_check anchor_quality=${anchor.quality} trusted_anchors=${anchor.trustedAnchorUrls.length} strict=${needStrict} in_source=${inSource} verify="${verify?.author || ""}" agrees=${!!agrees} in_verify=${!!inVerify} confirmed=${authorConfirmed}`);
                      if (!authorConfirmed) {
                        console.log(`[book] author_dropped first="${bookParsed.author}" verify="${verify?.author || ""}"`);
                        // Prefer a high-confidence different author that appears in our sources
                        if (verify && verify.author && authorAppearsInSources(verify.author, bookCitations, bookSearchResults)) {
                          console.log(`[book] author_replaced with verify="${verify.author}"`);
                          bookParsed.author = verify.author;
                          authorConfirmed = true;
                        } else {
                          bookParsed.author = "";
                        }
                      }
                    } else if (bookParsed.isInstitutional) {
                      authorConfirmed = authorAppearsInSources(bookParsed.author || "", bookCitations, bookSearchResults);
                      if (!authorConfirmed) bookParsed.author = "";
                    }
                    console.log(`[book] decision tier=${bookRun.tier} title_anchored=${anchor.anchored} anchor_quality=${anchor.quality} trusted_anchors=${anchor.trustedAnchorUrls.length} author_confirmed=${authorConfirmed}`);

                    console.log(`[book] Found: ${bookParsed.bookTitle}, author=${bookParsed.author || '?'}, year=${bookParsed.year || '?'}`);
                    let details = `\n\n══ נתוני ספר שנמצאו בחיפוש ══\n`;
                    if (bookParsed.author) details += `מחבר: ${bookParsed.author}\n`;
                    else details += `מחבר: [חסר — לא אומת מול מקור]\n`;
                    details += `שם הספר: ${bookParsed.bookTitle}\n`;
                    if (bookParsed.year) details += `שנה לועזית: ${bookParsed.year}\n`;
                    if (bookParsed.year && bookParsed.hebrewYear) {
                      details += `הנחיה חשובה (כלל 23.9): מכיוון שקיימות גם שנה עברית וגם שנה לועזית, יש לציין רק את השנה הלועזית (${bookParsed.year}). אין לציין את השנה העברית.\n`;
                    }
                    if (bookParsed.hebrewYear && !bookParsed.year) details += `שנה עברית: ${bookParsed.hebrewYear}\n`;
                    if (bookParsed.edition) details += `מהדורה: ${bookParsed.edition}\n`;
                    // ── Editor grounding gate (rule 23.7) ──
                    if (bookParsed.editor) {
                      const editorOk = editorGroundedInSources(
                        bookParsed.editor,
                        bookParsed.author || "",
                        bookCitations,
                        bookSearchResults,
                      );
                      if (!editorOk) {
                        console.log(`[book] editor_dropped ungrounded="${bookParsed.editor}"`);
                        bookParsed.editor = "";
                      }
                    }
                    if (bookParsed.editor) details += `עורך: ${bookParsed.editor}\n`;
                    else details += `עורך: אין. אל תוסיף שם עורך כלשהו לאזכור (כלל 23.7 – עורך הוא רכיב רשות; עורך לשון/עורך סדרה אינם מאוזכרים כלל).\n`;
                    if (bookParsed.translator) details += `מתרגם: ${bookParsed.translator}\n`;
                    if (bookParsed.volumes) details += `כרכים: ${bookParsed.volumes}\n`;
                    if (bookParsed.publisher) details += `הוצאה לאור: ${bookParsed.publisher}\n`;
                    if (bookParsed.isInstitutional) details += `מחבר מוסדי: כן\n`;
                    details += `══ השתמש בנתונים אלו לעיצוב אזכור הספר לפי כלל 23. אם המחבר ריק או מסומן [חסר...], אל תמציא מחבר — סמן [חסר: מחבר]. סמן [חסר:...] לכל שדה שאינו מופיע. ══`;
                    bookHint = details;
                  } else {
                    console.log(`[book] Data unusable: found=${bookParsed.found}, title=${bookParsed.bookTitle}`);
                    bookHint = `\n\n══ חיפוש ספר ══\nלא נמצאו נתונים מאומתים עבור "${bookQuery}".\nחובה להשתמש ב-[חסר:...] עבור שדות חסרים.\nאל תמציא נתונים ביבליוגרפיים.\n══`;
                  }
                } catch (e) {
                  console.error("[book] Failed to parse JSON:", e);
                  bookHint = `\n\n══ חיפוש ספר ══\nלא נמצאו נתונים מאומתים עבור "${bookQuery}".\nחובה להשתמש ב-[חסר:...] עבור שדות חסרים.\n══`;
                }
                // ── Cross-type fallback: book → article search ──
                if (!bookHint || /חיפוש ספר ══\nלא נמצאו/.test(bookHint)) {
                  const fb = await fallbackBiblioSearch(PERPLEXITY_API_KEY, bookQuery, "article");
                  console.log(`[book] fallback=article hit=${!!fb} kind=${fb?.kind || "none"}`);
                  if (fb) {
                    bookHint = fb.hint;
                    if (isBook && !/מאמר|פרק|לועז|אנגלי|זר/.test(classMatch?.[1] ?? "") &&
                        fb.kind === "journal" && ["existing", "israeli"].includes(pastedContract.route) &&
                        /[א-ת]/.test(pastedContract.rawInput) && !foreignLookupRequest) {
                      groundedBookFallback = groundedHebrewJournalFallback(
                        pastedContract.rawInput, fb.proposed, fb.searchResults,
                      );
                    }
                  }
                }
              }
            } else {
              console.error("[book] Perplexity search failed:", bookResp?.status);
            }
          }
        }
      } catch (e) {
        console.error("[book] search error:", e);
      }
    }
    if (!articleRequest && isBook && !/מאמר|פרק/.test(classMatch?.[1] || "") && !hasVerifiedCandidates && isHebrewBookTitleQuery(cleanedForBookCheck)) {
      return completeResponse(new Response(JSON.stringify({ content: isBook ? hebrewBookPartial(cleanedForBookCheck) : `${cleanedForBookCheck}\n⚠️ לא זוהה ספר תואם במקור. יש להבהיר את סוג המקור.`, sourceType: isBook ? "book" : "unknown", hebrewBookLookup: { version: 1, rawInput: cleanedForBookCheck } }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
    }

    // Article facts are resolved before formatting. Neither cache hints nor
    // the generic free-form formatter may supply or overwrite these fields.
    if (articleRequest) {
      const telemetry = articleRequest.kind === "journal" ? newHebrewArticleTelemetry() : undefined;
      const adarBenchmark = articleRequest.kind === "journal" && await authorizeAdarBenchmark(
        articleRequest.raw, ADAR_BENCHMARK_UNTIL, async signal => {
          if (!userId) return false;
          const { data, error } = await userClient.from("user_roles").select("role")
            .eq("user_id", userId).eq("role", "admin").abortSignal(signal).maybeSingle();
          return !error && data?.role === "admin";
        }) ? makeAdarBenchmark() : undefined;
      let articleSuggestionSource: Record<string, unknown> = {};
      const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
      if (!hasVerifiedCandidates && PERPLEXITY_API_KEY) {
        try {
          const artRun = await perplexityWithFallback(PERPLEXITY_API_KEY, {
            model: "sonar-pro",
            messages: [
              { role: "system", content: `אתה עוזר מחקר משפטי ישראלי. אתר את המאמר המבוקש, גם כשהבקשה מתארת אותו בשפה טבעית.${articleRequest.kind === "journal" ? " בקלט ללא מירכאות, הצע הפרדה בין המחברים לכותרת לפי רשומת מקור; שמור שמות מרובי חלקים וכל המחברים. ההצעה היא רמז לחיפוש בלבד, לא ראיה. אין חובה לפתוח PDF: רשומת כתב עת, תוכן עניינים או קטע מקור אמין יכולים לתמוך בכל שדה בנפרד אם הם קושרים אותו למחברים ולכותרת המלאה. אין לקצר או לתקן כותרת. אם המקור מוכיח רק כתב עת, השאר עמוד ושנה חסרים. סיכום מחולל אינו מקור לפרטי פרסום." : ""} החזר JSON בלבד:
{"found":true,"type":"journal"|"article_in_book","author":"שם המחבר/ים","articleTitle":"שם המאמר","journalName":"","bookTitle":"","bookAuthor":"","volume":"","notebook":"","firstPage":"","year":0,"hebrewYear":"","editor":""}
${articleRequest.kind === "journal" ? "חפש רשומת פרסום של המאמר בכתב העת, בתוכן עניינים של הגיליון, במאגר אקדמי מוסדי או בקטלוג ביבליוגרפי. אין חובה להתחיל בקטלוג מסוים. החזר את כתובות רשומות המקור בין תוצאות החיפוש. פסיקה היא גיבוי בלבד: נדרש אזכור יחיד הכולל מחבר, כותרת, כתב עת, כרך, עמוד פתיחה ושנה. אין לראות בהפניה בעמ׳ עמוד פתיחה. " : ""}הסתמך על רשומה ביבליוגרפית של אותו מאמר או על העמוד הראשון שלו. אל תשתמש בפרטי מאמר אחר שמצטט אותו. הפרד בין עמוד תחילת המאמר לבין העמודים שהמשתמש מבקש. שנה היא שנת הדפוס המופיעה במאמר; תאריך העלאה או עדכון של דף אינטרנט אינו שנת פרסום. אם מופיעה רק שנה עברית, שמור אותה ללא המרה. אל תנחש שדות חסרים. אם אין זיהוי, החזר {"found":false}.` },
              { role: "user", content: articleRequest.raw },
            ],
          }, "article");
          const artData = artRun.resp?.ok ? await artRun.resp.json() : null;
          if (!artData) telemetry?.note("primary_no_payload");
          telemetry?.retrieval("primary", artData?.search_results, artData?.citations);
          if (artData) adarBenchmark?.retrieval("primary", artData.search_results, artData.citations);
          const json = artData?.choices?.[0]?.message?.content?.match(/\{[\s\S]*\}/)?.[0];
          let proposed: Record<string, unknown> = {};
          articleSuggestionSource = proposed;
          if (json) {
            try { proposed = JSON.parse(json.replace(/([\u0590-\u05FF])"([\u0590-\u05FF])/g, "$1\u05F4$2")); } catch { /* Keep supplied fields on malformed provider output. */ }
            articleSuggestionSource = proposed;
          }
          // Read direct records before deciding whether snippets suffice.
          // A complete but wrong secondary reference cannot suppress this read.
          const articleReadRows = (rows: unknown, links: unknown) => [
            ...(Array.isArray(rows) ? rows : []),
            ...(Array.isArray(links) ? links.filter((url): url is string => typeof url === "string").map(url => ({ url })) : []),
          ];
          articleEvidence.push(...await fetchHebrewArticleRecords(articleRequest, articleReadRows(artData?.search_results, artData?.citations), fetch, telemetry?.note, undefined, adarBenchmark?.observer("primary")));
          articleEvidence.push(...collectHebrewArticleEvidence(articleRequest, proposed, artData?.search_results, articleEvidence, telemetry?.note));
          const initial = resolveHebrewArticle(articleRequest, articleEvidence);
          if (initial.matched && isCompleteHebrewArticle(initial) && proposed.author && proposed.articleTitle) {
            // Reuse the existing author-check call; its source records are
            // subject to the same identity/field gate as the first retrieval.
            const verify = await verifyBiblioAuthor(PERPLEXITY_API_KEY, "article", String(proposed.articleTitle));
            if (verify) articleEvidence.push(...collectHebrewArticleEvidence(articleRequest, {
              articleTitle: proposed.articleTitle, author: verify.author,
            }, verify.search_results, articleEvidence, telemetry?.note));
          }
          if (!isCompleteHebrewArticle(initial)) {
            const missing = ["journalName", "volume", "firstPage", "year"].filter(field => !initial.fields[field as keyof typeof initial.fields]);
            const focusedQuery = `${articleRequest.raw}\n${articleRequest.kind === "journal" ? "חפש רשומת פרסום של המאמר בכתב העת, בתוכן עניינים של הגיליון, במאגר אקדמי מוסדי או בקטלוג ביבליוגרפי. אין חובה להתחיל בקטלוג מסוים. החזר את כתובות רשומות המקור שמסייעות לאמת את השדות החסרים. אין חובה לקרוא PDF; החזר גם רשומת פרסום חלקית שמוכיחה שדה מסוים עם המחברים והכותרת המלאה. קלט ללא מירכאות נשאר בקשה שלמה עד שרשומת מקור מוכיחה את ההפרדה. פסיקה היא גיבוי רק באזכור מלא יחיד הכולל מחבר, כותרת, כתב עת, כרך, עמוד פתיחה ושנה. " : ""}אתר את רשומת הפרסום של אותו מאמר בלבד. פרטים שסופקו או אומתו: ${JSON.stringify(initial.fields)}. חפש רק את החסר: ${missing.join(", ")}. אין לתקן כותרת או מחבר ואין להחליף כתב עת שסופק.`;
            let fallbackRows: unknown;
            let fallbackLinks: unknown;
            let fallbackPayload = false;
            telemetry?.note("fallback_attempted");
            const fallback = await fallbackBiblioSearch(PERPLEXITY_API_KEY, focusedQuery, "article",
              articleRequest.kind === "journal" ? (rows, links) => { fallbackRows = rows; fallbackLinks = links; fallbackPayload = true; telemetry?.retrieval("fallback", rows, links); adarBenchmark?.retrieval("fallback", rows, links); } : undefined);
            if (!fallbackPayload) telemetry?.note("fallback_no_payload");
            const articleFallback = fallback && fallback.kind !== "book" ? fallback : null;
            const rows = articleRequest.kind === "journal" ? fallbackRows : articleFallback?.searchResults;
            if (articleFallback || (Array.isArray(rows) && rows.length > 0) || (Array.isArray(fallbackLinks) && fallbackLinks.length > 0)) {
              articleEvidence.push(...await fetchHebrewArticleRecords(articleRequest, articleReadRows(rows, fallbackLinks), fetch, telemetry?.note, undefined, adarBenchmark?.observer("fallback")));
              articleEvidence.push(...collectHebrewArticleEvidence(articleRequest, articleFallback?.proposed ?? {}, rows, articleEvidence, telemetry?.note));
              // A later direct record may now bind initials in the first pass.
              articleEvidence.push(...collectHebrewArticleEvidence(articleRequest, proposed, artData?.search_results, articleEvidence, telemetry?.note));
            }
          }
        } catch (e) {
          if (telemetry) telemetry.note("retrieval_exception");
          else console.error("[article] grounded retrieval failed:", e);
        }
      }
      // Same Rule 24 template and shared normalizers; zero formatter provider
      // calls on this path. The existing usage reservation above is unchanged.
      const articleResolution = resolveHebrewArticle(articleRequest, articleEvidence);
      const content = articleContent();
      let hebrewArticleSuggestion: string | undefined;
      try { hebrewArticleSuggestion = unverifiedHebrewArticleSuggestion(articleResolution, articleSuggestionSource); } catch { /* Optional hint only. */ }
      try {
        if (adarBenchmark) console.info("[adar-article-benchmark:v1]", JSON.stringify(adarBenchmark.snapshot()));
        telemetry?.emitIfIncomplete(articleResolution, console.info);
      } catch { /* Logging must not block the response. */ }
      return completeResponse(new Response(JSON.stringify({ content,
        hebrewArticleValidation: buildHebrewArticleValidation(articleRequest.raw, content, hebrewArticlePresentationFields(articleResolution)),
        ...(hebrewArticleSuggestion ? { hebrewArticleSuggestion } : {}),
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }), isCompleteHebrewArticle(articleResolution) && !articleResolution.authorInitialOnly ? "article" : "never");
    }

    // Non-journal article families retain the baseline orchestration below.
    // Journal articles already returned through the typed boundary above.
    // ── Article (מאמר) search via Perplexity ──
    let articleHint = "";
    const isArticle = classMatch && /מאמר/.test(classMatch[1]);
    if (isArticle && !hasVerifiedCandidates) {
      try {
        const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
        if (PERPLEXITY_API_KEY) {
          const articleQuery = userInput
            .replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "")
            .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "")
            .trim();

          if (articleQuery.length > 2) {
            const isArticleInBook = /מאמר שפורסם בספר/.test(classMatch![1]) || /בתוך|בספר/.test(articleQuery);
            console.log(`[article] Searching Perplexity for: ${articleQuery} (inBook=${isArticleInBook})`);

            const articleSearchPrompt = isArticleInBook
              ? `מצא את המאמר "${articleQuery}" שפורסם בספר. ציין: 1) שם מחבר המאמר (ללא תארים), 2) שם המאמר המלא, 3) שם מחבר הספר (ללא תארים), 4) שם הספר המלא, 5) כרך (אם יש), 6) עמוד תחילת המאמר, 7) עורך/ים, 8) שנת פרסום לועזית, 9) האם מחבר המאמר זהה למחבר הספר.`
              : `מצא את המאמר האקדמי/משפטי הישראלי: "${articleQuery}". ציין: 1) שם המחבר/ים המלא (ללא תארים אקדמיים/צבאיים), 2) שם המאמר המלא, 3) שם כתב העת, 4) מספר כרך (אותיות או מספרים כמו במקור), 5) מספר חוברת (אם רלוונטי), 6) עמוד תחילת המאמר, 7) שנת פרסום לועזית, 8) שנת פרסום עברית (אם קיימת), 9) האם זה עיתון יומי ואם כן שם החלק ותאריך פרסום מלא.`;

            const articleSystemPrompt = isArticleInBook
              ? `אתה עוזר מחקר משפטי ישראלי. החזר תשובה בפורמט JSON בלבד.
חפש מאמר שפורסם בתוך ספר. מצא את כל הפרטים הביבליוגרפיים.
הפורמט:
{"found":true,"type":"article_in_book","author":"שם מחבר המאמר","articleTitle":"שם המאמר","bookAuthor":"שם מחבר הספר","bookTitle":"שם הספר","volume":"","firstPage":"","editor":"","year":0,"sameAuthor":false}
אם לא מצאת, החזר {"found":false}.
חשוב: שמות ללא תארים (פרופ', ד"ר, עו"ד). sameAuthor=true אם מחבר המאמר זהה למחבר הספר.`
              : `אתה עוזר מחקר משפטי ישראלי. החזר תשובה בפורמט JSON בלבד.
חפש מאמר אקדמי/משפטי ישראלי. מצא את כל הפרטים הביבליוגרפיים.
הפורמט:
{"found":true,"type":"journal","author":"שם מחבר","articleTitle":"שם המאמר","journalName":"שם כתב העת","volume":"","notebook":"","firstPage":"","year":0,"hebrewYear":"","newspaperSection":"","newspaperDate":""}
אם type הוא "newspaper" (עיתון יומי), ציין את שם החלק ב-newspaperSection ותאריך פרסום מלא ב-newspaperDate.
אם לא מצאת, החזר {"found":false}.
חשוב: שמות ללא תארים (פרופ', ד"ר, עו"ד). כרך כמו במקור (אותיות עבריות או מספרים).`;

            const artRun = await perplexityWithFallback(
              PERPLEXITY_API_KEY,
              {
                model: "sonar-pro",
                // Open web — no domain filter. Recall first; title-anchor + author cross-check enforce safety.
                messages: [
                  { role: "system", content: articleSystemPrompt + `\nאל תנחש מחבר — אם אינך מוצא מקור מפורש המייחס את המאמר למחבר כלשהו, החזר {"found":false}.` },
                  { role: "user", content: articleSearchPrompt },
                ],
              },
              "article",
            );
            const artResp = artRun.resp;

            if (artResp && artResp.ok) {
              const artData = await artResp.json();
              const artContent = artData.choices?.[0]?.message?.content || "";
              const artCitations = artData.citations;
              const artSearchResults = artData.search_results;
              console.log(`[article] Perplexity raw response: ${artContent.substring(0, 300)}`);
              const artJsonMatch = artContent.match(/\{[\s\S]*?\}/);
              if (artJsonMatch) {
                try {
                  const art = JSON.parse(artJsonMatch[0]);
                  if (art.found && art.articleTitle && (art.author || art.journalName || art.bookTitle)) {
                    // ── Title-anchor gate ──
                    const anchor = anchorTitleInSources(
                      art.articleTitle || articleQuery,
                      artCitations,
                      artSearchResults,
                      { authorHint: art.author },
                    );
                    const totalCitations = Array.isArray(artCitations) ? artCitations.length : 0;
                    const onlyUntrustedSingleHit =
                      anchor.anchored && totalCitations <= 1 && anchor.trustedAnchorUrls.length === 0;
                    let authorConfirmed = false;
                    if (!anchor.anchored) {
                      console.log(`[article] title_anchored=false — dropping all model-supplied fields for "${articleQuery}"`);
                      art.author = "";
                      art.bookAuthor = "";
                      art.year = "";
                      art.hebrewYear = "";
                      art.journalName = "";
                      art.volume = "";
                      art.notebook = "";
                      art.firstPage = "";
                      art.editor = "";
                      art.bookTitle = art.bookTitle || "";
                    } else if (art.author) {
                      const inSource = authorAppearsInSources(art.author, artCitations, artSearchResults);
                      const verify = await verifyBiblioAuthor(PERPLEXITY_API_KEY, "article", art.articleTitle || articleQuery);
                      const agrees = verify && verify.author && authorsAgree(art.author, verify.author);
                      const inVerify = verify && authorAppearsInSources(art.author, verify.citations, verify.search_results);
                      const needStrict = anchor.quality === "weak" || onlyUntrustedSingleHit;
                      authorConfirmed = needStrict
                        ? !!(agrees && (inSource || inVerify))
                        : !!(inSource || (agrees && (inSource || inVerify)));
                      console.log(`[article] author_check anchor_quality=${anchor.quality} trusted_anchors=${anchor.trustedAnchorUrls.length} strict=${needStrict} in_source=${inSource} verify="${verify?.author || ""}" agrees=${!!agrees} in_verify=${!!inVerify} confirmed=${authorConfirmed}`);
                      if (!authorConfirmed) {
                        console.log(`[article] author_dropped first="${art.author}" verify="${verify?.author || ""}"`);
                        // If verify returned a high-confidence different author that IS in sources, prefer it
                        if (verify && verify.author && authorAppearsInSources(verify.author, artCitations, artSearchResults)) {
                          console.log(`[article] author_replaced with verify="${verify.author}"`);
                          art.author = verify.author;
                          authorConfirmed = true;
                        } else {
                          art.author = "";
                        }
                      }
                    }
                    console.log(`[article] decision tier=${artRun.tier} title_anchored=${anchor.anchored} anchor_quality=${anchor.quality} trusted_anchors=${anchor.trustedAnchorUrls.length} author_confirmed=${authorConfirmed}`);

                    console.log(`[article] Found: ${art.articleTitle}, author=${art.author || '?'}, journal=${art.journalName || ''}, book=${art.bookTitle || ''}`);

                    if (art.type === "article_in_book" || isArticleInBook) {
                      // Article in book hint
                      let details = `\n\n══ נתוני מאמר בספר שנמצאו בחיפוש ══\n`;
                      if (art.author) details += `מחבר המאמר: ${art.author}\n`;
                      else details += `מחבר המאמר: [חסר — לא אומת מול מקור]\n`;
                      details += `שם המאמר: ${art.articleTitle}\n`;
                      // Guard: editors must never occupy the book-author slot (rule 24.11 / 23.7)
                      const EDITOR_MARK_RE = /עורכ(?:ים|ות|ת)?\b|עורך\b/;
                      if (art.bookAuthor && EDITOR_MARK_RE.test(art.bookAuthor)) {
                        if (!art.editor) art.editor = art.bookAuthor;
                        art.bookAuthor = "";
                      }
                      if (art.bookAuthor) details += `מחבר הספר: ${art.bookAuthor}\n`;
                      if (art.bookTitle) details += `שם הספר: ${art.bookTitle}\n`;
                      if (art.volume) details += `כרך: ${art.volume}\n`;
                      if (art.firstPage) details += `עמוד ראשון: ${art.firstPage}\n`;
                      // ── Editor grounding gate (rule 23.7) ──
                      if (art.editor) {
                        const editorOk = editorGroundedInSources(
                          art.editor,
                          art.bookAuthor || art.author || "",
                          artCitations,
                          artSearchResults,
                        );
                        if (!editorOk) {
                          console.log(`[article] editor_dropped ungrounded="${art.editor}"`);
                          art.editor = "";
                        }
                      }
                      if (art.editor) details += `עורך: ${art.editor}\n`;
                      else details += `עורך: אין. אל תוסיף שם עורך כלשהו לאזכור (כלל 23.7 – רכיב רשות).\n`;
                      if (art.year) details += `שנה: ${art.year}\n`;
                      if (art.sameAuthor) details += `מחבר זהה: כן (לפי כלל 24.11 – אין לחזור על שם המחבר לפני שם הספר)\n`;
                      if (art.editor) details += `הנחיה מחייבת (כלל 23.7): שמות העורכים יופיעו אך ורק בתוך הסוגריים בסוף האזכור, לפני השנה. אין לכתוב אותם לפני שם הספר.\n`;
                      details += `══ השתמש בנתונים אלו לעיצוב אזכור לפי כלל 24.11. אם המחבר ריק או מסומן [חסר...], אל תמציא מחבר — סמן [חסר: מחבר]. סמן [חסר:...] לכל שדה שאינו מופיע. ══`;
                      articleHint = details;
                    } else {
                      // Journal / newspaper hint
                      let details = `\n\n══ נתוני מאמר שנמצאו בחיפוש ══\n`;
                      if (art.author) details += `מחבר: ${art.author}\n`;
                      else details += `מחבר: [חסר — לא אומת מול מקור]\n`;
                      details += `שם מאמר: ${art.articleTitle}\n`;
                      if (art.journalName) details += `כתב עת: ${art.journalName}\n`;
                      if (art.volume) details += `כרך: ${art.volume}\n`;
                      if (art.notebook) details += `חוברת: ${art.notebook}\n`;
                      if (art.firstPage) details += `עמוד ראשון: ${art.firstPage}\n`;
                      if (art.year) details += `שנה: ${art.year}\n`;
                      // Rule 24.9.2: if both years exist, instruct to use only Gregorian
                      if (art.year && art.hebrewYear) {
                        details += `הנחיה חשובה (כלל 24.9.2): מכיוון שקיימות גם שנה עברית וגם שנה לועזית, יש לציין רק את השנה הלועזית (${art.year}). אין לציין את השנה העברית.\n`;
                      }
                      if (art.hebrewYear && !art.year) details += `שנה עברית: ${art.hebrewYear}\n`;

                      // Special cases
                      if (art.journalName && /פרשת השבוע/.test(art.journalName)) {
                        details += `הנחיה מיוחדת: כלל 24.12.2 — ציין פרשה לפני השנה, ללא עמוד ראשון.\n`;
                      }
                      if (art.journalName && /משפט,?\s*חברה ותרבות/.test(art.journalName) && art.year && art.year < 2018) {
                        details += `הנחיה מיוחדת: כלל 24.12.1 — אזכר כמאמר בספר לפי כלל 24.11.\n`;
                      }
                      if (art.type === "newspaper" || art.newspaperSection) {
                        if (art.newspaperSection) details += `חלק בעיתון: ${art.newspaperSection}\n`;
                        if (art.newspaperDate) details += `תאריך פרסום: ${art.newspaperDate}\n`;
                        details += `הנחיה: עיתון יומי — שם כתב העת מודגש עם נקודתיים לפני שם החלק: **שם:חלק**\n`;
                      }

                      details += `══ השתמש בנתונים אלו לעיצוב אזכור לפי כלל 24. אם המחבר ריק או מסומן [חסר...], אל תמציא מחבר — סמן [חסר: מחבר]. סמן [חסר:...] לכל שדה שאינו מופיע. ══`;
                      articleHint = details;
                    }
                  } else {
                    console.log(`[article] Data unusable: found=${art.found}, title=${art.articleTitle}`);
                    articleHint = `\n\n══ חיפוש מאמר ══\nלא נמצאו נתונים מאומתים עבור "${articleQuery}".\nחובה להשתמש ב-[חסר:...] עבור שדות חסרים.\nאל תמציא נתונים ביבליוגרפיים.\n══`;
                  }
                } catch (e) {
                  console.error("[article] Failed to parse JSON:", e);
                  articleHint = `\n\n══ חיפוש מאמר ══\nלא נמצאו נתונים מאומתים עבור "${articleQuery}".\nחובה להשתמש ב-[חסר:...] עבור שדות חסרים.\n══`;
                }
                // ── Cross-type fallback: article → book search ──
                if (!articleHint || /חיפוש מאמר ══\nלא נמצאו/.test(articleHint)) {
                  const fb = await fallbackBiblioSearch(PERPLEXITY_API_KEY, articleQuery, "book");
                  console.log(`[article] fallback=book hit=${!!fb} kind=${fb?.kind || "none"}`);
                  if (fb) { articleHint = fb.hint; }
                }
              }
            } else {
              console.error("[article] Perplexity search failed:", artResp?.status);
            }
          }
        }
      } catch (e) {
        console.error("[article] search error:", e);
      }
    }

    // ── Government / Knesset decision (כלל 15) search via Perplexity ──
    // The "אחר" engine previously had no grounded search branch, so decisions
    // such as "החלטת הררי" were generated ungrounded. Search official
    // Knesset / government sources and pass verified fields to the drafter.
    let decisionHint = "";
    const isOtherClass = !!classMatch && /אחר/.test(classMatch[1]);
    const decisionShaped = /החלט(?:ה|ת|ות)\s|החלטת\s|מזכר|כינון חוקה/.test(userInput);
    if ((isOtherClass || decisionShaped) && !hasVerifiedCandidates) {
      try {
        const PERPLEXITY_API_KEY = Deno.env.get("PERPLEXITY_API_KEY");
        if (PERPLEXITY_API_KEY) {
          const decisionQuery = userInput
            .replace(/\[סיווג אוטומטי:\s*[^\]]+\]\s*/, "")
            .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "")
            .trim();

          if (decisionQuery.length > 2) {
            console.log(`[decision] Searching Perplexity for: ${decisionQuery}`);
            const decRun = await perplexityWithFallback(
              PERPLEXITY_API_KEY,
              {
                model: "sonar-pro",
                search_domain_filter: [
                  "knesset.gov.il",
                  "main.knesset.gov.il",
                  "fs.knesset.gov.il",
                  "gov.il",
                  "pmo.gov.il",
                  "reshumot.gov.il",
                ],
                messages: [
                  {
                    role: "system",
                    content: `אתה עוזר מחקר משפטי ישראלי. החזר JSON בלבד.
חפש החלטה רשמית של הכנסת / הממשלה / גוף ציבורי, לפי כלל 15 של כללי האזכור האחיד.
הפורמט:
{"found":true,"decidingBody":"שם הגוף המחליט המדויק","knessetTerm":"מספר הכנסת כמספר בלבד, אם ההחלטה היא של הכנסת","decisionNumber":"מספר ההחלטה אם קיים","decisionName":"שם ההחלטה המדויק","fullDate":"ד.מ.שנה","sourceUrl":"כתובת מקור רשמי"}
כללים מחייבים:
- אל תמציא מספר החלטה. אם לא מצאת מספר רשמי מפורש, החזר decisionNumber:"".
- אל תמציא שם גוף. אם ההחלטה התקבלה במליאת הכנסת, ציין "הכנסת".
- knessetTerm חייב להופיע במקור רשמי. אם אינו מופיע במפורש, החזר knessetTerm:"".
- התאריך חייב להופיע במקור רשמי.
- אם לא מצאת מקור רשמי, החזר {"found":false}.`,
                  },
                  {
                    role: "user",
                    content: `מצא את ההחלטה הרשמית: "${decisionQuery}". ציין את הגוף המחליט, מספר הכנסת (רק אם מופיע במקור רשמי), מספר ההחלטה (רק אם רשמי ומפורש), שם ההחלטה המדויק, ותאריך מלא.`,
                  },
                ],
              },
              "decision",
            );

            const decResp = decRun.resp;
            if (decResp && decResp.ok) {
              const decData = await decResp.json();
              const decContent = decData.choices?.[0]?.message?.content || "";
              const decCitations: string[] = Array.isArray(decData.citations) ? decData.citations : [];
              const trustedDecUrls = decCitations.filter((u) =>
                /(^|\.)knesset\.gov\.il|(^|\.)gov\.il|reshumot\.gov\.il/i.test(String(u)),
              );
              const decMatch = decContent.match(/\{[\s\S]*?\}/);
              if (decMatch) {
                try {
                  const dec = JSON.parse(decMatch[0]);
                  if (dec.found && dec.decisionName && trustedDecUrls.length > 0) {
                    // ── Knesset term: derived from the verified date, never
                    // taken from the model. A search-reported term that
                    // disagrees with the date is discarded and logged.
                    const verifiedDate = String(dec.fullDate || "").trim();
                    const derivedTerm = verifiedDate ? knessetTermForDate(verifiedDate) : null;
                    const reportedTerm = Number(String(dec.knessetTerm || "").replace(/\D/g, "")) || null;
                    if (reportedTerm && derivedTerm && reportedTerm !== derivedTerm) {
                      console.log(
                        `[decision] knesset_term_conflict reported=${reportedTerm} derived=${derivedTerm} date=${verifiedDate}`,
                      );
                    }
                    const provisional = verifiedDate ? isProvisionalCouncilDate(verifiedDate) : false;
                    const termLine = provisional
                      ? `גוף: מועצת המדינה הזמנית (כלל 8.2) — אין מספר כנסת.`
                      : derivedTerm
                      ? `מספר כנסת (נגזר מהתאריך המאומת — חובה להשתמש בדיוק בערך זה): ${knessetLabel(derivedTerm)}`
                      : `מספר כנסת: לא אומת — אסור לציין מספר כנסת כלשהו באזכור.`;

                    decisionHint =
                      `\n\n══ חיפוש החלטה רשמית (כלל 15) ══\n` +
                      `גוף מחליט: ${dec.decidingBody || "[חסר: גוף מחליט]"}\n` +
                      `${termLine}\n` +
                      `מספר החלטה: ${dec.decisionNumber || "[חסר: מספר החלטה]"}\n` +
                      `שם ההחלטה: ${dec.decisionName}\n` +
                      `תאריך: ${verifiedDate || "[חסר: תאריך]"}\n` +
                      `מקורות רשמיים: ${trustedDecUrls.slice(0, 3).join(" | ")}\n` +
                      `══ עצב את האזכור לפי כלל 15. אם מספר ההחלטה מסומן [חסר...], השמט אותו לחלוטין מהאזכור (כלל 15.2) ואל תמציא מספר. ` +
                      `אל תשנה ואל תמציא מספר כנסת — השתמש רק בערך שצוין לעיל, ואם לא אומת אל תציין מספר כנסת כלל. אל תמציא תאריך או שם גוף. ══`;
                  } else {
                    decisionHint =
                      `\n\n══ חיפוש החלטה רשמית (כלל 15) ══\n` +
                      `לא נמצאו נתונים מאומתים ממקור רשמי עבור "${decisionQuery}".\n` +
                      `אל תמציא מספר החלטה, מספר כנסת, תאריך או שם גוף. סמן [חסר:...] לכל שדה שאינו מאומת.\n══`;
                  }

                } catch (e) {
                  console.error("[decision] Failed to parse JSON:", e);
                }
              }
            } else {
              console.error("[decision] Perplexity search failed:", decResp?.status);
            }
          }
        }
      } catch (e) {
        console.error("[decision] search error:", e);
      }
    }

    const enhancedMessages = messages.map((m: { role: string; content: string }, i: number) => {

      if (i === messages.length - 1 && m.role === "user") {
        let content = m.content;
        if (caseLawOverrideLabel) {
          content = content
            .replace(/\[סיווג אוטומטי:\s*[^\]]+\]/, `[סיווג אוטומטי: ${caseLawOverrideLabel}]`)
            .replace(/\n?══ מנוע אזכור[\s\S]*?══════════════════════════════════\n?/m, "\n");
        }

        // Inject engine hint + verified source hints + case law search + legislation search + regulation search + book search + article search into the last user message
        const engineHint = extractEngineHint(content);
        const allHints = engineHint + (verifiedHint || "") + caseLawHint + legislationHint + regulationHint + bookHint + articleHint + decisionHint;
        if (allHints || content !== m.content) {
          return { ...m, content: content + allHints };
        }
      }
      return m;
    });

    if (citationBudget.unknown || !chargeModel(citationBudget)) {
      return completeResponse(new Response(JSON.stringify({
        content: "לא נשלחה קריאת מודל נוספת.",
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
    }
    let response: Response;
    try {
      response = await trackedFetch(
        "https://ai.gateway.lovable.dev/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${LOVABLE_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "google/gemini-2.5-flash",
            messages: [
              { role: "system", content: SYSTEM_PROMPT },
              ...enhancedMessages,
            ],
          }),
        },
        { stage: "formatter" },
      );
    } catch (error) {
      markBudgetUnknown(citationBudget);
      throw error;
    }
    if (response.status === 408 || response.status === 502 || response.status === 504) markBudgetUnknown(citationBudget);

    if (!response.ok) {
      if (response.status === 429) {
        const { refunded, status: failureStatus, receipt: failureReceipt } = await refundIfCharged("ai_gateway_429");
        return new Response(
          JSON.stringify({
            error: failureStatus === "failed" ? "AI_RATE_LIMITED" : "REQUEST_OUTCOME_UNKNOWN", refunded, status: failureStatus, requestId: creditRequestId, refund_receipt: failureReceipt,
            message: failureStatus === "failed" ? "מגבלת קצב זמנית של ספק ה-AI. הבקשה הסתיימה בכשל." : "תוצאת הבקשה עדיין אינה ידועה. החזר שימוש לא אושר.",
          }),
          { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      if (response.status === 402 || response.status === 403) {
        const { refunded, status: failureStatus, receipt: failureReceipt } = await refundIfCharged("ai_gateway_unavailable");
        console.error("[ai-gateway] blocked", response.status);
        return new Response(
          JSON.stringify({
            error: failureStatus === "failed" ? "AI_UNAVAILABLE" : "REQUEST_OUTCOME_UNKNOWN", refunded, status: failureStatus, requestId: creditRequestId, refund_receipt: failureReceipt,
            message: refunded
              ? "שירות ה-AI אינו זמין כרגע. יחידות השימוש הוחזרו."
              : "שירות ה-AI אינו זמין כרגע. מצב החיוב טרם אושר.",
          }),
          { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      const t = await response.text();
      console.error("AI gateway error:", response.status, t);
      const { refunded, status: failureStatus, receipt: failureReceipt } = await refundIfCharged("ai_gateway_error");
      return new Response(
        JSON.stringify({ error: failureStatus === "failed" ? "AI gateway error" : "REQUEST_OUTCOME_UNKNOWN", refunded, status: failureStatus, requestId: creditRequestId, refund_receipt: failureReceipt }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const data = await response.json();
    const providerMessage = data.choices?.[0]?.message;
    const rawContent = providerMessage?.content;
    // Provider-structured refusal is a terminal rejection only when no content
    // was delivered. A phrase inside a citation title is never refund evidence.
    if (typeof providerMessage?.refusal === "string" && providerMessage.refusal.trim() &&
        (rawContent == null || (typeof rawContent === "string" && !rawContent.trim()))) {
      const { refunded, status: failureStatus, receipt: failureReceipt } = await refundIfCharged("provider_refusal");
      return new Response(JSON.stringify({ error: failureStatus === "failed" ? "AI_REFUSED" : "REQUEST_OUTCOME_UNKNOWN", refunded, status: failureStatus, requestId: creditRequestId, refund_receipt: failureReceipt }), {
        status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (typeof rawContent !== "string" || !rawContent.trim()) {
      throw new Error("AI_RESPONSE_OUTCOME_UNKNOWN");
    }
    let content = sanitizeHallucinatedPublicationData(rawContent, {
      hasVerifiedCandidates,
      hasTrustedLegislationPage,
      messages,
      userInput,
    });
    content = fixHebrewYearPrefix(content);
    content = normalizeArticleYearByRule2492(content);
    // Rule 15: a Knesset term ordinal must match the decision date, or be
    // dropped when no date anchors it. The model must never assert a term.
    content = content
      .split("\n")
      .map((line) => {
        const r = normalizeKnessetTerm(line);
        if (r.action !== "none") {
          console.log(
            `[decision] knesset_term_${r.action} claimed=${r.claimed} resolved=${r.resolved}`,
          );
        }
        return r.text;
      })
      .join("\n");
    // Rule 1.10: Hebrew number ranges must be high→low (renders low on the right in RTL).
    content = normalizeHebrewNumberRanges(content);

    // Rule 24.11 / 23.7: editors belong inside the trailing parentheses, not
    // in the book-author slot before the book title.
    content = content
      .split("\n")
      .map((line) => normalizeEditorPlacement(line))
      .join("\n");
    content = ensureCitationTrailingPeriod(content);
    // Strip persona/preamble openings if the model regresses
    content = content.replace(
      /^\s*(?:["'״׳]?\s*)?(העוזר[^\n]*|המערכת[^\n]*מזהה[^\n]*|מכיוון שמדובר[^\n]*|אני\s+(?:מזהה|מבין|מבחין)[^\n]*|שלב\s*\d+[^\n]*)\n+/u,
      "",
    );

    if (typedPadiOutput && !typedPadiDraftMatches(typedPadiOutput.target, typedPadiOutput.evidence, content) &&
        !isUnstructuredCitationRefusal(content)) {
      const warning = typedPadiOutput.evidence.kind === "conflict"
        ? "נמצאו פרטי הכרעה סותרים לאותו תיק; לא הופק אזכור מאומת."
        : "פרטי הפרסום או שנת ההכרעה לא אומתו באזכור שהופק.";
      return completeResponse(new Response(JSON.stringify({ content: `${pastedContract.rawInput}\n⚠️ ${warning}` }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }));
    }

    if (isUnstructuredCitationRefusal(content)) {
      // This is not reliable proof of a refundable failure or useful delivery.
      // Preserve the claim for review without granting another execution.
      await usageGuard?.finish("unknown", "unstructured_refusal_requires_review");
      return new Response(JSON.stringify({
        error: "AI_RESPONSE_UNVERIFIED", status: "unknown", requestId: creditRequestId, refunded: false,
      }), { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const groundedJournalResultType = groundedBookFallback && buildGroundedHebrewJournalResultType(
      pastedContract.rawInput, content, groundedBookFallback,
    );
    return completeResponse(new Response(
      JSON.stringify(foreignLookupResult ? { content, foreignLookup: foreignLookupResult } :
        groundedJournalResultType ? { content, groundedJournalResultType } : { content }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    ), "legacy");
  } catch (e) {
    console.error("chat error:", e);
    // Transport failures, timeout and unexpected exceptions cannot establish
    // whether paid work completed. Never turn that uncertainty into a refund.
    await usageGuard?.finish("unknown", "citation_outcome_unknown");
    return new Response(
      JSON.stringify({ error: "REQUEST_OUTCOME_UNKNOWN", status: "unknown", requestId: creditRequestId, refunded: false,
        ...diagnosticEnvelope("server_exception") }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
}));
}


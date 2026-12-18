/**
 * legal-research-v2 — claim-specific temporal evidence selection.
 *
 * The temporal stage used to be shown a bounded PREFIX of up to four
 * current-law-capable documents. For a long statute the relevant provision can
 * sit 50k characters deep, so a section that was already span-verified looked
 * "absent from the supplied text" and the claim was gated as
 * `temporal_unresolved` (Batch 3 / Q29, סעיף 7ג of חוק רישוי עסקים).
 *
 * This module selects, per claim, the text the verifier actually relied on:
 * the verified span (with a little surrounding context), plus the located
 * statute-section window when the claim names a section, and only then a
 * bounded prefix. It does NOT decide temporal status and does NOT relax any
 * gate — it only fixes WHICH text the temporal model reads.
 */

import type { EvidenceSource, VerifiedClaim } from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import { locateSection, normalizeSectionToken } from "../evidence/sectionLocator.ts";
import { canonicalDocketIdsOf, detectStatuteSections } from "../shared/primitives.ts";
import { isCurrentLawCapable } from "./temporalValidity.ts";
import { intactJointSupport } from "./jointIntegrity.ts";

export const TEMPORAL_EVIDENCE_LIMITS = {
  /** Supporting sources inspected per claim. */
  MAX_SOURCES_PER_CLAIM: 3,
  /** Excerpts handed to the model per claim. */
  MAX_EXCERPTS_PER_CLAIM: 6,
  /** Hard ceiling per excerpt — a full body is never injected. */
  MAX_CHARS_PER_EXCERPT: 2_500,
  /** Context kept around a verified span. */
  SPAN_CONTEXT: 700,
  /** Section window requested from the locator. */
  SECTION_WINDOW: 1_800,
  /** Section tokens resolved per claim. */
  MAX_SECTIONS_PER_CLAIM: 2,
  /** Fallback prefix when no claim-specific text exists. */
  PREFIX_CHARS: 2_500,
};

export type TemporalExcerptKind = "verified_span" | "statute_section" | "source_prefix" | "countercheck" | "commencement";

export interface TemporalExcerpt {
  source_id: string;
  title: string;
  url?: string;
  kind: TemporalExcerptKind;
  /** Section token when `kind === "statute_section"`. */
  section?: string;
  /** Packet-local labels only, so members cannot be mistaken for individual proof. */
  joint_group?: number;
  text: string;
}

export interface ClaimTemporalEvidence {
  claim_id: string;
  excerpts: TemporalExcerpt[];
  /** Sources actually represented in `excerpts`. */
  source_ids: string[];
  /** True when nothing claim-specific was available and a prefix was used. */
  fallback_prefix: boolean;
}

const SECTION_RE = /סעיף\s*(\d{1,3}[א-ת]?(?:\s*\([^)]{1,4}\))?)/gu;

/** Statute section tokens named by a claim ("סעיף 7ג", "סעיף 13(א)"). */
export function extractSectionTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text ?? "").matchAll(SECTION_RE)) {
    const token = normalizeSectionToken(m[1]);
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

function clip(text: string, max = TEMPORAL_EVIDENCE_LIMITS.MAX_CHARS_PER_EXCERPT): string {
  const t = (text ?? "").trim();
  return t.length > max ? t.slice(0, max) : t;
}

/** The verified span plus a little surrounding body context, when locatable. */
function spanExcerpt(source: EvidenceSource, span: string): string {
  const body = source.extracted_text ?? "";
  const raw = (span ?? "").trim();
  if (!raw) return "";
  const idx = body.indexOf(raw);
  if (idx < 0) return clip(raw);
  const pad = TEMPORAL_EVIDENCE_LIMITS.SPAN_CONTEXT;
  const from = Math.max(0, idx - pad);
  const to = Math.min(body.length, idx + raw.length + pad);
  return clip(body.slice(from, to));
}

/** Bounded prefix of a source — the old behaviour, kept as last resort only. */
export function prefixExcerpt(source: EvidenceSource): TemporalExcerpt {
  return {
    source_id: source.source_id,
    title: source.title,
    url: source.url,
    kind: "source_prefix",
    text: clip(source.extracted_text ?? "", TEMPORAL_EVIDENCE_LIMITS.PREFIX_CHARS),
  };
}

/**
 * An explicitly linked official change may qualify a claim even if the memo
 * only cites the older source. These excerpts can challenge, never establish
 * current law. Require a typed docket or both statute and exact section in
 * the same small window. Neither a matching number nor a search title counts.
 */
function findCounterchecks(
  claim: VerifiedClaim, supporting: EvidenceSource[], store: EvidenceStore, limit: number,
): TemporalExcerpt[] {
  if (limit <= 0) return [];
  const dockets = new Set(canonicalDocketIdsOf(claim.proposition));
  if (!dockets.size) {
    for (const s of supporting) {
      if (s.body_identity && !s.body_identity.ambiguous) {
        for (const id of s.body_identity.primary_docket_ids) dockets.add(id);
      }
    }
  }
  const statutes = detectStatuteSections(claim.proposition)
    .filter(r => claim.proposition.includes(r.statute_title_he));
  if (!dockets.size && !statutes.length) return [];
  const out: TemporalExcerpt[] = [];
  for (const source of store.readable?.() ?? []) {
    if (source.user_document || source.origin === "user_document" ||
        supporting.some(s => s.source_id === source.source_id) || !isCurrentLawCapable(source, claim)) continue;
    const body = source.extracted_text;
    if (!statutes.length && !(source.body_identity?.body_docket_ids ?? canonicalDocketIdsOf(body))
      .some(id => dockets.has(id))) continue;
    const changes = /(?:בוטל|שונ[תה]|צומצמ|צמצמ|סויג|הוגבל|נהפכ|נהפך|לא תחול|אין להחיל|אין עוד תחולה|תיקון מס|במקום|תחילתו של|הוראות מעבר)/gu;
    for (const m of body.matchAll(changes)) {
      const local = body.slice(Math.max(0, m.index! - 240), m.index! + 240);
      const related = (dockets.size && canonicalDocketIdsOf(local).some(id => dockets.has(id))) ||
        statutes.some(r => local.includes(r.statute_title_he) &&
          extractSectionTokens(local).includes(r.section));
      if (!related) continue;
      out.push({
        kind: "countercheck", source_id: source.source_id, url: source.url,
        title: source.title, text: body.slice(Math.max(0, m.index! - 460), m.index! + 540),
      });
      break;
    }
    if (out.length === limit) break;
  }
  return out;
}

/**
 * Build the bounded temporal evidence packet for ONE claim, from the sources
 * that actually supported it and any bounded, explicitly linked challenges.
 * Returns an empty packet when the claim has no
 * current-law-capable supporting source for its jurisdiction/topic — the caller
 * then marks that claim unresolved.
 */
export function buildClaimTemporalEvidence(
  claim: VerifiedClaim,
  store: EvidenceStore,
  dated = false,
): ClaimTemporalEvidence {
  const excerpts: TemporalExcerpt[] = [];
  const sourceIds: string[] = [];
  const sections = extractSectionTokens(claim.proposition).slice(
    0,
    TEMPORAL_EVIDENCE_LIMITS.MAX_SECTIONS_PER_CLAIM,
  );

  const refs = claim.sources ?? [];
  // Reserve every member before optional supporting references. A single
  // document may supply several jointly verified excerpts, but it occupies
  // only one source slot. A prefix is never a substitute for a lost member.
  const joint = refs.filter(r => r.joint_support !== undefined);
  const empty = (): ClaimTemporalEvidence => ({
    claim_id: claim.claim_id, excerpts: [], source_ids: [], fallback_prefix: false,
  });
  if (joint.length && (joint.length > TEMPORAL_EVIDENCE_LIMITS.MAX_EXCERPTS_PER_CLAIM ||
      !intactJointSupport(refs))) return empty();
  const groupIds = [...new Set(joint.map(r => r.joint_support!.group_id))];
  const ordered = joint.length ? [...joint, ...refs.filter(r => !r.joint_support)] : refs;
  const capableOwn: EvidenceSource[] = [];
  for (const ref of ordered) {
    const source = store.get(ref.source_id);
    if (!source || !isCurrentLawCapable(source, claim)) {
      if (ref.joint_support) return empty();
      continue;
    }
    if (ref.joint_support) {
      if (source.source_id !== ref.source_id || source.user_document || source.origin === "user_document" ||
          ref.verified_span.length > TEMPORAL_EVIDENCE_LIMITS.MAX_CHARS_PER_EXCERPT) return empty();
      const at = source.extracted_text.indexOf(ref.verified_span);
      if (at < 0 || source.extracted_text.indexOf(ref.verified_span, at + 1) >= 0) return empty();
    }
    if (!joint.length || !capableOwn.some(s => s.source_id === source.source_id)) {
      if (capableOwn.length === TEMPORAL_EVIDENCE_LIMITS.MAX_SOURCES_PER_CLAIM) {
        if (ref.joint_support) return empty();
        break;
      }
      capableOwn.push(source);
    }

    const local: TemporalExcerpt[] = [];
    const tokens = sections.length
      ? sections
      : extractSectionTokens(ref.locator ?? "").slice(
        0,
        TEMPORAL_EVIDENCE_LIMITS.MAX_SECTIONS_PER_CLAIM,
      );

    for (const token of tokens) {
      const located = locateSection(source.extracted_text ?? "", token, {
        window: TEMPORAL_EVIDENCE_LIMITS.SECTION_WINDOW,
        max: 1,
      });
      if (located.found && located.windows.length) {
        local.push({
          source_id: source.source_id,
          title: source.title,
          url: source.url,
          kind: "statute_section",
          section: located.section,
          text: clip(located.windows[0]),
        });
      }
    }

    // A context window can be identical for adjacent quotations, or clip
    // the end of a long quote. Keep joint quotations distinct and exact.
    const span = ref.joint_support ? ref.verified_span : spanExcerpt(source, ref.verified_span);
    if (span) {
      local.push({
        source_id: source.source_id,
        title: source.title,
        url: source.url,
        kind: "verified_span",
        ...(ref.joint_support ? { joint_group: groupIds.indexOf(ref.joint_support.group_id) + 1 } : {}),
        text: span,
      });
    }

    if (local.length) {
      excerpts.push(...local);
      if (!sourceIds.includes(source.source_id)) sourceIds.push(source.source_id);
    }
    if (!joint.length && capableOwn.length === TEMPORAL_EVIDENCE_LIMITS.MAX_SOURCES_PER_CLAIM) break;
  }

  // Same-source fallback: the claim HAS a current-law-capable supporting
  // source, but no precise section/span excerpt could be produced. Use a
  // bounded prefix of THAT source only — never an unrelated source.
  if (!excerpts.length && capableOwn.length) {
    for (const source of capableOwn) {
      excerpts.push(prefixExcerpt(source));
      if (!sourceIds.includes(source.source_id)) sourceIds.push(source.source_id);
    }
    return {
      claim_id: claim.claim_id,
      excerpts: excerpts.slice(0, TEMPORAL_EVIDENCE_LIMITS.MAX_EXCERPTS_PER_CLAIM),
      source_ids: sourceIds,
      fallback_prefix: true,
    };
  }

  // Keep verified quotations from every supporting source ahead of optional
  // section windows. Counterevidence cannot displace the supporting quotes.
  const spans = excerpts.filter(e => e.kind === "verified_span");
  const extra = excerpts.filter(e => e.kind !== "verified_span");
  const challenges = spans.length ? findCounterchecks(claim, capableOwn, store,
    TEMPORAL_EVIDENCE_LIMITS.MAX_SOURCES_PER_CLAIM - sourceIds.length) : [];
  // Commencement and transition clauses are often at the very end, far
  // outside the window of the operative provision. Keep the packet capped.
  const timing: TemporalExcerpt[] = [];
  if (dated) {
    for (const source of new Set(capableOwn)) {
      const body = source.extracted_text;
      const marker = /תחילת[והןם] של |תחילה ותחולה|הוראות מעבר|ייכנס לתוקף ביום|תחילתו ביום/u.exec(body);
      if (!marker || spans.some(e => e.source_id === source.source_id && e.text.includes(marker[0]))) continue;
      timing.push({ source_id: source.source_id, title: source.title, url: source.url,
        kind: "commencement", text: body.slice(Math.max(0, marker.index - 120), marker.index + 880) });
    }
  }
  // Never drop an identified challenge or commencement clause to make a
  // composite claim fit. An empty packet is unresolved in assessTemporalValidity.
  if (joint.length && spans.length + challenges.length + timing.length >
      TEMPORAL_EVIDENCE_LIMITS.MAX_EXCERPTS_PER_CLAIM) return empty();
  const selected = [...spans, ...challenges, ...timing, ...extra].slice(0, TEMPORAL_EVIDENCE_LIMITS.MAX_EXCERPTS_PER_CLAIM);
  return {
    claim_id: claim.claim_id,
    excerpts: selected,
    source_ids: [...new Set(selected.map(e => e.source_id))],
    fallback_prefix: false,
  };
}

/** Render one claim's packet for the model — claim_id → its own excerpts only. */
export function renderClaimEvidence(ev: ClaimTemporalEvidence): string {
  const rows = ev.excerpts.map((e) => {
    const label = e.joint_group
      ? `ראיה משולבת ${e.joint_group}, בחן את כל הקטעים בקבוצה יחד`
      : e.kind === "statute_section"
      ? `סעיף ${e.section} מתוך המקור`
      : e.kind === "verified_span"
      ? "קטע מאומת מתוך המקור"
      : e.kind === "commencement"
      ? "בדיקת תחילה, תחולה והוראות מעבר"
      : e.kind === "countercheck"
      ? "בדיקת סתירה בלבד, אינה אסמכתה חיובית"
      : "פתיח המקור";
    return `[${label}] מקור ${e.source_id} | ${e.title.slice(0, 120)} | ${e.url ?? ""}\n${e.text}`;
  });
  return rows.join("\n\n");
}

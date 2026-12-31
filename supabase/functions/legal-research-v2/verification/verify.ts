/**
 * legal-research-v2 — the ONE verification layer. Exactly four checks:
 *
 *   1. IDENTITY   — is the fetched text the claimed document? (deterministic)
 *   2. BODY READ  — did we actually read a real document? (deterministic)
 *   3. SPAN       — is the quoted span verbatim in that body? (deterministic)
 *   4. SUPPORT    — per-excerpt entailment, then an optional joint check for complementary excerpts.
 *
 * Anything rejected here never reaches the drafter.
 */

import type {
  AuthorityPromotionTelemetry,
  EvidenceSource,
  RejectedPair,
  ResearchMemo,
  SupportVerdict,
  VerificationStage,
  VerificationOutcome,
  VerificationPairTrace,
  VerifiedClaim,
  VerifiedSourceRef,
} from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { UsageLedger } from "../shared/model.ts";
import {
  buildSectionVariants,
  canonicalDocketIdsOf,
  normalizeDocketText,
} from "../shared/primitives.ts";
import { bodyIdentityOf } from "../evidence/evidenceStore.ts";
import { judgmentIndex } from "../evidence/judgmentPassages.ts";
import { judgmentCitationMetadata } from "../shared/judgmentCitation.ts";
import { attributionFailure, locateEvidence } from "./locatedEvidence.ts";
import { verifyJointSupport, type CheckedPair } from "./jointSupport.ts";
import { isTemporallySensitive } from "./temporalValidity.ts";
import { createSpanMatcher } from "./spanMatch.ts";
import { verifySupport, type SupportInput } from "./supportVerifier.ts";
import type { ApplicationAnchors } from "./d5Applications.ts";
import { uniqueById } from "./uniqueById.ts";
import {
  isLegalPropositionClaim,
  locatorForOffset,
  userDocumentCitationTitle,
  userDocumentIsAuthority,
} from "../../_shared/userDocumentsCore.ts";

export interface ExpectedIdentity {
  dockets: string[];
  statutes: Array<{ statute: string; section: string | null }>;
}

export interface IdentityCheck {
  ok: boolean;
  detail: string;
}

/**
 * CHECK 1 — identity.
 *
 * Only applies where the run carries an explicit identity obligation AND the
 * source claims to be that authority. A source with no identity claim is not
 * rejected here (check 2 and 3 still govern it).
 */
export function checkIdentity(
  source: EvidenceSource,
  expected: ExpectedIdentity,
): IdentityCheck {
  // body_only_identity_v1: a title/filename/discovery label may CLAIM an
  // identity; only the extracted body may CONFIRM it. The title is therefore
  // read for the claim side only and never enters the corroboration text.
  const body = source.extracted_text ?? "";
  const bodyCanonical = source.body_identity?.body_docket_ids ??
    canonicalDocketIdsOf(body);
  for (const docket of expected.dockets) {
    const inTitle = normalizeDocketText(source.title).includes(normalizeDocketText(docket));
    if (!inTitle) continue;
    const expectedIds = canonicalDocketIdsOf(docket);
    const inBody = expectedIds.some((id) => bodyCanonical.includes(id)) ||
      normalizeDocketText(body).includes(normalizeDocketText(docket));
    if (!inBody) {
      return { ok: false, detail: `title claims ${docket} but the body does not contain it` };
    }
    return { ok: true, detail: `docket ${docket} confirmed in body` };
  }
  for (const st of expected.statutes) {
    const claimsStatute = source.title.includes(st.statute);
    if (!claimsStatute) continue;
    if (!body.includes(st.statute)) {
      return { ok: false, detail: `title claims ${st.statute} but the body does not contain it` };
    }
    if (st.section) {
      const variants = buildSectionVariants(st.section);
      const hasSection = variants.some((v) => body.includes(v)) ||
        (source.body_identity?.sections ?? []).includes(st.section);
      if (!hasSection) {
        return { ok: false, detail: `statute body does not contain section ${st.section}` };
      }
    }
    return { ok: true, detail: `statute ${st.statute} confirmed in body` };
  }
  return { ok: true, detail: "no explicit identity claim to contradict" };
}

/**
 * Authority promotion for an uploaded document, from body identity only.
 * Returns the decision plus the telemetry row (never user-facing).
 */
export function assessUserDocumentAuthority(
  source: EvidenceSource,
  expected: ExpectedIdentity,
): { ok: boolean; telemetry: AuthorityPromotionTelemetry } {
  const expected_docket_ids = [
    ...new Set(expected.dockets.flatMap((d) => canonicalDocketIdsOf(d))),
  ];
  const bodyIdentity = source.body_identity ??
    bodyIdentityOf(source.extracted_text ?? "", {
      identity_zone_chars: source.user_document?.page_map?.[0]?.end,
    });
  const decision = userDocumentIsAuthority(bodyIdentity, {
    docket_ids: expected_docket_ids,
    statutes: expected.statutes,
  });
  return {
    ok: decision.ok,
    telemetry: {
      source_id: source.source_id,
      origin: source.origin,
      expected_docket_ids,
      expected_statutes: expected.statutes.map((s) => s.statute),
      primary_docket_ids: bodyIdentity.primary_docket_ids,
      body_docket_ids: bodyIdentity.body_docket_ids,
      identity_zone_chars: bodyIdentity.identity_zone_chars,
      reversed_pdf_detected: bodyIdentity.reversed_pdf_detected,
      accepted: decision.ok,
      reason: decision.reason,
    },
  };
}



/** CHECK 2 — body read. */
export function checkBodyRead(source: EvidenceSource | null): IdentityCheck {
  if (!source) return { ok: false, detail: "source_id not in the evidence store" };
  if (source.fetch_status !== "ok") return { ok: false, detail: source.fetch_error ?? "fetch failed" };
  if (source.text_length < 400) return { ok: false, detail: "no meaningful extracted text" };
  if (!source.is_actual_document) {
    return { ok: false, detail: source.not_document_reason ?? "not an actual document" };
  }
  return { ok: true, detail: `read ${source.text_length} chars` };
}

/** Never fall back to a model's page number. Use the same matching policy
 * as verification, including PDF line breaks. Omit ambiguous/cross-page hits. */
function verifiedUploadLocator(
  source: EvidenceSource,
  span: string,
  match: ReturnType<typeof createSpanMatcher>,
): string | undefined {
  const doc = source.user_document;
  if (!doc) return undefined;
  let locator: string | undefined;
  for (const p of doc.page_map) {
    if (p.start < 0 || p.end > source.extracted_text.length || p.end <= p.start) continue;
    if (!match(source.extracted_text.slice(p.start, p.end), span).matched) continue;
    if (locator) return undefined;
    locator = locatorForOffset({ kind: doc.kind, pages: [{ ...p, text: "" }] }, p.start);
  }
  return locator;
}
interface D5Review {
  application_candidates: Array<ApplicationAnchors & { claim_id: string; source_id: string; reason: string }>;
}

export async function verifyMemo(opts: {
  memo: ResearchMemo;
  store: EvidenceStore;
  expected: ExpectedIdentity;
  model: string;
  usage: UsageLedger;
  allowJoint?: boolean;
  /** Synthetic question in the private D5 observer only. */
  d5Question?: string;
}): Promise<VerificationOutcome & { d5_review?: D5Review }> {
  const rejected: RejectedPair[] = [];
  const pair_trace = new Map<string, VerificationPairTrace>();
  const reject = (id: string, rejection: RejectedPair) => {
    rejected.push(rejection);
    pair_trace.set(id, { ...pair_trace.get(id), rejection });
  };
  const authority_promotions: AuthorityPromotionTelemetry[] = [];
  const counters: VerificationOutcome["counters"] = {
    total_evidence_pairs: 0,
    identity_verified_pairs: 0,
    span_verified_pairs: 0,
    support_verdicts: { supports: 0, supports_partially: 0, does_not_support: 0 } as Record<
      SupportVerdict,
      number
    >,
  };

  // True per-stage funnel: how far each source actually got, independent of
  // whether it ended up in the final pack. Observability only — no stage below
  // changes any acceptance decision.
  const per_source: NonNullable<VerificationOutcome["per_source"]> = {};
  const stageOf = (id: string) =>
    per_source[id] ??= { readable: false, identity: false, span: false, support: false };
  const fail = (id: string, stage: VerificationStage, code: string, detail: string) => {
    const st = stageOf(id);
    st.terminal_stage = stage;
    st.rejection_code = code;
    st.rejection_detail = detail.slice(0, 240);
  };

  const survivors: CheckedPair[] = [];

  // Pass-scoped: normalized/dense body forms reused across spans, keyed by text.
  const spanMatcher = createSpanMatcher();
  const indexes = new Map<string, ReturnType<typeof judgmentIndex>>();
  const metadata = new Map<string, ReturnType<typeof judgmentCitationMetadata>>();
  const claimsById = uniqueById(opts.memo.claims, (c) => c.claim_id);
  for (const claim of opts.memo.claims) {
    for (const ev of claim.evidence) {
      counters.total_evidence_pairs += 1;
      const pair_id = `${claim.claim_id}|${ev.source_id}|${counters.total_evidence_pairs}`;
      if (!claim.claim_id.trim() || !claimsById.has(claim.claim_id)) {
        reject(pair_id, {
          claim_id: claim.claim_id,
          source_id: ev.source_id,
          reason: "identity_mismatch",
          detail: "ambiguous claim_id: assign one distinct id to each proposition",
          stage: "identity",
        });
        continue;
      }
      const source = opts.store.get(ev.source_id);

      // CHECK 2 first: without a real body nothing else is meaningful.
      const body = checkBodyRead(source);
      if (!body.ok || !source) {
        const reason = !source
          ? "unknown_source_id"
          : source.fetch_status !== "ok"
          ? "fetch_failed"
          : source.text_length < 400
          ? "empty_body"
          : "not_actual_document";
        reject(pair_id, {
          claim_id: claim.claim_id,
          source_id: ev.source_id,
          reason,
          detail: body.detail,
          stage: "readable",
        });
        fail(ev.source_id, "readable", reason, body.detail);
        continue;
      }
      const st = stageOf(source.source_id);
      st.readable = true;

      // CHECK 1 — identity.
      const identity = checkIdentity(source, opts.expected);
      st.identity_basis = identity.detail.slice(0, 240);
      if (!identity.ok) {
        reject(pair_id, {
          claim_id: claim.claim_id,
          source_id: ev.source_id,
          reason: "identity_mismatch",
          detail: identity.detail,
          stage: "identity",
        });
        fail(ev.source_id, "identity", "identity_mismatch", identity.detail);
        continue;
      }
      st.identity = true;
      counters.identity_verified_pairs += 1;

      // CHECK 1b — user-document claim type (v2_attachments_v1).
      // A private uploaded file proves what IT says. It becomes legal
      // authority only when its own body corroborates an authority the run
      // explicitly asked about (uploaded judgment / statute). The filename
      // never qualifies, and no gate below is relaxed for attachments.
      if (source.origin === "user_document" && isLegalPropositionClaim(claim.proposition)) {
        const authority = assessUserDocumentAuthority(source, opts.expected);
        if (!authority_promotions.some((t) => t.source_id === source.source_id)) {
          authority_promotions.push(authority.telemetry);
        }
        if (!authority.ok) {
          const detail =
            `private user document cannot establish a proposition of law (${authority.telemetry.reason})`;
          reject(pair_id, {
            claim_id: claim.claim_id,
            source_id: ev.source_id,
            reason: "user_document_not_legal_authority",
            detail,
            stage: "identity",
          });
          fail(ev.source_id, "identity", "user_document_not_legal_authority", detail);
          continue;
        }
      }

      // CHECK 3 — verbatim span.
      const span = spanMatcher(source.extracted_text, ev.quoted_span ?? "");
      if (span.matched && !indexes.has(source.source_id)) {
        indexes.set(source.source_id, judgmentIndex(source.extracted_text));
        if (!source.user_document) metadata.set(source.source_id, judgmentCitationMetadata(
          source.extracted_text, source.bibliographic, source.pdf_extraction,
        ));
      }
      const evidence = span.matched ? locateEvidence(source.extracted_text, span, indexes.get(source.source_id)) : null;
      if (!evidence) {
        const reason = span.status === "too_short" ? "span_too_short" : "span_not_found";
        const detail = span.matched ? "ambiguous quotation: provide a unique verbatim body excerpt" : span.detail;
        reject(pair_id, {
          claim_id: claim.claim_id,
          source_id: ev.source_id,
          reason,
          detail,
          stage: "span",
        });
        fail(ev.source_id, "span", reason, detail);
        continue;
      }
      const caption = metadata.get(source.source_id)?.judgment;
      if (caption) {
        if (!evidence.judgment) {
          evidence.judgment = { role: "unknown", bound: false };
          evidence.locator = undefined;
        }
        evidence.judgment.caption = caption;
      }
      st.span = true;
      counters.span_verified_pairs += 1;

      survivors.push({
        pair_id,
        claim_id: claim.claim_id,
        source,
        ...evidence,
      });
    }
  }

  // CHECK 4 — individual verdicts remain separate from joint support.
  const inputs: SupportInput[] = survivors.map((s) => ({
    pair_id: s.pair_id,
    proposition: claimsById.get(s.claim_id)!.proposition,
    span: s.span,
    context: s.context,
    judgment: s.judgment,
    locator: s.source.user_document ? undefined : s.locator,
  }));
  const { verdicts, error } = await verifySupport(inputs, {
    model: opts.model, usage: opts.usage, d5Question: opts.d5Question,
  });
  const verdictById = uniqueById(verdicts, (v) => v.pair_id);
  const d5_review: D5Review | undefined = opts.d5Question !== undefined ? { application_candidates: [] } : undefined;

  // A hypothetical premise can never complete a partial citation, even
  // indirectly via joint support or the alternative-bases review below.
  const jointPairs = d5_review ? survivors.filter(s => !verdictById.get(s.pair_id)?.d5_application) : survivors;
  const joint = opts.allowJoint && !error
    ? await verifyJointSupport(claimsById, jointPairs, verdictById, opts)
    : undefined;
  if (joint) {
    counters.joint_groups_checked = joint.checked;
    counters.joint_groups_accepted = joint.accepted;
    counters.joint_batch_failed = joint.failed;
  }

  const byClaim = new Map<string, VerifiedSourceRef[]>();
  for (const s of survivors) {
    const { pair_id } = s;
    const group = joint?.outcomes.get(pair_id);
    const trace: VerificationPairTrace = {
      span: s.span, locator: s.source.user_document ? undefined : s.locator, joint_verdict: group?.verdict,
    };
    pair_trace.set(pair_id, trace);
    let v = verdictById.get(s.pair_id);
    if (!v) {
      const detail = error ?? "missing or duplicate verdict for this pair";
      reject(pair_id, {
        claim_id: s.claim_id,
        source_id: s.source.source_id,
        reason: "verifier_unavailable",
        detail,
        stage: "support",
      });
      fail(s.source.source_id, "support", "verifier_unavailable", detail);
      continue;
    }
    if (v.support === "supports" || v.d5_application) {
      const failure = attributionFailure(s, claimsById.get(s.claim_id)!.proposition, v.judicial_basis);
      if (failure) {
        v = { ...v, support: "does_not_support", reason: failure };
        verdictById.set(s.pair_id, v);
      } else if (v.d5_application && !isTemporallySensitive(claimsById.get(s.claim_id)!)) {
        d5_review?.application_candidates.push({
          claim_id: s.claim_id, source_id: s.source.source_id, reason: v.reason, ...v.d5_application,
        });
      }
    }
    trace.verdict = v.support;
    counters.support_verdicts[v.support] += 1;
    if (v.support !== "supports" && !group?.membership) {
      // The individual quote does not prove the claim and there is no
      // independently confirmed complete set of excerpts for this source.
      const detail = v.support === "supports_partially"
        ? `supports_partially: ${v.reason}. צמצם או פצל את הטענה ואמת כל חלק מחדש.`
        : v.reason;
      reject(pair_id, {
        claim_id: s.claim_id,
        source_id: s.source.source_id,
        reason: "support_does_not_support",
        detail,
        stage: "support",
      });
      fail(s.source.source_id, "support", "support_does_not_support", detail);
      continue;
    }
    stageOf(s.source.source_id).support = true;

    const list = byClaim.get(s.claim_id) ?? [];
    const ud = s.source.user_document;
    // User documents cite as "<file title> שצורף, עמ' N" with a deterministic
    // page/section locator and no expiring signed URL.
    const isUploadedAuthority = !!ud &&
      assessUserDocumentAuthority(s.source, opts.expected).ok;
    const meta = metadata.get(s.source.source_id);
    const ref: VerifiedSourceRef = {
      source_id: s.source.source_id,
      display_title: ud && !isUploadedAuthority
        ? userDocumentCitationTitle(ud.file_name)
        : meta?.judgment && meta.title ? meta.title : s.source.title,
      url: ud ? undefined : s.source.url,
      verified_span: s.span,
      locator: ud ? verifiedUploadLocator(s.source, s.span, spanMatcher) : s.locator,
      // This is support from the source as a whole. Each joint member
      // carries its own original verdict and cannot be used independently.
      support: "supports",
      ...(group?.membership ? { joint_support: group.membership } : {}),
      ...(s.judgment ? { judicial_basis: group?.role ?? v.judicial_basis ?? "unknown" } : {}),
      // Identification/attribution only — never evidence of a proposition.
      bibliographic: meta,
    };
    trace.accepted = ref;
    trace.locator = ref.locator;
    list.push(ref);
    byClaim.set(s.claim_id, list);

  }

  const claims: VerifiedClaim[] = [];
  const unsupported = [];
  for (const c of opts.memo.claims) {
    const sources = byClaim.get(c.claim_id) ?? [];
    if (sources.length) {
      claims.push({
        claim_id: c.claim_id,
        proposition: c.proposition,
        importance: c.importance,
        current_state_claim: c.current_state_claim === true,
        support_status: "supported",
        sources,
      });
    } else {
      unsupported.push({
        claim_id: c.claim_id,
        proposition: c.proposition,
        importance: c.importance,
        reasons: [
          ...new Set(
            rejected.filter((r) => r.claim_id === c.claim_id).map((r) => `${r.reason}: ${r.detail}`),
          ),
        ].slice(0, 4),
      });
    }
  }

  // A joint inference is sometimes submitted as a new fact, with the very
  // same source passages as two independently proven premises. Offer these
  // premises for *review*, without upgrading partial support to evidence.
  const review_bases = new Map<string, string[]>();
  for (const { claim_id } of unsupported) {
    const original = claimsById.get(claim_id);
    if (!original || isTemporallySensitive(original) || !original.evidence.length) continue;
    const pairs = jointPairs.filter(s => s.claim_id === claim_id);
    if (pairs.length !== original.evidence.length || isLegalPropositionClaim(original.proposition)) continue;
    // An edit or a drafting risk is absent by definition from the uploaded
    // document. A negative *individual* verdict can lead to joint review
    // only for this explicit task, using two distinct, independently proven
    // excerpts of the same upload. No negative web verdict is reusable.
    const documentSynthesis = pairs.length >= 2 &&
      /הערכת סיכון|סיכון ניסוח|הצעת (?:עריכה|ניסוח)|נוסח (?:חלופי )?מוצע/u.test(original.proposition) &&
      pairs.every(p => p.source.origin === "user_document" && !!p.source.user_document &&
        p.source.source_id === pairs[0].source.source_id) &&
      new Set(pairs.map(p => p.span)).size >= 2;
    if (!pairs.every(p => {
      const finding = verdictById.get(p.pair_id)?.support;
      return finding === "supports_partially" || (documentSynthesis && finding === "does_not_support");
    })) continue;
    const bases = pairs.map(p => claims.filter(c => c.sources.some(s =>
      !s.joint_support && s.source_id === p.source.source_id && s.verified_span === p.span && s.support === "supports"
    )).map(c => c.claim_id));
    if (bases.every(ids => ids.length > 0)) {
      review_bases.set(claim_id, [...new Set(bases.flat())]);
    }
  }
  return {
    ...(d5_review ? { d5_review } : {}),
    pair_trace,
    review_bases,
    pack: { claims, unsupported_claims: unsupported },
    rejected,
    per_source,
    counters,
    authority_promotions,
  };
}

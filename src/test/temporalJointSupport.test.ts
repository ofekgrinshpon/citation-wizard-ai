import { describe, expect, it, vi } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import type { VerifiedClaim, VerifiedSourceRef } from "../../supabase/functions/legal-research-v2/types.ts";
import {
  buildClaimTemporalEvidence, renderClaimEvidence, TEMPORAL_EVIDENCE_LIMITS,
} from "../../supabase/functions/legal-research-v2/verification/temporalEvidence.ts";
import { assessTemporalValidity, applyTemporalGate } from "../../supabase/functions/legal-research-v2/verification/temporalValidity.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", () => ({
  chat: vi.fn(), parseJsonLoose: JSON.parse, newUsageLedger: () => ({}),
}));

// Synthetic provisions. Use a registry title to exercise the real countercheck matcher.
const parts = [
  "בקשה תוגש בידי מי שרשום במאגר",
  "המבקש יצרף טופס חתום לבקשה",
  "המועד להגשה יהיה בתוך שלושים ימים",
  "קיימת אפשרות לבקש הארכה מטעמים מיוחדים",
];
const doc = (spans: string[]) => "חוק החברות\n" + spans.map((s, i) => (i + 1) + ". " + s).join("\n");
const dateClause = "תחילתו של חוק זה ביום 1.1.2024";
const official = "https://main.knesset.gov.il/";
async function add(store: EvidenceStore, extracted_text: string, id = 1, host = official) {
  await store.append({
    origin: "web", title: "חוק החברות", url: host + id, extracted_text,
    fetch_status: "ok", is_actual_document: true,
  });
}
function claim(spans: string[]): VerifiedClaim {
  return {
    claim_id: "C1", importance: "core", support_status: "supported", current_state_claim: true,
    proposition: "לפי סעיף 1 לחוק החברות החוק חייב הגשת בקשה חתומה תוך שלושים יום",
    sources: spans.map((verified_span, index) => ({
      source_id: "S1", display_title: "חוק החברות", verified_span, support: "supports",
      joint_support: { group_id: "G1", pair_id: "C1|S1|" + index, count: spans.length, individual: "supports_partially" },
    })),
  };
}

describe("temporal validation keeps joint evidence atomic", () => {
  it("preserves four exact quotes from one document alongside a different source and a later challenge", async () => {
    const store = new EvidenceStore();
    await add(store, doc(parts));
    const other = "מקור נוסף המתייחס לאותה הוראה";
    await add(store, other, 2);
    await add(store, "בחוק החברות סעיף 1 בוטל", 3);
    const c = claim(parts);
    c.sources.unshift({ display_title: "תיקון", source_id: "S2", verified_span: other, support: "supports" });
    const packet = buildClaimTemporalEvidence(c, store);
    expect(packet.excerpts.filter(e => e.joint_group === 1).map(e => e.text)).toEqual(parts);
    expect(packet.source_ids).toEqual(["S1", "S2", "S3"]);
    expect(packet.excerpts.at(-1)?.kind).toBe("countercheck");
    expect(packet.excerpts).toHaveLength(TEMPORAL_EVIDENCE_LIMITS.MAX_EXCERPTS_PER_CLAIM);
    expect(renderClaimEvidence(packet)).toContain("ראיה משולבת 1");
  });

  it("does not clip the tail of a long quotation to make room for optional context", async () => {
    const spans = ["א".repeat(TEMPORAL_EVIDENCE_LIMITS.MAX_CHARS_PER_EXCERPT - 2) + "זז", parts[2]];
    const store = new EvidenceStore();
    await add(store, "רקע ".repeat(300) + doc(spans));
    const packet = buildClaimTemporalEvidence(claim(spans), store);
    expect(packet.excerpts[0].text).toEqual(spans[0]);
    expect(packet.excerpts.every(e => e.text.length <= TEMPORAL_EVIDENCE_LIMITS.MAX_CHARS_PER_EXCERPT)).toBe(true);
  });

  it("fails closed for a truncated, ambiguous or unbound group even if a different source has a usable prefix", async () => {
    const store = new EvidenceStore();
    const large = "א".repeat(TEMPORAL_EVIDENCE_LIMITS.MAX_CHARS_PER_EXCERPT + 1);
    await add(store, doc([...parts, parts[3], large]));
    await add(store, "מקור נפרד עם פתיח זמין", 2);
    const ordinary: VerifiedSourceRef = { display_title: "חוק", source_id: "S2", support: "supports", verified_span: "" };
    const missing = claim(parts);
    missing.sources.pop();
    const duplicate = claim(parts.slice(0, 2));
    duplicate.sources[1] = duplicate.sources[0];
    const cases = [missing, duplicate, claim([parts[0], "ציטוט שאיננו מופיע במסמך"]), claim([parts[0], large]),
      claim([parts[0], parts[3]])];
    for (const c of cases) {
      c.sources.unshift(ordinary);
      expect(buildClaimTemporalEvidence(c, store)).toMatchObject({
        excerpts: [], source_ids: [], fallback_prefix: false,
      });
    }
    const independent = { ...claim(parts), proposition: "חוק החברות", sources: [ordinary] };
    expect(buildClaimTemporalEvidence(independent, store).fallback_prefix).toBe(true);
  });

  it("rejects an unofficial group without invoking the temporal model", async () => {
    const store = new EvidenceStore();
    await add(store, doc(parts), 1, "https://example.org/");
    const pack = { claims: [claim(parts)], unsupported_claims: [] };
    vi.mocked(chat).mockClear();
    const { assessments } = await assessTemporalValidity({ store, pack, model: "offline", usage: newUsageLedger() });
    expect(chat).not.toHaveBeenCalled();
    expect(assessments[0].temporal_status).toBe("unresolved");
    expect(applyTemporalGate(pack, assessments).pack.claims).toEqual([]);
  });

  it("preserves distant commencement clauses and never discards a challenge to fit a dated packet", async () => {
    const store = new EvidenceStore();
    await add(store, doc(parts) + "\n" + "כלל אחר. ".repeat(600) + "\n50. " + dateClause);
    const c = claim(parts);
    await add(store, "בחוק החברות סעיף 1 בוטל", 2);
    const packet = buildClaimTemporalEvidence(c, store, true);
    expect(packet.excerpts.map(e => e.kind)).toEqual([
      "verified_span", "verified_span", "verified_span", "verified_span", "countercheck", "commencement",
    ]);
    expect(packet.excerpts.at(-1)?.text).toContain(dateClause);
    await add(store, "בחוק החברות סעיף 1 שונה", 3);
    expect(buildClaimTemporalEvidence(c, store, true).excerpts).toEqual([]);
    expect(buildClaimTemporalEvidence(c, store).excerpts.filter(e => e.kind === "countercheck")).toHaveLength(2);
  });
});

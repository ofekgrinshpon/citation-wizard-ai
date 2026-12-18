import { describe, expect, it, vi } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import type { ResearchMemo, VerificationOutcome } from "../../supabase/functions/legal-research-v2/types.ts";
import { buildVerificationForensics } from "../../supabase/functions/legal-research-v2/verification/forensics.ts";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", () => ({
  chat: vi.fn(), parseJsonLoose: JSON.parse, newUsageLedger: () => ({}),
}));

const first = "בקשה מפורטת תוגש בכתב בתוך שבעה ימים";
const second = "בקשה של תושב תוגש בכתב בתוך שבעה ימים ממועד המסירה";
const third = "כתב התשובה יימסר למזכירות ביום ראשון";
const sample = (quoted_span: string) => ({ source_id: "S1", quoted_span, locator: "סעיף 999", reason: "" });
const memo: ResearchMemo = {
  issue_summary: "fixture", research_complete: true, unresolved_questions: [],
  claims: [
    { claim_id: "C1", proposition: "fixture", importance: "core", evidence: [{ ...sample(first), source_id: "S0" }] },
    { claim_id: "C2", proposition: second, importance: "core", evidence: [first, second, third].map(sample) },
  ],
};
const accepted = { source_id: "S1", display_title: "חוק לדוגמה", verified_span: second, support: "supports" as const };
const fixture: VerificationOutcome = {
  pack: { claims: [{ ...memo.claims[1], support_status: "supported", sources: [accepted] }], unsupported_claims: [] },
  rejected: [{ claim_id: "C2", source_id: "S1", reason: "support_does_not_support", detail: "supports_partially: partial" }],
  counters: { total_evidence_pairs: 4, identity_verified_pairs: 3, span_verified_pairs: 3,
    support_verdicts: { supports: 1, supports_partially: 1, does_not_support: 1 } },
};

describe("verification trace binds each verdict to its own evidence", () => {
  it("keeps same-source support, partial and negative verdicts apart across early failures and shuffled responses", async () => {
    const store = new EvidenceStore();
    await store.append({
      origin: "web", url: "https://example.org/unreported", title: "חוק לדוגמה",
      extracted_text: ["חוק לדוגמה", "3. " + first, "4. " + second, "5. " + third, "unreported content ".repeat(30)].join("\n"),
      fetch_status: "ok", is_actual_document: true,
    });
    vi.mocked(chat).mockResolvedValueOnce({
      ok: true, terminal: false, http_status: 200, finish_reason: "stop", prompt_tokens: 0, completion_tokens: 0, tool_calls: [],
      content: JSON.stringify({ verdicts: [
        { pair_id: "C2|S1|4", support: "does_not_support", reason: "negative" },
        { pair_id: "C2|S1|3", support: "supports", reason: "complete" },
        { pair_id: "C2|S1|2", support: "supports_partially", reason: "partial" },
      ] }),
    });
    const outcome = await verifyMemo({
      store, memo, model: "offline", expected: { dockets: [], statutes: [] }, usage: newUsageLedger(),
    });
    const rows = buildVerificationForensics(memo, outcome);
    expect(rows).toMatchObject([
      { pair_id: "C1|S0|1", body_read: "failed", identity: "unknown", support_verdict: "not_reached", locator: null },
      { pair_id: "C2|S1|2", pair_outcome: "rejected", support_verdict: "supports_partially", locator: "סעיף 3" },
      { pair_id: "C2|S1|3", pair_outcome: "accepted", support_verdict: "supports", locator: "סעיף 4" },
      { pair_id: "C2|S1|4", pair_outcome: "rejected", support_verdict: "does_not_support", locator: "סעיף 5" },
    ]);
    expect(rows.slice(1).map(r => r.quoted_span)).toEqual([first, second, third]);
    expect(rows.slice(1).every(r => r.claim_outcome === "verified")).toBe(true);
    expect(rows[2].rejection_reason).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/unreported|999/);
  });

  it("preserves an individual partial verdict even when accepted in a joint review", () => {
    const rows = buildVerificationForensics(memo, {
      ...fixture,
      pair_trace: new Map([["C2|S1|3", {
        verdict: "supports_partially", joint_verdict: "supports",
        accepted: { ...accepted, locator: "סעיף 4",
          joint_support: { group_id: "J1", count: 2, individual: "supports_partially", pair_id: "C2|S1|3" } },
      }]]),
    });
    expect(rows[2]).toMatchObject({
      pair_outcome: "accepted", support_verdict: "supports_partially", joint_verdict: "supports",
      claim_outcome: "verified", locator: "סעיף 4", joint_group_id: "J1",
    });
    expect(rows[1]).toMatchObject({ pair_outcome: "unknown", body_read: "unknown", locator: null });
  });

  it("declines ambiguous legacy joins but recognizes a unique old partial verdict", () => {
    const rows = buildVerificationForensics(memo, fixture);
    expect(rows.slice(1).every(r => r.pair_outcome === "unknown" && !r.locator)).toBe(true);
    expect(rows.slice(1).map(r => r.quoted_span)).toEqual([first, second, third]);
    const single = { ...memo, claims: [{ ...memo.claims[1], evidence: [sample(first)] }] };
    const [partial] = buildVerificationForensics(single, { ...fixture, pack: { claims: [], unsupported_claims: [] } });
    expect(partial).toMatchObject({ support_verdict: "supports_partially", locator: null, pair_outcome: "rejected" });
  });
});

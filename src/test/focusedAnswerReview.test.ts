import { describe, expect, it, vi } from "vitest";
import type { AgentAnswerBlock, ResearchMemo } from "../../supabase/functions/legal-research-v2/types";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model";
import { verifySupport } from "../../supabase/functions/legal-research-v2/verification/supportVerifier";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify";
import {
  type BlockCoverageVerdict, type GateResult, citedClaimIds, coverageTargets,
  gateAnswerBlocks, reviewVerifiedBlocks,
} from "../../supabase/functions/legal-research-v2/drafting/draft";

vi.mock("../../supabase/functions/legal-research-v2/verification/supportVerifier", () => ({ verifySupport: vi.fn() }));

const general = "סעיף 8. תקופת ההודעה היא 30 ימים, בכפוף לנספח.";
const exception = "למרות האמור בסעיף 8, בשנת ההתקשרות הראשונה תקופת ההודעה היא 14 ימים.";
const unrelated = "הצדדים מצהירים שקראו את ההסכם במלואו וכל תנאיו מוסכמים עליהם.";
const risk = "כהערכת סיכון ניסוחית, פיצול הכלל והחריג עלול להביא לדרישת 30 ימים גם בשנה הראשונה.";
const proposal = "נוסח מוצע לסעיף 8: תקופת ההודעה היא 30 ימים, בכפוף לנספח. למרות האמור, בשנה הראשונה נדרשים 14 ימים.";
const block = (text: string, ...claim_ids: string[]): AgentAnswerBlock => ({ type: "paragraph", text, claim_ids });
const memoIds = ["C1", "C2", "C3", "C4"];
async function evidence(opts: {
  rejected?: boolean; web?: boolean; current?: boolean; other?: string; inference?: string; missing?: boolean;
} = {}) {
  const text = [general, exception, unrelated, "מסמך בדיקה. ".repeat(55)].join("\n");
  const store = EvidenceStore.fromJSON({ seq: 1, sources: [{
    source_id: "S1", title: "Synthetic clause", origin: opts.web ? "web" : "user_document", sha256: "test-only",
    extracted_text: text, text_length: text.length, fetched_at: "2026-01-01T00:00:00Z",
    fetch_status: "ok", is_actual_document: true, identity_fields: { dockets: [], statutes: [], sections: [] },
    user_document: opts.web ? undefined : {
      file_name: "fixture.pdf", mime_type: "application/pdf", kind: "pdf", storage_path: "fixture.pdf",
      page_count: 2, truncated: false, docket_match: false, matched_dockets: [],
      page_map: [{ page: 3, start: 0, end: general.length }, { page: 17, start: general.length + 1, end: text.length }],
    },
  }] });
  const claims: ResearchMemo["claims"] = [general, exception, opts.inference ?? risk, proposal].map((proposition, i) => ({
    claim_id: memoIds[i], proposition, importance: "core", current_state_claim: i === 2 && opts.current,
    evidence: (i < 2 ? [proposition] : [general, opts.other ?? exception]).map(quoted_span =>
      ({ source_id: "S1", quoted_span, reason: "fixture" })),
  }));
  vi.mocked(verifySupport).mockImplementationOnce(async pairs => ({
    verdicts: pairs.filter(p => !opts.missing || p.proposition !== risk).map(p => ({
      pair_id: p.pair_id, reason: "per-span assessment",
      support: p.proposition === p.span ? "supports" : opts.rejected ? "does_not_support" : "supports_partially",
    })),
  }));
  return verifyMemo({
    memo: { claims, issue_summary: "fixture", research_complete: true, unresolved_questions: [] },
    store, expected: { dockets: [], statutes: [] }, model: "fixture", usage: newUsageLedger(),
  });
}

function review(v: Awaited<ReturnType<typeof evidence>>, blocks: AgentAnswerBlock[],
  check: Parameters<typeof reviewVerifiedBlocks>[0]["check"]) {
  return reviewVerifiedBlocks({ original: gateAnswerBlocks(blocks, v.pack, memoIds), pack: v.pack,
    reviewBases: v.review_bases, check });
}
const verdict = (gate: GateResult, decision: Omit<BlockCoverageVerdict, "block_index">) => {
  const targets = coverageTargets(gate);
  return { checked: targets.length, verdicts: targets.map(g => ({ ...decision, block_index: g.index })) };
};
const allowAnalysis = async (g: GateResult) => verdict(g, { coverage: "covered", finding: "analysis" });

describe("final answer review without a research restart", () => {
  it.each([false, true])("uses two independently verified premises for a joint inference and a proposal (negative=%s)", async rejected => {
    const v = await evidence({ rejected });
    expect(v.pack.claims.map(c => c.claim_id)).toEqual(["C1", "C2"]);
    expect(v.rejected).toHaveLength(4);
    const check = vi.fn(async (g: GateResult) => {
      const targets = coverageTargets(g);
      expect(targets.map(b => b.verified_claim_ids)).toEqual([["C1", "C2"], ["C1", "C2"]]);
      return { checked: 2, verdicts: targets.map((b): BlockCoverageVerdict => ({
        block_index: b.index, coverage: "covered", finding: b.index ? "proposal" : "analysis",
      })) };
    });
    const result = await review(v, [{ ...block(risk, "C3"), source_ids: ["invented"] }, block(proposal, "C4")], check);
    expect(result.resolved).toEqual(["C3", "C4"]);
    expect(result.gate.accepted.map(b => b.source_ids)).toEqual([["S1"], ["S1"]]);
    expect(citedClaimIds(result.gate)).toEqual(new Set(["C1", "C2"]));
    expect(result.gate.accepted.map(b => b.text)).toEqual([risk, proposal]);
    expect(v.pack.unsupported_claims).toHaveLength(2);
    expect(check).toHaveBeenCalledOnce();
  });
  it("refuses to infer a fact, restore removed premises, or relink arbitrary references", async () => {
    const v = await evidence();
    for (const b of [block("תקופת ההודעה היא 90 ימים.", "C3"), block(risk, "C3", "fake"),
      { ...block(risk, "C3"), purpose: "statement" as const }, block("לפי הדין יש חובה למסור הודעה.", "C3")]) {
      expect((await review(v, [b], allowAnalysis)).gate.accepted).toEqual([]);
    }
    v.pack.claims.pop();
    expect((await review(v, [block(risk, "C3")], allowAnalysis)).gate.accepted).toEqual([]);
  });
  it("requires complete, identical evidence and preserves authority and temporal gates", async () => {
    for (const opts of [{ current: true }, { other: unrelated }, { other: "invented missing paragraph" },
      { missing: true }, { rejected: true, web: true }, { rejected: true, inference: "הלקוח הסכים." },
      { inference: "נכון להיום חובה למסור הודעה." }, { inference: "בית המשפט קבע שהסעיף תקף." }]) {
      expect((await evidence(opts)).review_bases?.has("C3")).toBe(false);
    }
  });
  it("requires an explicit unambiguous joint assessment on every use", async () => {
    const v = await evidence();
    for (const finding of [undefined, "direct"] as const) {
      const result = await review(v, [block(risk, "C3")], async g => verdict(g, { coverage: "covered", finding }));
      expect(result.gate.accepted).toEqual([]);
    }
    const result = await review(v, [block(risk, "C3"), block(risk, "C3")], async g => {
      const out = await allowAnalysis(g);
      out.verdicts.push(out.verdicts[1]);
      return out;
    });
    expect(result.relinked).toBe(1);
    expect(result.resolved).toEqual([]);
  });
  const mixed = general + " לכן בהכרח מדובר בחוזה תקף.";
  it("retains only original sentences and batches a second check including the original caveats", async () => {
    const v = await evidence();
    let calls = 0;
    const result = await review(v, [block(mixed, "C1"), block(mixed, "C1", "missing")], async g => {
      if (++calls === 1) return verdict(g, { coverage: "overclaims", keep_parts: [1, 2], use_claim_ids: ["C1"] });
      expect(g.blocks.map(b => b.before_narrowing)).toEqual([mixed, mixed]);
      expect(g.blocks.map(b => b.block.text)).toEqual([general, general]);
      return { verdicts: [{ block_index: 0, coverage: "covered", finding: "direct" }], checked: 2, error: "incomplete" };
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ needsReview: 2, narrowed: 1, attempted: 2, error: "incomplete" });
    expect(result.gate.accepted.map(b => b.text)).toEqual([general]);
    expect(result.resolved).toEqual([]);
  });
  it("rejects injected, reordered, empty, unsupported and out-of-range selections without a retry", async () => {
    const v = await evidence();
    for (const [keep_parts, use_claim_ids] of [
      [[2, 1], ["C1"]], [[1, 1], ["C1"]], [[], ["C1"]], [[0], ["C1"]], [[4], ["C1"]],
      [[1, 2, 3], ["C1"]], [[1], ["C2"]], [[1], []], [[1], ["C1", "C1"]],
    ] as [number[], string[]][]) {
      const result = await review(v, [block(mixed, "C1")], async g =>
        verdict(g, { coverage: "overclaims", keep_parts, use_claim_ids }));
      expect(result.attempted).toBe(0);
      expect(result.gate.accepted).toEqual([]);
    }
  });
});

describe("verified statement survives rejection of a paraphrase", () => {
  it("can restore only the approved text after an explicit second direct decision", async () => {
    const v = await evidence();
    const verified = v.pack.claims[1];
    verified.current_state_claim = true;
    verified.temporal_status = "current_verified";
    const tooBroad = block("בשנה הראשונה יש למסור תמיד הודעה של 14 ימים או לשלם פיצוי.", "C2");
    let calls = 0;
    const result = await review(v, [block(general, "C1"), tooBroad], async g => {
      if (!calls++) return { checked: 2, verdicts: [{ block_index: 0, coverage: "covered" }, { block_index: 1, coverage: "overclaims" }] };
      expect(g.blocks.map(b => b.block.text)).toEqual([exception]);
      expect(g.blocks[0].exact_proposition).toBe(true);
      return verdict(g, { coverage: "covered", finding: "direct" });
    });
    expect(calls).toBe(2);
    expect(result.projected).toBe(1);
    expect(result.gate.accepted.map(b => b.text)).toEqual([general, exception]);
    expect(result.gate.accepted[1].source_ids).toEqual(["S1"]);
    expect(result.gate.requires_repair).toHaveLength(0);
  });
  it("rejects stale, unverified, and creative claims and non-direct confirmation", async () => {
    const v = await evidence();
    const check = async (g: GateResult) => verdict(g, g.blocks[0]?.exact_proposition
      ? { coverage: "covered", finding: "analysis" } : { coverage: "overclaims" });
    for (const b of [block(risk,"C1"), block(risk,"C1","wrong"), { ...block(risk,"C1"), purpose: "proposal" as const }]) {
      expect((await review(v, [b], check)).gate.accepted).toEqual([]);
    }
    v.pack.claims[0].current_state_claim = true;
    expect((await review(v, [block(risk,"C1")], check)).attempted).toBe(0);
  });
});

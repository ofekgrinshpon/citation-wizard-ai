import { describe, expect, it, vi } from "vitest";
import type { EvidenceSource, ResearchMemo } from "../../supabase/functions/legal-research-v2/types.ts";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify.ts";
import {
  applyBlockCoverage, reviewVerifiedBlocks, checkAnswerBlockCoverage, citedClaimIds, gateAnswerBlocks,
} from "../../supabase/functions/legal-research-v2/drafting/draft.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", () => ({
  chat: vi.fn(), parseJsonLoose: JSON.parse, newUsageLedger: () => ({}),
}));

function reply(payload: unknown) {
  vi.mocked(chat).mockResolvedValueOnce({
    ok: true, terminal: false, http_status: 200, content: JSON.stringify(payload),
    finish_reason: "stop", prompt_tokens: 0, completion_tokens: 0, tool_calls: [],
  });
}

const quote = "הצדדים התחייבו למסור את המפתחות ביום ראשון";
const full = { pair_id: "C1|S1|1", support: "supports", reason: "כן" };
const partial = { ...full, support: "supports_partially", reason: "רק חלק" };
const opts = { model: "offline", usage: newUsageLedger() };

function verify(verdicts: unknown[], ids = ["S1"], repeated = false) {
  const first = "מבוא ".repeat(100) + (repeated ? quote : "");
  const body = first + quote.replace(" למסור", "\nלמסור");
  const sources = ids.map((source_id): EvidenceSource => ({
    source_id, origin: "user_document", title: "חוזה", extracted_text: body,
    text_length: body.length, fetch_status: "ok", is_actual_document: true,
    sha256: "x", fetched_at: "", identity_fields: { dockets: [], statutes: [], sections: [] },
    user_document: {
      file_name: "חוזה.pdf", mime_type: "application/pdf", kind: "pdf", storage_path: "private",
      page_count: 2, truncated: false, docket_match: false, matched_dockets: [],
      page_map: [{ page: 1, start: 0, end: first.length }, { page: 2, start: first.length, end: body.length }],
    },
  }));
  const memo: ResearchMemo = {
    issue_summary: "", research_complete: true, unresolved_questions: [],
    claims: [{
      claim_id: "C1", proposition: quote, importance: "core",
      evidence: ids.map((source_id) => ({ source_id, quoted_span: quote, reason: "", locator: "עמ' 99" })),
    }],
  };
  reply({ verdicts });
  return verifyMemo({
    ...opts, memo, expected: { dockets: [], statutes: [] },
    store: new Map(sources.map((s) => [s.source_id, s])) as never,
  });
}

describe("evidence gates", () => {
  it("withholds a partial claim and rejects missing or duplicate verdicts", async () => {
    for (const verdicts of [[partial], [], [partial, full], [full, full, full]]) {
      const result = await verify(verdicts);
      expect(result.pack.claims).toHaveLength(0);
      expect(result.pack.unsupported_claims).toHaveLength(1);
    }
  });

  it("retains independent full support and resolves the PDF locator across line breaks", async () => {
    const result = await verify([partial, { ...full, pair_id: "C1|S2|2" }], ["S1", "S2"]);
    const refs = result.pack.claims[0].sources;
    expect(refs).toHaveLength(1);
    expect(refs[0].source_id).toBe("S2");
    expect(refs[0].locator).toBe("עמ' 2");
    expect(refs[0].url).toBeUndefined();
  });

  it("omits unverified page numbers for repeated excerpts", async () => {
    const result = await verify([full], ["S1"], true);
    expect(result.pack.claims[0].sources[0].locator).toBeUndefined();
  });

  it("keeps the valid paragraph while rejecting duplicate, missing and wrong-kind verdicts", async () => {
    const { pack } = await verify([full]);
    const paragraph = { type: "paragraph" as const, text: quote, claim_ids: ["C1"] };
    const gate = gateAnswerBlocks([
      paragraph, paragraph, paragraph, { type: "heading", text: quote, claim_ids: [] },
    ], pack, ["C1"]);
    reply({ results: [
      { block_index: 0, coverage: "covered" },
      { block_index: 1, coverage: "overclaims" },
      { block_index: 1, coverage: "covered" },
      { block_index: 3, coverage: "covered" },
    ] });
    const checked = await checkAnswerBlockCoverage({ ...opts, gate, pack });
    expect(checked.error).toBe("coverage_incomplete");
    const result = applyBlockCoverage(gate, checked.verdicts);
    expect(result.accepted).toHaveLength(1);
    expect(result.requires_repair.map((g) => g.index)).toEqual([1, 2, 3]);
    const failedRepair = applyBlockCoverage(gate, []);
    expect(failedRepair.accepted).toHaveLength(0);
    // Exercise the actual per-block decision used by the live handler.
    // Neither a missing verdict nor an incomplete sibling may replace good prose.
    const retained = await reviewVerifiedBlocks({ original: gate, pack, check: async () => checked });
    expect(retained.gate.accepted).toEqual(result.accepted);
    expect(retained.gate.requires_repair.map(g => g.index)).toEqual([1, 2, 3]);
    expect(retained.error).toBe("coverage_incomplete");
    const unavailable = await reviewVerifiedBlocks({
      original: gate, pack, check: async () => ({ checked: 0, verdicts: [], error: "coverage_incomplete" }),
    });
    expect(unavailable.gate.accepted).toEqual(failedRepair.accepted);
    expect([...citedClaimIds(unavailable.gate)]).toEqual([]);
    expect([...citedClaimIds(retained.gate)]).toEqual(["C1"]);
    expect([...citedClaimIds(result)]).toEqual(["C1"]);
    expect([...citedClaimIds(failedRepair)]).toEqual([]);
  });
});

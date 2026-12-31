import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkAnswerBlockCoverage, gateAnswerBlocks, reviewVerifiedBlocks } from "../../supabase/functions/legal-research-v2/drafting/draft.ts";
import { chat, newUsageLedger, type ChatResult } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import type { VerifiedEvidencePack } from "../../supabase/functions/legal-research-v2/types.ts";
import { D6_COVERAGE_FORMAT, type D6CoveragePass, type D6CoverageReason } from "../../supabase/functions/legal-research-v2/verification/d6Coverage.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", async original => ({
  ...await original<typeof import("../../supabase/functions/legal-research-v2/shared/model.ts")>(), chat: vi.fn(),
}));
beforeEach(() => { vi.mocked(chat).mockReset().mockRejectedValue(new Error("unexpected provider call")); });

const fact = "משלוח הבקשה התעכב";
const question = fact + ". האם המועד חל במקרה הזה? ומהו המועד להגשה?";
const rule = "לאחר חלוף המועד נדרש הסבר.";
const pack: VerifiedEvidencePack = {
  claims: [{ claim_id: "C1", proposition: rule, importance: "core", support_status: "supported",
    sources: [{ source_id: "S1", display_title: "דוגמה", support: "supports", verified_span: rule }] }],
  unsupported_claims: [],
};
const original = (n = 1) => gateAnswerBlocks(Array.from({ length: n }, () => ({
  type: "paragraph" as const, purpose: "analysis" as const, claim_ids: ["C1"], text: rule + " אולי יידרש תשלום נוסף.",
})), pack, ["C1"]);
const direct = { block_index: 0, coverage: "covered", finding: "direct" };
const application = { ...direct, finding: "application", question_excerpts: [fact], reason: "תלוי במועד" };

function reply(body: unknown, override: Partial<ChatResult> = {}) {
  vi.mocked(chat).mockResolvedValueOnce({
    ok: true, terminal: false, http_status: 200, finish_reason: "tool_calls", content: "",
    tool_calls: [{ id: "id", name: "report_block_coverage",
      arguments: typeof body === "string" ? body : JSON.stringify({ results: body }) }],
    prompt_tokens: 0, completion_tokens: 0, ...override,
  });
}
function setup() {
  const passes: D6CoveragePass[] = [];
  const options = { model: "offline", usage: newUsageLedger(), pack, d5Question: question,
    d6Coverage: (event: D6CoveragePass) => { passes.push(event); } };
  const check = (gate = original()) => checkAnswerBlockCoverage({ ...options, gate });
  return { passes, options, check };
}

describe("D6 evidence coverage diagnostics on a frozen answer", () => {
  it("retains the D5 verdict and schema with no extra call and no anchor text in diagnostics", async () => {
    const { passes, options, check } = setup();
    reply([application]);
    reply([application]);
    const d6 = await check();
    const d5 = await checkAnswerBlockCoverage({ ...options, gate: original(), d6Coverage: undefined });
    expect(d6).toEqual(d5);
    expect(d6.verdicts[0]).toMatchObject({ finding: "analysis", question_excerpts: [fact] });
    expect(passes).toEqual([{ pass: "initial", requested: 1, received: 1, accepted: 1, rejected: 0, reasons: {} }]);
    expect(chat).toHaveBeenCalledTimes(2);
    const [[next], [previous]] = vi.mocked(chat).mock.calls;
    expect(next.tools).toEqual(previous.tools);
    expect(next.messages[0].content).toBe(previous.messages[0].content + D6_COVERAGE_FORMAT);
    expect(next.messages[1]).toEqual(previous.messages[1]);
    expect(previous.messages[0].content).not.toContain(D6_COVERAGE_FORMAT);
  });

  it.each<[D6CoverageReason, unknown, number?]>([
    ["invalid_json", '{"results":[', 0],
    ["duplicate_or_nested_key", '{"results":[{"block_index":0,"coverage":"overclaims","coverage":"covered","finding":"direct"}]}'],
    ["missing_rows", [], 0],
    ["missing_index", [{ coverage: "covered", finding: "direct" }]],
    ["unknown_index", [{ ...direct, block_index: 7 }]],
    ["duplicate_index", [direct, direct], 2],
    ["unexpected_field", [{ ...direct, "private_key": question }]],
    ["missing_finding", [{ block_index: 0, coverage: "covered" }]],
    ["invalid_coverage", [{ ...direct, coverage: "private_value" }]],
    ["invalid_finding", [{ ...direct, finding: "private_value" }]],
    ["unexpected_excerpts", [{ ...direct, question_excerpts: [] }]],
    ["application_reason", [{ ...application, reason: "  " }]],
    ["duplicate_excerpt", [{ ...application, question_excerpts: [fact, fact] }]],
    ["excerpt_missing", [{ ...application, question_excerpts: ["עבר הרבה זמן"] }]],
    ["excerpt_ambiguous", [{ ...application, question_excerpts: ["המועד"] }]],
    ["excerpt_length", [{ ...application, question_excerpts: ["עבר"] }]],
  ])("labels %s without repairing, weakening or retrying", async (reason, rows, received = 1) => {
    const { passes, check } = setup();
    reply(rows);
    expect(await check()).toEqual({ verdicts: [], error: "coverage_incomplete", checked: 1 });
    expect(passes).toEqual([{ pass: "initial", requested: 1, received,
      accepted: 0, rejected: 1, reasons: { [reason]: 1 } }]);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a rejected batch from independently rejected rows, including a negative valid verdict", async () => {
    const { passes, check } = setup();
    reply([direct, direct, { ...direct, block_index: 2 }]);
    expect((await check(original(3))).verdicts).toHaveLength(0);
    reply([{ block_index: 1, coverage: "overclaims" }, { block_index: 0, coverage: "covered" },
      { ...application, block_index: 2, question_excerpts: [] }]);
    expect((await check(original(3))).verdicts).toHaveLength(1);
    expect(passes).toEqual([
      { pass: "initial", requested: 3, received: 3, accepted: 0, rejected: 3, reasons: { duplicate_index: 3 } },
      { pass: "initial", requested: 3, received: 3, accepted: 1, rejected: 2,
        reasons: { missing_finding: 1, invalid_excerpts: 1 } },
    ]);
  });

  it("isolates a failed narrowing confirmation and never edits the original answer", async () => {
    const { passes, check } = setup();
    const frozen = original();
    const snapshot = structuredClone(frozen);
    reply([{ block_index: 0, coverage: "overclaims", keep_parts: [1], use_claim_ids: ["C1"] }]);
    reply([{ block_index: 0, coverage: "covered" }]);
    const out = await reviewVerifiedBlocks({ original: frozen, pack, check });
    expect(out).toMatchObject({ narrowed: 0, attempted: 1, error: "coverage_incomplete" });
    expect(out.gate.requires_repair).toHaveLength(1);
    expect(frozen).toEqual(snapshot);
    expect(passes).toEqual([
      { pass: "initial", requested: 1, received: 1, accepted: 1, rejected: 0, reasons: {} },
      { pass: "recheck", requested: 1, received: 1, accepted: 0, rejected: 1, reasons: { missing_finding: 1 } },
    ]);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it("keeps D4 unchanged and never calls the observer for an empty gate or absent D5 question", async () => {
    const { passes, options, check } = setup();
    expect(await check(original(0))).toEqual({ verdicts: [], checked: 0 });
    reply([{ block_index: 0, coverage: "covered" }]);
    const d4 = await checkAnswerBlockCoverage({ ...options, d5Question: undefined, gate: original() });
    expect(d4.verdicts).toHaveLength(1);
    expect(passes).toEqual([]);
    expect(chat).toHaveBeenCalledTimes(1);
    const wire = vi.mocked(chat).mock.calls[0][0];
    expect(wire.messages[0].content).not.toContain(D6_COVERAGE_FORMAT);
    expect(wire.messages[1].content).not.toContain(question);
  });

  it("separates provider errors and missing tools from parsing and tolerates a broken observer", async () => {
    const { passes, check, options } = setup();
    reply([], { ok: false, http_status: 500, error: question });
    reply([], { finish_reason: "length" });
    reply([], { tool_calls: [], content: question });
    reply([direct]);
    await check(); await check(); await check();
    expect(passes.map(p => p.reasons)).toEqual([{ provider_error: 1 }, { truncated: 1 }, { missing_tool: 1 }]);
    expect(JSON.stringify(passes)).not.toContain(question);
    const ok = await checkAnswerBlockCoverage({ ...options, gate: original(), d6Coverage: () => { throw new Error("offline"); } });
    expect(ok.verdicts).toHaveLength(1);
    expect(chat).toHaveBeenCalledTimes(4);
  });
});

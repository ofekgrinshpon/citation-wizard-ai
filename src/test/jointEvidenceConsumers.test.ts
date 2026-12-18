import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationSources, sourceBasis } from "../../supabase/functions/legal-research-v2/drafting/application";
import { buildDrafterInput, checkAnswerBlockCoverage, gateAnswerBlocks, sanitizeBlocks } from "../../supabase/functions/legal-research-v2/drafting/draft";
import { renderAnswer } from "../../supabase/functions/legal-research-v2/drafting/render";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model";
import type { VerifiedEvidencePack, VerifiedSourceRef } from "../../supabase/functions/legal-research-v2/types";
import { intactJointSupport } from "../../supabase/functions/legal-research-v2/verification/jointIntegrity";

vi.mock("../../supabase/functions/legal-research-v2/shared/model", () => ({
  chat: vi.fn(), parseJsonLoose: JSON.parse, newUsageLedger: () => ({}),
}));
afterEach(() => vi.resetAllMocks());

const fact = "ההסכם נחתם אתמול.";
const parts = ["תקופת ההודעה היא שלושים יום.", "בשנה הראשונה התקופה מתקצרת בחצי."];
const rule = "בשנה הראשונה נדרשים חמישה עשר ימים.";
const paragraph = { type: "paragraph" as const, text: rule, claim_ids: ["R"] };
const application = { document_claim_id: "F", rule_claim_id: "R" };
const ids = ["F", "R"];
const group = (): VerifiedSourceRef[] => parts.map((verified_span, i) => ({
  source_id: "S2", display_title: "חוק הדוגמה", verified_span, locator: i ? "סעיף 7" : "סעיף 2",
  support: "supports", joint_support: { group_id: "J1", pair_id: "R|S2|" + (i + 1), count: 2, individual: "supports_partially" },
}));
const packOf = (sources: VerifiedSourceRef[]): VerifiedEvidencePack => ({ unsupported_claims: [], claims: [
  { claim_id: "F", proposition: fact, importance: "core", support_status: "supported",
    sources: [{ source_id: "S1", display_title: "הסכם", verified_span: fact, support: "supports" }] },
  { claim_id: "R", proposition: rule, importance: "core", support_status: "supported", sources },
] });
async function documents(court = false) {
  const text = fact + " יתר תנאי ההסכם לא ישתנו.".repeat(20);
  const store = new EvidenceStore();
  await store.appendUserDocument({ file_name: "example.pdf", storage_path: "fixture", mime_type: "application/pdf",
    kind: "pdf", text, truncated: false, pages: [{ page: 1, start: 0, end: text.length }],
    docket_match: false, matched_dockets: [] });
  await store.append({ title: court ? "פסק דין" : "חוק הדוגמה", url: "https://example.org/law", is_actual_document: true,
    origin: "web", fetch_status: "ok", extracted_text: court
      ? "פסק דין\nהשופט א: 12. " + parts[0] + "\nהשופט ב: אני מסכים."
      : ["חוק הדוגמה", "2. " + parts[0], "7. " + parts[1]].join("\n") });
  return store;
}

describe("downstream use of jointly verified evidence", () => {
  it("cites both pinpoints once, also for a legacy source-only draft", () => {
    const pack = packOf(group());
    const gate = gateAnswerBlocks([paragraph], pack, ids);
    const legacy = { ...paragraph, source_ids: ["S2", "S2"] };
    for (const blocks of [gate.accepted, [legacy]]) {
      const rendered = renderAnswer(blocks, pack);
      expect(rendered.invariant_errors).toEqual([]);
      expect(rendered.footnotes).toHaveLength(1);
      expect(rendered.footnotes[0].source_ids).toEqual(["S2"]);
      expect(rendered.footnotes[0].citation).toBe("חוק הדוגמה, סעיף 2, סעיף 7");
    }
    expect(buildDrafterInput("?", pack)).toContain("רק בצירוף כל הקטעים בקבוצה J1 (2 קטעים)");
  });

  it("keeps claim-local pinpoints when a second claim reuses the source and group ID", () => {
    const pack = packOf(group());
    const refs = group();
    refs[0].locator = "סעיף 4";
    pack.claims.push({ ...pack.claims[1], claim_id: "B", sources: refs });
    const gate = gateAnswerBlocks([paragraph, { ...paragraph, claim_ids: ["B"] }], pack, [...ids, "B"]);
    const result = renderAnswer(gate.accepted, pack);
    expect(result.footnotes[0].citation).toContain("סעיף 2, סעיף 7");
    expect(result.footnotes[1].citation).toContain("4, סעיף 7");
    expect(result.footnotes[1].citation).not.toContain("סעיף 2");
  });

  it("retains a reasoning pinpoint even if a bare concurrence lacks one", async () => {
    const store = await documents(true);
    const refs = group();
    Object.assign(refs[0], { judicial_basis: "holding", locator: "פסקה 12" });
    Object.assign(refs[1], { judicial_basis: "concurrence", verified_span: "אני מסכים.", locator: undefined });
    const gate = gateAnswerBlocks([paragraph], packOf(refs), ids);
    expect(gate.accepted[0].source_locators).toEqual({ S2: "פסקה 12" });
    expect(sourceBasis(refs[0], store)).toBe("unavailable");
    expect(sourceBasis(refs[1], store, refs)).toBe("context");
    expect(sourceBasis(refs[0], store, refs)).toBe("holding");
    refs[0].judicial_basis = "concurrence";
    expect(applicationSources(application, ids, packOf(refs), store)).toBeUndefined();
  });

  it("sends all excerpts to coverage and checks both verified application premises", async () => {
    const store = await documents();
    const refs = group();
    const pack = packOf(refs);
    const gate = gateAnswerBlocks([{ ...paragraph, claim_ids: ids }], pack, ids);
    const options = { gate, applicationStore: store, model: "offline", usage: newUsageLedger() };
    vi.mocked(chat).mockResolvedValueOnce({
      ok: true, finish_reason: "stop", http_status: 200, terminal: false, tool_calls: [], prompt_tokens: 0,
      completion_tokens: 0, content: JSON.stringify({ results: [{ block_index: 0, coverage: "covered", finding: "analysis", application }] }),
    });
    const { verdicts } = await checkAnswerBlockCoverage({ ...options, pack });
    expect(verdicts[0].application_sources).toEqual(["S1", "S2"]);
    const input = vi.mocked(chat).mock.calls[0][0].messages[1].content;
    for (const part of parts) expect(input).toContain(part);
    expect(sourceBasis(refs[0], store)).toBe("unavailable");
    const incomplete = packOf(refs.slice(0, 1));
    expect(applicationSources(application, ids, incomplete, store)).toBeUndefined();
    expect((await checkAnswerBlockCoverage({ ...options, pack: incomplete })).error).toBe("coverage_incomplete_evidence");
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("refuses missing, duplicated, conflicting or cross-source members", () => {
    const [a, b] = group();
    const broken: VerifiedSourceRef[][] = [
      [a], [a, a], [a, { ...b, verified_span: a.verified_span }], [a, { ...b, joint_support: a.joint_support }],
      [a, { ...b, source_id: "S3" }], [a, { ...b, support: "supports_partially" }],
      [a, { ...b, joint_support: { ...b.joint_support!, count: 3 } }],
    ];
    for (const refs of broken) {
      const pack = packOf(refs);
      expect(intactJointSupport(refs)).toBe(false);
      expect(gateAnswerBlocks([paragraph], pack, ids).accepted).toEqual([]);
      expect(buildDrafterInput("?", pack)).not.toContain(rule);
      const legacy = [{ ...paragraph, source_ids: ["S2"] }];
      expect(sanitizeBlocks(legacy, pack).dropped_source_ids).toEqual(["S2"]);
      expect(renderAnswer(legacy, pack).footnotes).toEqual([]);
    }
  });
});

import { describe, expect, it, vi, afterEach } from "vitest";
import type { ResearchMemo, VerifiedEvidencePack } from "../../supabase/functions/legal-research-v2/types";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";
import { judgmentReminder, judgmentReview } from "../../supabase/functions/legal-research-v2/agent/judgmentReview";
import { parseTurn } from "../../supabase/functions/legal-research-v2/beta/taskPlan";
import { applicationMissing, applicationSources } from "../../supabase/functions/legal-research-v2/drafting/application";
import { resolveMemoQuoteRefs } from "../../supabase/functions/legal-research-v2/evidence/quoteResolution";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify";
import { checkAnswerBlockCoverage, gateAnswerBlocks, reviewVerifiedBlocks } from "../../supabase/functions/legal-research-v2/drafting/draft";
import { renderAnswer } from "../../supabase/functions/legal-research-v2/drafting/render";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model";

vi.mock("../../supabase/functions/legal-research-v2/shared/model", () => ({
  chat: vi.fn(), parseJsonLoose: JSON.parse, newUsageLedger: () => ({}),
}));
afterEach(() => vi.resetAllMocks());

const question = "בדוק את סעיף 8 בחוזה לפי הפסיקה בישראל";
const file = { file_name: "טיוטה.pdf", storage_path: "private/secret", mime_type: "application/pdf" };
const plan = parseTurn({ intent: "perform", kind: "review", requirements: [question],
  external_search: true, document_scope: "targeted" }, question, [file], [])!.plan;
const fact = "תקופת ההודעה המוקדמת בשנה הראשונה היא ארבעה עשר ימים בלבד.";
const reason = "יש לבחון את משך ההודעה המוקדמת לפי הצורך להיערך בהתקשרות ללא הגבלת זמן.";
const caption = ['בבית המשפט העליון', 'ע"א 1176/07', 'המערערת: חברה אחת', 'נגד', 'המשיבה: חברה שנייה',
  'תקציר', "תקציר לאימות בלבד. ".repeat(24), 'פסק דין', "השופט א' ישראלי:"];
const application = { document_claim_id: "C1", rule_claim_id: "C2" };
const opts = { model: "offline", usage: newUsageLedger() };
const reply = (result: unknown) => vi.mocked(chat).mockResolvedValueOnce({
  ok: true, finish_reason: "stop", http_status: 200, terminal: false, content: JSON.stringify(result),
  tool_calls: [], prompt_tokens: 0, completion_tokens: 0,
});

async function fixture(withReasons = true) {
  const store = new EvidenceStore();
  const filler = "סעיף אחר בהסכם שאינו קשור למשך ההודעה. ".repeat(13);
  const doc = await store.appendUserDocument({ ...file, kind: "pdf", text: filler + fact, truncated: false,
    pages: [{ page: 3, start: 0, end: filler.length }, { page: 17, start: filler.length, end: filler.length + fact.length }],
    docket_match: false, matched_dockets: [] });
  const [privateQuote] = store.serveQuotes(doc.source_id, [fact], "סעיף 8");
  const court = await store.append({ title: "scan_2026.pdf", url: "https://example.org/case",
    origin: "web", is_actual_document: true, fetch_status: "ok", extracted_text: [
      ...caption, ...(withReasons ? ["דיון והכרעה", "כ״ד. " + reason] : []),
      "סוף דבר", "הערעור נדחה בנסיבות המפורטות לעיל, ללא צו להוצאות.", "ניתן היום, 17.6.2008.",
    ].join("\n") });
  const r = await runFetch(store, new Map(), { source_id: court.source_id, locator: "פסקה כ״ד" });
  const resumed = EvidenceStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
  const publicQuote = r.exact_source_text?.[0];
  const memo: ResearchMemo = { issue_summary: question, research_complete: !!publicQuote,
    unresolved_questions: publicQuote ? [] : ["הנמקה חסרה"],
    claims: [{ claim_id: "C1", importance: "core", proposition: fact,
      evidence: [{ source_id: doc.source_id, reason: "", quote_id: privateQuote.quote_id }] }],
  };
  const hint = judgmentReminder(resumed, memo, true);
  if (publicQuote) memo.claims.push({ claim_id: "C2", importance: "core", proposition: reason,
    evidence: [{ source_id: court.source_id, reason: "", quote_id: publicQuote.quote_id, locator: "פסקה 999" }] });
  const resolved = resolveMemoQuoteRefs(memo, resumed).memo!;
  reply({ verdicts: resolved.claims.map((c, i) => ({
    pair_id: [c.claim_id, c.evidence[0].source_id, i + 1].join("|"), support: "supports",
    reason: "fixture", ...(i === 1 ? { judicial_basis: "holding" } : {}),
  })) });
  const { pack } = await verifyMemo({ ...opts, store: resumed, expected: { statutes: [], dockets: [] }, memo: resolved });
  return { store: resumed, pack, hint, memo: resolved };
}

describe("legal application grounded in separate premises", () => {
  it("joins the actual doc page and reasoning, with one support and one coverage call", async () => {
    const { store, pack, hint, memo } = await fixture();
    expect(hint?.candidates[0]).toMatchObject({ source_id: "S2", reasoning_detected: true, quote_ids: ["S2-q2"] });
    expect(judgmentReminder(store, memo, true)).toBeUndefined();
    expect(pack.claims).toHaveLength(2);
    const original = gateAnswerBlocks([{ type: "paragraph", purpose: "analysis",
      text: "כאן נקבעה תקופה מפורשת. משך ההתקשרות אינו ידוע, ולכן קשה להקיש לעניין פרק הזמן הדרוש להיערכות.",
      claim_ids: ["C1", "C2"], source_ids: ["S67"] }], pack, ["C1", "C2"]);
    reply({ results: [{ block_index: 0, coverage: "covered", finding: "analysis", application }] });
    const { gate } = await reviewVerifiedBlocks({ original, pack,
      check: gate => checkAnswerBlockCoverage({ ...opts, gate, pack, applicationStore: store }) });
    const pair = gate.blocks[0].application_sources!;
    expect(pair).toEqual(["S1", "S2"]);
    const rendered = renderAnswer(gate.accepted, pack);
    expect(rendered.invariant_errors).toEqual([]);
    expect(applicationMissing(plan, [pair], rendered.cited_source_ids)).toBe(false);
    expect(applicationMissing(plan, [pair], ["S1"])).toBe(true);
    const note = rendered.footnotes[0].citation;
    expect(rendered.footnotes[0].source_ids).toEqual(["S1", "S2"]);
    expect(note).toContain("17");
    expect(note).toContain("כ״ד");
    expect(note).toContain("17.6.2008");
    expect(JSON.stringify(rendered)).not.toMatch(/S67|999|scan_2026|private\/secret/);
    expect(vi.mocked(chat)).toHaveBeenCalledTimes(2);
    const counts = judgmentReview(store, memo, pack, pack).counts;
    expect(counts).toEqual({ judgments: 1, reasoning_detected: 1, reasoning_retained: 1,
      reasoning_submitted: 1, reasoning_verified: 1, reasoning_cited: 1 });
  });

  it("preserves verified document findings when only the disposition exists", async () => {
    const { store, pack, hint, memo } = await fixture(false);
    expect(hint?.candidates[0].reasoning_detected).toBe(false);
    expect(pack.claims.map(c => c.claim_id)).toEqual(["C1"]);
    expect(judgmentReview(store, memo, pack, pack).counts.reasoning_cited).toEqual(0);
    expect(applicationMissing(plan, [], ["S1", "S2"])).toBe(true);
    expect(applicationMissing({ ...plan, external_search: false }, [], ["S1"])).toBe(false);
    expect(JSON.stringify(hint)).not.toMatch(/טיוטה|private|הערעור נדחה|ארבעה עשר/);
  });

  it.each([[14, false], [21, false], [21, true]] as const)(
    "binds the first-year exception (%i days) and annex availability (%s) to this version",
    async (days, hasAnnex) => {
      const store = new EvidenceStore();
      const rule = "סעיף 8. תקופת ההודעה הרגילה היא 30 ימים, בכפוף לנספח.";
      const exception = (n: number) => "למרות סעיף 8, בשנת ההתקשרות הראשונה יש למסור הודעה של " + n + " ימים.";
      const annex = "נספח לסעיף 8. לאחר שנת ההתקשרות הראשונה תקופת ההודעה היא 45 ימים.";
      const printed = [rule, exception(days), ...(hasAnnex ? [annex] : [])];
      let text = "";
      const pages = printed.map((clause, i) => {
        const start = text.length;
        text += clause + "\n" + "שורת המשך שאינה נוגעת להודעה. ".repeat(10) + "\n";
        return { start, end: text.length, page: [3, 17, 20][i] };
      });
      const doc = await store.appendUserDocument({ ...file, kind: "pdf", text, pages,
        truncated: false, docket_match: false, matched_dockets: [] });
      const claims: ResearchMemo["claims"] = [rule, exception(days), annex, exception(days === 14 ? 21 : 14)]
        .map((proposition, i) => ({ claim_id: "C" + (i + 1), proposition, importance: "core",
          evidence: [{ source_id: doc.source_id, quoted_span: proposition, locator: "עמ' 999", reason: "" }] }));
      reply({ verdicts: claims.slice(0, printed.length).map((c, i) => ({
        pair_id: c.claim_id + "|" + doc.source_id + "|" + (i + 1), support: "supports", reason: "fixture",
      })) });
      const result = await verifyMemo({ ...opts, expected: { statutes: [], dockets: [] },
        store: EvidenceStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON()))),
        memo: { issue_summary: question, research_complete: true, unresolved_questions: [], claims } });
      expect(result.pack.claims.map(c => c.proposition)).toEqual(printed);
      expect(result.rejected.map(c => c.claim_id)).toEqual(hasAnnex ? ["C4"] : ["C3", "C4"]);
      expect(result.rejected.every(c => c.stage === "span")).toBe(true);
      const gate = gateAnswerBlocks([{ type: "paragraph", text: printed.join(" "),
        claim_ids: result.pack.claims.map(c => c.claim_id) }], result.pack, claims.map(c => c.claim_id));
      const answer = renderAnswer(gate.accepted, result.pack);
      expect(answer.invariant_errors).toEqual([]);
      expect(answer.footnotes[0].locator).toBe(hasAnnex ? "עמ' 3, עמ' 17, עמ' 20" : "עמ' 3, עמ' 17");
    });

  it("uses the printed statutory subsection rather than a requested number or a search title", async () => {
    const { store, pack } = await fixture();
    const rule = "יש למסור הודעה כתובה לנמען לפחות עשרים ואחד ימים מראש.";
    const pair = { document_claim_id: "C1", rule_claim_id: "C3" };
    for (const printed of [true, false]) {
      const source = await store.append({
        title: "חוק ההדגמה, סעיף 20", url: "https://example.org/statute/" + printed, origin: "web",
        is_actual_document: true, fetch_status: "ok", extracted_text: [
          "קובץ הדגמה", printed ? "  חוק ההדגמה" : "תקציר של הרצאה", "17. (א) ניתן להודיע על סיום.",
          "(ב) " + rule, "20. הוראה אחרת בעניין תחילתו של הסדר זה.",
          "משפט משלים להדגמת המבנה של גוף המקור. ".repeat(12),
        ].join("\n"),
      });
      reply({ verdicts: [{ pair_id: "C3|" + source.source_id + "|1", support: "supports", reason: "fixture" }] });
      const result = await verifyMemo({ ...opts, store, expected: { statutes: [], dockets: [] },
        memo: { issue_summary: question, research_complete: true, unresolved_questions: [],
          claims: [{ claim_id: "C3", importance: "core", proposition: rule, evidence: [
            { source_id: source.source_id, reason: "", quoted_span: rule, locator: "סעיף 20" },
          ] }] } });
      expect(result.rejected).toEqual([]);
      expect(result.pack.claims[0].sources[0].locator).toBe(printed ? "סעיף 17(ב)" : undefined);
      const combined = { ...pack, claims: [pack.claims[0], ...result.pack.claims] };
      expect(applicationSources(pair, ["C1", "C3"], combined, store)).toEqual(printed ? ["S1", source.source_id] : undefined);
    }
  });

  it("rejects swapped, peripheral, unreviewed and disputed bases", async () => {
    const { store, pack } = await fixture();
    const check = (p: VerifiedEvidencePack) => applicationSources(application, ["C1", "C2"], p, store);
    expect(applicationSources(application, ["C1"], pack, store)).toBeUndefined();
    expect(applicationSources({ document_claim_id: "C2", rule_claim_id: "C1" }, ["C1", "C2"], pack, store)).toBeUndefined();
    expect(check({ ...pack, claims: [...pack.claims, pack.claims[1]] })).toBeUndefined();
    for (const temporal_status of ["contradicted", "unresolved"] as const) {
      expect(check({ ...pack, claims: [pack.claims[0], { ...pack.claims[1], temporal_status }] })).toBeUndefined();
    }
    for (const role of ["order", "dissent", "obiter", "argument", "summary", "unknown", undefined]) {
      pack.claims[1].sources[0].judicial_basis = role;
      expect(check(pack)).toBeUndefined();
    }
  });

  it("cannot forge source bindings through a model verdict", async () => {
    const { store, pack } = await fixture();
    const gate = gateAnswerBlocks([{ type: "paragraph", purpose: "analysis", text: "יישום", claim_ids: ["C1"] }], pack, ["C1", "C2"]);
    for (const extra of [{}, { application }]) {
      reply({ results: [{ block_index: 0, coverage: "covered", finding: "analysis", ...extra, application_sources: ["S1", "S2"] }] });
      const { verdicts } = await checkAnswerBlockCoverage({ ...opts, gate, pack, applicationStore: store });
      expect(verdicts[0].application_sources).toBeUndefined();
      if ("application" in extra) expect(verdicts[0].coverage).toBe("overclaims");
    }
  });
});

import { describe, expect, it } from "vitest";
import { projectD4Delivery } from "../../supabase/functions/legal-research-v2/beta/d4Delivery.ts";
import { isDelivered, toBetaResult } from "../../supabase/functions/legal-research-v2/beta/job.ts";
import { gateAnswerBlocks } from "../../supabase/functions/legal-research-v2/drafting/draft.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import type { ResearchMemo, VerifiedEvidencePack } from "../../supabase/functions/legal-research-v2/types.ts";

const quote = "בקטע המקורי נבחנה משמעות ההודעה בנסיבות העניין.";
const originalText = "ההודעה נמסרה לאחר הפרסום. יש לבחון את המשמעות של ההסרה.";
const privateReason = "DO_NOT_COPY_PRIVATE_REVIEW";
const url = "https://example.org/docs/1";

async function fixture() {
  const store = new EvidenceStore();
  const source = await store.append({
    url, title: "החלטה בעניין פרסום", fetch_status: "ok", is_actual_document: true,
    origin: "web", extracted_text: quote + " טקסט ציבורי לדוגמה בלבד.".repeat(30),
  });
  const memo: ResearchMemo = {
    issue_summary: privateReason, research_complete: true, unresolved_questions: [],
    answer_blocks: [
      { type: "heading", text: "השלכות ההסרה", claim_ids: [] },
      { type: "paragraph", text: originalText, claim_ids: ["C1"] },
    ],
    claims: [{
      claim_id: "C1", importance: "core", proposition: originalText,
      evidence: [{ source_id: source.source_id, quoted_span: quote, reason: privateReason, locator: "פסקה 98765" }],
    }],
  };
  const pack: VerifiedEvidencePack = {
    claims: [{
      claim_id: "C1", importance: "core", proposition: originalText, support_status: "supported",
      sources: [{ source_id: source.source_id, support: "supports", verified_span: quote,
        display_title: privateReason, url: "https://example.org/reviewer" }],
    }],
    unsupported_claims: [],
  };
  return {
    memo, store, pack, source, gate: gateAnswerBlocks(structuredClone(memo.answer_blocks!), pack, ["C1"]),
    auditComplete: true, coverage: { status: "ok" as const, items: [
      { id: 1, need: "שאלה", covered: true, paragraph_ids: [2] },
    ], missing: [] as string[], preserves: true },
  };
}

describe("D4 admin reading appendix", () => {
  it("preserves the prose and lists a bound reading even with zero approved blocks", async () => {
    const f = await fixture();
    const before = structuredClone(f.memo);
    const clean = projectD4Delivery(f);
    expect(clean.completeness_status).toBe("complete");
    const pack: VerifiedEvidencePack = { claims: [], unsupported_claims: [
      { claim_id: "C1", importance: "core", proposition: privateReason, reasons: [privateReason] },
    ] };
    const gate = gateAnswerBlocks(f.memo.answer_blocks!, pack, ["C1"]);
    const out = projectD4Delivery({ ...f, pack, gate });
    expect(gate.blocks.every(g => g.status !== "accepted")).toBe(true);
    expect(out.answer_markdown).toBe("## השלכות ההסרה\n\n" + originalText + "\n\n**מקורות שנקראו** ¹");
    expect(out.answer_markdown).toBe(clean.answer_markdown);
    expect(out.footnotes).toEqual(clean.footnotes);
    expect(out.footnotes[0]).toMatchObject({ index: 1, source_id: "S1", url, citation: "מקור שנקרא · " + f.source.title });
    expect(out.cited_source_ids).toEqual(["S1"]);
    expect(out.research_complete).toBe(false);
    expect(out.completeness_status).toBe("partial");
    expect(out.gaps.join(" ")).toContain("בדיקה עצמאית");
    expect(JSON.stringify(out)).not.toMatch(/DO_NOT_COPY|98765|reviewer|בקטע המקורי/);
    expect(f.memo).toEqual(before);
    const beta = toBetaResult({ ...out, run_id: "test" });
    expect(isDelivered(beta)).toBe(true);
    expect(beta.used_sources).toEqual([{ number: 1, title: out.footnotes[0].citation, url }]);
  });

  it("does not count a reading linked only to an unused claim or a heading", async () => {
    const f = await fixture();
    f.memo.answer_blocks![1].claim_ids = ["missing"];
    expect(projectD4Delivery(f).footnotes).toEqual([]);
    f.memo.answer_blocks![0].claim_ids = ["C1"];
    expect(projectD4Delivery(f).footnotes).toEqual([]);
  });

  it("does not require an observer response to retain the author's reading", async () => {
    const f = await fixture();
    const out = projectD4Delivery({ ...f, pack: null, gate: null, coverage: null, auditComplete: false });
    expect(out.answer_markdown).toContain(originalText);
    expect(out.footnotes).toHaveLength(1);
    expect(out.completeness_status).toBe("partial");
    expect(out.gaps.join(" ")).toContain("לא הושלמה");
  });

  it("rejects replacement text, relinking and audit details without amending the answer", async () => {
    const f = await fixture();
    f.gate.blocks[1].block.text = privateReason;
    f.gate.blocks[1].proposed_rebinding = ["C1"];
    f.coverage.missing = [privateReason];
    f.memo.unresolved_questions = [privateReason];
    const out = projectD4Delivery(f);
    expect(out.answer_markdown).toContain(originalText);
    expect(JSON.stringify(out)).not.toContain(privateReason);
    expect(out.gaps).toHaveLength(2);
    expect(out.completeness_status).toBe("partial");
  });

  it("lists each document once and never assigns a rejected excerpt to another document", async () => {
    const f = await fixture();
    const second = await f.store.append({
      url: "https://example.org/docs/2", title: "החלטה נוספת", fetch_status: "ok", is_actual_document: true,
      origin: "web", extracted_text: "טקסט שונה מהותית ומפורט דיו לבדיקת ההתאמה.".repeat(30),
    });
    const refs = f.memo.claims[0].evidence;
    refs.push({ ...refs[0] }, { ...refs[0], source_id: second.source_id });
    expect(projectD4Delivery(f).cited_source_ids).toEqual(["S1"]);
    refs[2].quoted_span = second.extracted_text.slice(0, 40);
    const out = projectD4Delivery(f);
    expect(out.cited_source_ids).toEqual(["S1", "S2"]);
    expect(out.answer_markdown).toContain("¹ · ²");
    expect(out.footnotes.map(x => x.index)).toEqual([1, 2]);
    expect(out.completeness_status).toBe("partial");
  });

  it("binds support to the specific excerpt, not just a second excerpt from the same source", async () => {
    const f = await fixture();
    f.memo.claims[0].evidence.push({ source_id: "S1", quoted_span: "טקסט ציבורי לדוגמה בלבד.", reason: "" });
    const out = projectD4Delivery(f);
    expect(out.footnotes).toHaveLength(1);
    expect(out.completeness_status).toBe("partial");
  });

  it("allows line breaks but rejects a decimal changed by dropping punctuation", async () => {
    const f = await fixture();
    f.source.extracted_text += " המשקל הרשום הוא 1.5 קילוגרם.";
    const ref = f.memo.claims[0].evidence[0];
    ref.quoted_span = "המשקל הרשום\nהוא 1.5 קילוגרם.";
    expect(projectD4Delivery(f).footnotes).toHaveLength(1);
    ref.quoted_span = "המשקל הרשום הוא 15 קילוגרם.";
    expect(projectD4Delivery(f).footnotes).toEqual([]);
  });

  it("requires the body to support an explicitly requested docket claimed in the title", async () => {
    const f = await fixture();
    const docket = "ע״א 1234/24";
    f.source.title = docket;
    const result = projectD4Delivery({ ...f, expected: { dockets: [docket], statutes: [] } });
    expect(result.footnotes).toEqual([]);
  });

  it.each(["[17]", "[^1]", "¹", "S2-q4", "[קישור](javascript:void(0))", "https://example.org/author"])(
    "cannot confuse author markup %s with a server reading", async marker => {
      const f = await fixture();
      f.memo.answer_blocks![1].text += marker;
      const out = projectD4Delivery(f);
      expect(out.completeness_status).toBe("insufficient");
      expect(out.footnotes).toEqual([]);
      expect(out.answer_markdown).not.toContain(originalText);
    },
  );

  it.each(["private", "loopback", "signed", "discovery", "missing", "short", "invented", "duplicate", "failed", "no_body"])(
    "never turns %s evidence into a delivered answer, even with a positive verdict", async kind => {
      const f = await fixture();
      const ref = f.memo.claims[0].evidence[0];
      if (kind === "private") f.source.origin = "user_document";
      if (kind === "loopback") f.source.url = "http://localhost/secret";
      if (kind === "signed") f.source.url += "?token=private";
      if (kind === "discovery") f.source.url = "https://example.org/search?q=abc";
      if (kind === "missing") ref.source_id = "S99";
      if (kind === "short") ref.quoted_span = quote.slice(0, 5);
      if (kind === "invented") ref.quoted_span = "משפט שכלל לא נמצא בגוף המסמך המקורי";
      if (kind === "duplicate") f.memo.claims.push(structuredClone(f.memo.claims[0]));
      if (kind === "failed") f.source.fetch_status = "error";
      if (kind === "no_body") f.source.is_actual_document = false;
      const out = projectD4Delivery(f);
      expect(out).toMatchObject({ completeness_status: "insufficient", research_complete: false, footnotes: [], cited_source_ids: [] });
      expect(out.answer_markdown).not.toContain(originalText);
      expect(isDelivered(toBetaResult({ ...out, run_id: "test" }))).toBe(false);
    },
  );
});

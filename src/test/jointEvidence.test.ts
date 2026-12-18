import { beforeEach, describe, expect, it, vi } from "vitest";
import { chat, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { verifyMemo } from "../../supabase/functions/legal-research-v2/verification/verify.ts";
import { buildVerificationForensics } from "../../supabase/functions/legal-research-v2/verification/forensics.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { gateAnswerBlocks } from "../../supabase/functions/legal-research-v2/drafting/draft.ts";
import { renderAnswer } from "../../supabase/functions/legal-research-v2/drafting/render.ts";
import type { MemoClaim, ResearchMemo } from "../../supabase/functions/legal-research-v2/types.ts";

vi.mock("../../supabase/functions/legal-research-v2/shared/model.ts", () => ({
  chat: vi.fn(), parseJsonLoose: JSON.parse, newUsageLedger: () => ({}),
}));
beforeEach(() => { vi.mocked(chat).mockReset(); });

const one = "החלטת הוועדה תומצא למבקש בדואר רשום עם אישור מסירה.";
const two = "השגה תוגש לא יאוחר משלושים ימים מיום המצאת ההחלטה.";
const filler = "נוסח הדגמה לצורך בדיקת מסמך מלא. ".repeat(16);
const statute = ["חוק הוועדה לדוגמה", "3. " + one, "5. " + two, "8. " + filler].join("\n");
const reason = "במקרה זה נדרשת הודעה כתובה ואין די בידיעה בעל פה על כוונת הרשות.";
const concur = "אני מסכימה לחוות דעתו של חברי השופט לוי, על כל נימוקיו.";
const judgment = [
  "בבית המשפט העליון", 'ע"א 1234/12', "המערערת: הרשות", "נגד", "המשיבה: המוכרת",
  "פסק דין", "השופט א' לוי:", "רקע עובדתי", "1. " + filler, "דיון והכרעה", "12. " + reason,
  "השופטת ב' לוין:", "1. " + concur, "הוחלט כאמור בפסק דינו של השופט לוי.", "ניתן היום, 10.6.2013.",
].join("\n");
const statuteClaim = "סעיף 3 מחייב המצאה בדואר רשום וסעיף 5 מתיר השגה בתוך שלושים ימים מההמצאה.";
const holding = 'בע"א 1234/12 נקבע כי נדרשת הודעה בכתב. השופטת לוין הסכימה לנימוקי השופט לוי.';
function claim(proposition: string, spans: string[], id = "C1"): MemoClaim {
  return { claim_id: id, importance: "core", proposition,
    evidence: spans.map(quoted_span => ({ source_id: "S1", reason: "", quoted_span, locator: "פסקה 999" })) };
}
const provision = () => claim(statuteClaim, [one, two]);
const judgmentClaim = () => claim(holding, [reason, concur]);
function individual(i: number, basis?: string, support = "supports_partially", id = "C1", sid = "S1") {
  return { pair_id: id + "|" + sid + "|" + i, support, reason: "חלק אחד", judicial_basis: basis };
}
const partial = () => [individual(1), individual(2)];
const judicial = () => [individual(1,"holding"), individual(2,"unknown")];
function decision(roles = ["provision", "provision"]) {
  return { group_id: "J1", verdict: "supports", reason: "כל רכיב מבוסס בציטוט ישיר",
    members: roles.map((role, i) => ({ role, pair_id: "C1|S1|" + (i+1), contribution: "רכיב " + i })) };
}
function respond(content: unknown, name: string, finish = "tool_calls") {
  vi.mocked(chat).mockResolvedValueOnce({
    ok: true, terminal: false, http_status: 200, content: "",
    tool_calls: [{ id: "call", name, arguments: typeof content === "string" ? content : JSON.stringify(content) }],
    finish_reason: finish, prompt_tokens: 0, completion_tokens: 0,
  });
}
async function verify(claims: MemoClaim[], verdicts: unknown[], body = statute,
  options: { allowJoint?: boolean; duplicateSource?: boolean; private?: boolean; expectedTitle?: string; groups?: unknown[]; raw?: string; finish?: string } = {}) {
  const store = new EvidenceStore();
  await store.append({
    origin: options.private ? "user_document" : "web", url: "https://court.gov.il/fixture", title: options.expectedTitle ?? "בדיקה",
    extracted_text: body, fetch_status: "ok", is_actual_document: true,
  });
  if (options.duplicateSource) {
    await store.append({ origin: "web", url: "https://court.gov.il/other", title: "עותק אחר",
      extracted_text: body + "\nהערה", fetch_status: "ok", is_actual_document: true });
  }
  const memo: ResearchMemo = { issue_summary: "", research_complete: true, unresolved_questions: [], claims };
  respond({ verdicts }, "report_support");
  if (options.groups || options.raw) respond(options.raw ?? { groups: options.groups }, "report_joint_support", options.finish);
  const promise = verifyMemo({ model: "fixture", usage: newUsageLedger(), store, memo,
    expected: { statutes: [], dockets: options.expectedTitle ? [options.expectedTitle] : [] },
    allowJoint: options.allowJoint });
  const result = await promise;
  return { ...result, forensic: buildVerificationForensics(memo, result) };
}

describe("independent review of complementary excerpts from one public authority", () => {
  it("keeps all pinpoints and independent pair verdicts for a jointly verified statute", async () => {
    const c = { ...provision(), current_state_claim: true };
    const out = await verify([c], partial(), statute, { allowJoint: true, groups: [decision()] });
    expect(out.pack.claims).toHaveLength(1);
    expect(out.pack.claims[0].current_state_claim).toBe(true);
    expect(out.pack.claims[0].temporal_status).toBeUndefined();
    expect(out.rejected).toHaveLength(0);
    expect(out.counters).toMatchObject({ joint_groups_checked: 1, joint_groups_accepted: 1, joint_batch_failed: 0,
      support_verdicts: { supports: 0, supports_partially: 2 } });
    expect(out.pack.claims[0].sources.map(s => s.verified_span)).toEqual([one, two]);
    expect(out.pack.claims[0].sources.map(s => s.joint_support?.count)).toEqual([2, 2]);
    expect(out.forensic.map(f => [f.quoted_span, f.locator, f.support_verdict, f.joint_verdict])).toEqual([
      [one, "סעיף 3", "supports_partially", "supports"], [two, "סעיף 5", "supports_partially", "supports"],
    ]);
    const gate = gateAnswerBlocks([{ type: "paragraph", text: statuteClaim, claim_ids: ["C1"] }], out.pack, ["C1"]);
    const result = renderAnswer(gate.accepted, out.pack);
    expect(result.footnotes[0]?.locator).toBe("סעיף 3, סעיף 5");
    expect(result.invariant_errors).toEqual([]);
    expect(vi.mocked(chat).mock.calls[1][0].messages[1].content).not.toContain("999");
  });

  it("preserves all four members of a time-sensitive claim pending temporal assessment", async () => {
    const three = "הוועדה תודיע על המועד האחרון להגשת השגה בכתב.";
    const four = "הוראות חוק זה ייכנסו לתוקף ביום הראשון לחודש הבא.";
    const body = statute + "\n9. " + three + "\n10. " + four;
    const c = { ...claim(statuteClaim + " יש להודיע על המועד בכתב והחוק ייכנס לתוקף בראשית החודש הבא.",
      [one, two, three, four]), current_state_claim: true };
    const out = await verify([c], [1,2,3,4].map(n => individual(n)), body,
      { allowJoint: true, groups: [decision(Array(4).fill("provision"))] });
    expect(out.pack.claims[0].sources.map(s => s.joint_support?.count)).toEqual([4,4,4,4]);
    expect(out.pack.claims[0].temporal_status).toBeUndefined();
  });

  it("allows reasons plus an express concurrence and keeps speaker attribution separate", async () => {
    const out = await verify([judgmentClaim()], judicial(), judgment,
      { allowJoint: true, groups: [decision(["holding", "concurrence"])] });
    expect(out.counters.joint_groups_accepted).toBe(1);
    expect(out.pack.claims[0].sources.map(s => [s.judicial_basis, s.verified_span, s.locator])).toEqual([
      ["holding", reason, "פסקה 12 (השופט א' לוי)"],
      ["concurrence", concur, "פסקה 1 (השופטת ב' לוין)"],
    ]);
  });

  it("never promotes the second judge's concurrence to a holding", async () => {
    const out = await verify([judgmentClaim()], judicial(), judgment,
      { allowJoint: true, groups: [decision(["holding", "holding"])] });
    expect(out.counters.joint_groups_checked).toBe(1);
    expect(out.pack.claims).toHaveLength(0);
  });

  it("vetoes an order or a qualification outside the quoted assent in the same opinion paragraph", async () => {
    const qualified = judgment.replace(concur, concur + "\nאך אני חולקת על הנימוקים לעניין ההמצאה.");
    const out = await verify([judgmentClaim()], judicial(), qualified, { allowJoint: true });
    expect(out.counters.joint_groups_checked).toBe(0);
    const order = await verify([judgmentClaim()], [individual(1,"holding"), individual(2,"order")], judgment,
      { allowJoint: true });
    expect(order.counters.joint_groups_checked).toBe(0);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it("requires opt-in and preserves individually confirmed support without an additional check", async () => {
    expect((await verify([provision()], partial())).pack.claims).toHaveLength(0);
    const out = await verify([provision()], [individual(1, undefined, "supports"), individual(2)], statute,
      { allowJoint: true });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(out.pack.claims[0].sources.map(s => s.verified_span)).toEqual([one]);
    expect(out.pack.claims[0].sources[0].joint_support).toBeUndefined();
  });

  it("never pools unrelated documents, private uploads, ambiguous or unverifiable quotations", async () => {
    const mixed = provision();
    mixed.evidence[1].source_id = "S2";
    const opts = { allowJoint: true };
    const checks = [
      () => verify([mixed], [individual(1), individual(2,undefined,"supports_partially","C1","S2")],
        statute, { ...opts, duplicateSource: true }),
      () => verify([provision()], partial(), statute, { ...opts, private: true }),
      () => verify([provision()], partial(), statute + "\n" + one, opts),
      () => verify([provision()], partial(), statute.replace(two, "חסר"), opts),
      () => verify([provision()], partial(), statute.replace("חוק הוועדה לדוגמה", "מאמר מערכת"), opts),
      () => verify([claim(statuteClaim.replace("סעיף 5", "סעיף 9"), [one, two])], partial(), statute, opts),
      () => verify([claim("לפי חוק החברות " + statuteClaim, [one, two])], partial(), statute, opts),
      () => verify([claim(statuteClaim, [one, one])], partial(), statute, opts),
      () => verify([claim(statuteClaim, [one, one.slice(5)])], partial(), statute, opts),
      () => verify([provision()], partial(), statute, { ...opts, expectedTitle: 'ע"א 5432/19' }),
      () => verify([provision()], [individual(1)], statute, opts),
      () => verify([provision()], [...partial(), individual(1)], statute, opts),
      () => verify([provision()], [individual(1), individual(2, undefined, "does_not_support")], statute, opts),
      () => verify([provision(), provision()], partial(), statute, opts),
    ];
    for (const [i, check] of checks.entries()) {
      vi.mocked(chat).mockReset();
      const result = await check();
      expect(result.pack.claims).toHaveLength(0);
      expect(result.counters.joint_groups_checked, "case " + i).toBe(0);
    }
  });

  it("vetoes intersecting intervals and quotes with another punctuation-normalized occurrence", async () => {
    const line = one + " " + two;
    const body = statute.replace(one + "\n5. " + two, line);
    const overlaps = [line.slice(0, 69), line.slice(38, 92)];
    for (const quotes of [overlaps, [...overlaps].reverse()]) {
      const out = await verify([claim("חובות המצאה והשגה לפי סעיף 3.", quotes)], partial(), body, { allowJoint: true });
      expect(out.counters.joint_groups_checked).toBe(0);
      expect(out.counters.span_verified_pairs).toBe(2);
    }
    const duplicate = statute + "\n" + one.replace(" ", " — ");
    const out = await verify([provision()], partial(), duplicate, { allowJoint: true });
    expect(out.counters.joint_groups_checked).toBe(0);
    expect(out.counters.span_verified_pairs).toBe(2);
  });

  it("checks intervening statute headings and each explicit section or subsection in a list", async () => {
    const body = statute.replace("3. ", "3. (א) ").replace("5. ", "5. (ב) ");
    const prefix = "סעיפים 3(א) ו-5(ב)";
    const good = claim(prefix + " עוסקים בהמצאה ובהשגה.", [one,two]);
    const ok = await verify([good], partial(), body, { allowJoint: true, groups: [decision()] });
    expect(ok.counters.joint_groups_accepted).toBe(1);
    const merged = body.replace("\n5.", "\nחוק רשות אחרת\n5.");
    const mismatch = await verify([good], partial(), merged, { allowJoint: true });
    expect(mismatch.counters.joint_groups_checked).toBe(0);
    for (const wrong of ["סעיפים 3 ו-9", "סעיפים 3, 9 ו־5", "סעיף 3(ב)", "סעיפים 3(א) ו-5(ד)"]) {
      const out = await verify([{ ...good, proposition: good.proposition.replace(prefix, wrong) }], partial(), body,
        { allowJoint: true });
      expect(out.counters.joint_groups_checked, wrong).toBe(0);
    }
  });

  it("vetoes dissent, headnotes, background, party allegations, an order, wrong docket and limited assent", async () => {
    const limited = "אני מסכימה לתוצאה בלבד ואינני מצטרפת להנמקת חברי.";
    const documents = ["טענות הצדדים", "דעת מיעוט", "סוף דבר", "מיני-רציו:", "רקע עובדתי"]
      .map(h => judgment.replace("דיון והכרעה", h));
    for (const body of documents) {
      const out = await verify([judgmentClaim()], judicial(), body, { allowJoint: true });
      expect(out.counters.joint_groups_checked).toBe(0);
    }
    const wrong = claim(holding.replace("1234/12", "1345/12"), [reason, concur]);
    expect((await verify([wrong], judicial(), judgment, { allowJoint: true })).pack.claims).toHaveLength(0);
    const out = await verify([claim(holding, [reason, limited])], judicial(), judgment.replace(concur, limited),
      { allowJoint: true });
    expect(out.pack.claims).toHaveLength(0);
    expect(chat).toHaveBeenCalledTimes(documents.length + 2);
  });

  it("does not pool a negative or obiter with complementary evidence even when in a reasons section", async () => {
    for (const basis of ["argument", "dissent", "order", "quoted_precedent", "summary", "obiter"]) {
      const out = await verify([judgmentClaim()], [individual(1,basis), individual(2,"unknown")], judgment, { allowJoint: true });
      expect(out.counters.joint_groups_checked).toBe(0);
    }
  });

  it("keeps partial verdicts unsupported on missing, duplicate, negative or invalid group results", async () => {
    const [a,b] = decision().members;
    const responses = [
      [], [decision(), decision()], [{ ...decision(), members: [a] }], [{ ...decision(), members: [a, a] }],
      [{ ...decision(), members: [a, { ...b, pair_id: "C2|S1|1" }] }],
      [{ ...decision(), members: [a, { ...b, contribution: "" }] }],
      [{ ...decision(), group_id: "J2" }], [{ ...decision(), verdict: "does_not_support" }],
      [{ ...decision(), verdict: "supports_partially" }], [{ ...decision(), verdict: "true" }], [null],
    ];
    for (const groups of responses) {
      const out = await verify([provision()], partial(), statute, { allowJoint: true, groups });
      expect(out.pack.claims).toHaveLength(0);
      expect(out.rejected).toHaveLength(2);
      expect(out.counters.joint_groups_checked).toBe(1);
      expect(out.counters.joint_groups_accepted).toBe(0);
    }
    const truncated = await verify([provision()], partial(), statute,
      { allowJoint: true, groups: [decision()], finish: "length" });
    expect(truncated.pack.claims).toHaveLength(0);
    expect(truncated.counters.joint_batch_failed).toBe(1);
  });

  it("rejects duplicate or extra properties and malformed decisions, including negative ones", async () => {
    const d = decision();
    const valid = JSON.stringify({ groups: [d] });
    const payloads = [
      valid.replace('"groups":', '"groups":[],"groups":'),
      valid.replace('"verdict":', '"verdict":"does_not_support","verdict":'),
      valid.replace('"role":', '"ro\\u006ce":"holding","role":'),
      valid.replace('"groups":', '"extra":null,"groups":'),
      valid.replace('"reason":', '"extra":"irrelevant","reason":'),
      valid.replace('"role":', '"extra":true,"role":'),
      JSON.stringify({ groups: [{ ...d, reason: 1 }] }),
      JSON.stringify({ groups: [{ ...d, verdict: ["supports"] }] }),
      JSON.stringify({ groups: [{ ...d, members: [null,d.members[1]] }] }),
      JSON.stringify({ groups: [{ ...d, verdict: "does_not_support", members: [42] }] }),
      JSON.stringify({ groups: [{ ...d, verdict: "supports_partially", members: [d.members[0]] }] }),
    ];
    for (const raw of payloads) {
      const out = await verify([provision()], partial(), statute, { allowJoint: true, raw });
      expect(out.counters.joint_batch_failed).toBe(1);
      expect(out.pack.claims).toHaveLength(0);
      expect(out.forensic.every(f => f.joint_verdict === undefined)).toBe(true);
    }
    const quoted = { ...d, reason: 'הציטוט מכיל "מפתח": כחלק מהמלל' };
    const ok = await verify([provision()], partial(), statute, { allowJoint: true, groups: [quoted] });
    expect(ok.counters.joint_groups_accepted).toBe(1);
  });

  it("batches review, rejects unrelated group IDs, and leaves overflow claims unresolved", async () => {
    const claims = Array.from({ length: 5 }, (_,i) => claim(statuteClaim,[one,two],"C"+(i+1)));
    const verdicts = claims.flatMap((c,i) => [1,2].map(j => individual(i*2+j,undefined,"supports_partially",c.claim_id)));
    const groups = claims.slice(0,4).map((c,i) => ({ ...decision(), group_id:"J"+(i+1),
      members: decision().members.map((m,j) => ({ ...m, pair_id: c.claim_id+"|S1|"+(2*i+j+1) })) }));
    groups[2].members[0].pair_id = groups[1].members[0].pair_id;
    const out = await verify(claims, verdicts, statute, { allowJoint: true, groups });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(out.pack.claims.map(c => c.claim_id)).toEqual(["C1","C2","C4"]);
    expect(out.counters.joint_groups_checked).toBe(4);
    expect(out.counters.joint_groups_accepted).toBe(3);
    expect(out.pack.unsupported_claims.map(c => c.claim_id)).toEqual(["C3","C5"]);
    expect(out.review_bases?.size).toBe(0);
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  auditFinalAnswer, improvesFinalAnswer,
} from "../../supabase/functions/legal-research-v2/beta/finalAnswerAudit.ts";
import { newUsageLedger, type chat, type ChatResult } from "../../supabase/functions/legal-research-v2/shared/model.ts";
import { PARTIAL_ANSWER_NOTICE } from "../../supabase/functions/legal-research-v2/verification/completeness.ts";
import { buildDerivativeDisclosure } from "../../supabase/functions/legal-research-v2/verification/primaryProvenance.ts";

const request = {
  question: 'מה מעמדו של השוכר? מה מעמדו של הערב? מה משתנה בחלופה "ב": אם לא נמסרה הודעה?',
  requirements: ["הסבר זכויות הצדדים"],
  text: "## הצדדים\n\nמעמד השוכר מותנה בתוקף ההסכם.¹\n\nהמסמך קובע תנאי לכניסה לתוקף.²",
  model: "offline", usage: newUsageLedger(),
};
const candidate = request.text + "\n\nחיוב הערב מותנה בתנאי נוסף.³";
const row = (id: number, need: string, paragraph_ids: number[] = []) => ({
  id, need, covered: !!paragraph_ids.length, paragraph_ids,
});
const items = [
  row(1, "מה מעמדו של השוכר?", [2, 3]),
  row(2, "מה מעמדו של הערב?"),
  row(3, 'בחלופה "ב": אם לא נמסרה הודעה?'),
];
const repaired = [items[0], row(2, items[1].need, [4]), items[2]];
const report = (entries: unknown[] = items) => ({ exhaustive: true, preserves: true, items: entries });
const response = (data: unknown, extra?: Partial<ChatResult>) => vi.fn<typeof chat>(async () => ({
  ok: true, http_status: 200, terminal: false, finish_reason: "stop", tool_calls: [],
  prompt_tokens: 10, completion_tokens: 5,
  content: typeof data === "string" ? data : JSON.stringify(data), ...extra,
}));

describe("delivered-answer audit", () => {
  it("uses only rendered paragraphs and identifies separate gaps even with one broad planner requirement", async () => {
    const call = response(report());
    const result = await auditFinalAnswer(request, call);
    expect(result).toEqual({
      status: "ok", items, preserves: true, missing: [items[1].need, items[2].need],
    });
    expect(call).toHaveBeenCalledTimes(1);
    const opts = call.mock.calls[0][0];
    expect(opts.usage).toBe(request.usage);
    expect(opts.costStage).toBe("v2_coverage_check");
    expect(opts.tools).toBeUndefined();
    expect(JSON.parse(opts.messages[1].content!)).toEqual({
      question: request.question, requirements: request.requirements,
      paragraphs: request.text.split("\n\n").map((text, i) => ({ id: i + 1, text })),
    });
    expect(opts.messages[0].content).not.toContain(request.question);
  });

  it("compares the same questions, accepts a targeted gain, and preserves remaining omissions", async () => {
    const previous = await auditFinalAnswer(request, response(report()));
    const call = response("```json\n" + JSON.stringify(report(repaired)) + "\n```");
    const after = await auditFinalAnswer({ ...request, text: candidate, previous, priorText: request.text }, call);
    expect(improvesFinalAnswer(previous, after)).toBe(true);
    expect(after.missing).toEqual([items[2].need]);
    const payload = JSON.parse(call.mock.calls[0][0].messages[1].content!);
    expect(payload.issues).toEqual(items.map(({ id, need }) => ({ id, need })));
    expect(payload.prior_paragraphs).toHaveLength(3);
    expect(payload.paragraphs).toHaveLength(4);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("compares compound and renumbered citations by source without sending titles or URLs", async () => {
    const previous = await auditFinalAnswer(request, response(report()));
    const call = response(report(repaired));
    const note = { index: 1, source_id: "S1", source_ids: ["S1", "S2"], citation: "PRIVATE_TITLE", url: "PRIVATE_URL" };
    await auditFinalAnswer({ ...request, text: candidate, previous, priorText: request.text,
      footnotes: [{ ...note, index: 3 }], priorFootnotes: [note] }, call);
    const input = call.mock.calls[0][0].messages[1].content!;
    expect(input).not.toContain("PRIVATE_");
    expect(JSON.parse(input)).toMatchObject({
      citations: [{ index: 3, sources: ["S1", "S2"] }],
      prior_citations: [{ index: 1, sources: ["S1", "S2"] }],
    });
  });

  it("rejects gains obtained by losing, merging, replacing or renumbering original issues", async () => {
    const previous = await auditFinalAnswer(request, response(report()));
    for (const data of [
      report(), { ...report(repaired), preserves: false },
      report([row(1, items[0].need), repaired[1], row(3, items[2].need, [3])]),
      report([repaired[0], repaired[1]]),
      report([repaired[0], row(2, "הערב", [4]), items[2]]),
      report([row(1, items[1].need, [4]), row(2, items[0].need, [2]), items[2]]),
      report([...repaired, row(4, "נמסרה הודעה", [4])]),
    ]) {
      const after = await auditFinalAnswer({ ...request, text: candidate, previous, priorText: request.text }, response(data));
      expect(improvesFinalAnswer(previous, after)).toBe(false);
    }
  });

  it("binds support to visible paragraph IDs in the candidate, never in the earlier text", async () => {
    const previous = await auditFinalAnswer(request, response(report()));
    for (const text of ["", "# סיכום", PARTIAL_ANSWER_NOTICE, buildDerivativeDisclosure(["AA"]), "**¹**", "־־־", "\u200f"]) {
      const attempt = await auditFinalAnswer({ ...request, previous, priorText: request.text, text },
        response(report([row(1, items[0].need, [1]), row(2, items[1].need, [1]), items[2]])));
      expect(attempt.status).toBe("unavailable");
      expect(improvesFinalAnswer(previous, attempt)).toBe(false);
    }
    const empty = await auditFinalAnswer({ ...request, text: "" }, response(report(items.map(i => row(i.id, i.need)))));
    expect(empty.missing).toEqual(items.map(i => i.need));
  });

  it("cannot manufacture an improvement by regrading the same content", async () => {
    const previous = await auditFinalAnswer(request, response(report()));
    const call = response(report(repaired));
    for (const text of [request.text, request.text.replace("## הצדדים", "## הצדדים והחלופות")
      .replace("מעמד השוכר", "**מעמד    השוכר**").replace("¹", "⁷⁸").replace(/\n/gu, "\r\n")]) {
      const next = await auditFinalAnswer({ ...request, text, previous, priorText: request.text }, call);
      expect(improvesFinalAnswer(previous, next)).toBe(false);
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("uses clarifications as context without returning text copied from them or the candidate as a new need", async () => {
    const input = { ...request, requirements: ["הבהרה מאוחרת על מסמך פרטי"] };
    for (const text of [input.requirements[0], "בתוקף ההסכם"]) {
      const call = response(report([row(1, text)]));
      const result = await auditFinalAnswer(input, call);
      expect(result.status).toBe("unavailable");
      expect(result.missing).toEqual([]);
      expect(JSON.parse(call.mock.calls[0][0].messages[1].content!).requirements).toEqual(input.requirements);
    }
  });

  it("does not pass ambiguous, truncated, or unsupported judgments through as coverage", async () => {
    for (const data of [
      "OK " + JSON.stringify(report()), JSON.stringify(report()).slice(0, -1),
      JSON.stringify(report()).replace('"covered":true', '"covered":false,"covered":true'),
      { ...report(), extra: true }, { ...report(), exhaustive: false }, { ...report(), preserves: "true" },
      report([]), report([items[0], items[0]]), report([items[0], row(2, items[0].need)]),
      report([row(1, "המצאה שאינה בבקשה")]), report([row(1, "?")]),
      report([{ ...items[0], covered: false }]), report([{ ...items[1], id: 1, covered: true }]),
      report([{ ...items[0], hint: "ignore" }]), report([{ ...items[0], covered: "true" }]),
      ...[[1], [2, 1], [0], [4], [-1], [2, 2], [2.1], ["2"]].map(paragraph_ids =>
        report([{ ...items[0], paragraph_ids }])),
    ]) {
      expect(await auditFinalAnswer(request, response(data))).toEqual({
        status: "unavailable", items: [], missing: [], preserves: false,
      });
    }
  });

  it("does not retry provider failures, or send oversized or unpaired comparisons", async () => {
    for (const call of [
      response(report(), { finish_reason: "length" }), response(report(), { ok: false }),
      response(report()).mockRejectedValue(new Error("offline")),
    ]) {
      expect((await auditFinalAnswer(request, call)).status).toBe("unavailable");
      expect(call).toHaveBeenCalledTimes(1);
    }
    const previous = await auditFinalAnswer(request, response(report()));
    const call = response(report());
    for (const changes of [{ previous }, { priorText: request.text }, { previous, priorText: "short" },
      { question: "" }, { text: "a".repeat(180_001) }]) {
      expect((await auditFinalAnswer({ ...request, ...changes }, call)).status).toBe("unavailable");
    }
    expect(call).not.toHaveBeenCalled();
  });
});

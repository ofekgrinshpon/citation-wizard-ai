import { describe, expect, it } from "vitest";
import {
  advancePaper, assemblePaper, canEditPaper, loadPreviousPaper, paperProgress, startPaper,
  type PaperSnapshot,
} from "../../supabase/functions/legal-research-v2/academic/paper.ts";
import { DEFAULT_BUDGETS, type Footnote, type Intake } from "../../supabase/functions/legal-research-v2/types.ts";
import { classifyStall, isPaperHandoff, RESUME_WATCHDOG } from "../../supabase/functions/legal-research-v2/beta/resumePolicy.ts";
import type { SupabaseClient } from "../../supabase/functions/legal-research-v2/shared/primitives.ts";

function intake(patch: Partial<NonNullable<Intake["task_plan"]>> = {}): Intake {
  return {
    run_id: "run", question: "כתוב סמינריון בנושא היחס בין שתי זכויות", normalized_question: "סמינריון",
    attachment_owner_id: "owner", attachment_text: null,
    budgets: DEFAULT_BUDGETS, docket_obligations: [], statute_obligations: [],
    task_plan: {
      version: 1, kind: "paper", requirements: ["התייחסות לשתי הזכויות"],
      jurisdictions: ["IL"], as_of: null, document_scope: "none", external_search: true,
      public_terms: [], chapters: ["טיעון מרכזי", "עמדה נגדית"], ...patch,
    },
  };
}

function out(label: string, href = "a", locator = "עמ׳ 5") {
  return {
    completeness_status: "complete", research_complete: true, invariant_errors: [],
    paper_origins: { S1: "same-body" },
    paper_blocks: [{ type: "paragraph", text: label, source_ids: ["S1"] }],
    verified_evidence: {
      claims: [{
        claim_id: "C1", proposition: label, importance: "core", support_status: "supported",
        sources: [{
          source_id: "S1", display_title: "מקור " + href, url: "https://example.org/query?id=" + href,
          support: "supports", verified_span: "span " + label, locator,
        }],
      }], unsupported_claims: [],
    },
  };
}

const roundTrip = (i: Intake): Intake => JSON.parse(JSON.stringify(i));
const begin = () => startPaper(intake(), { conversationId: "conv" });
function complete() {
  const body = advancePaper(begin(), out("מחקר רקע")).next!;
  const next = advancePaper(roundTrip(body), out("ממצא ראשון", "a", "עמ׳ 12")).next!;
  const conclusion = advancePaper(roundTrip(next), out("ממצא שני", "b")).next!;
  const introduction = advancePaper(roundTrip(conclusion), out("מסקנה זו", "a")).next!;
  return advancePaper(roundTrip(introduction), out("שאלת מחקר")).result!;
}

describe("academic paper controller", () => {
  it("researches, writes the body before the conclusion and introduction, and survives a JSON checkpoint", () => {
    const first = begin();
    expect(first.paper?.phase).toBe("outline");
    const body = advancePaper(first, { ...out("השערה"), paper_outline: ["מבוא", "עמדה חדשה", "מסקנות"] }).next!;
    expect(body.paper?.queue).toEqual([1, 2, 0]);
    expect(body.academic_context?.chapter.title).toBe("עמדה חדשה");
    expect(body.task_plan?.requirements).toContain("עמדה חדשה");
    expect(body.paper?.plan.requirements).toEqual(["התייחסות לשתי הזכויות"]);
    expect(body.paper?.priorNotes).toEqual(["השערה"]);
    expect(paperProgress(body.paper!)).toContain("עמדה חדשה");
    expect(paperProgress(body.paper!)).toContain("הושלמו 0 מתוך 3");
    const after = advancePaper(roundTrip(body), out("עיקר הדברים")).next!;
    expect(paperProgress(roundTrip(after).paper!)).toContain("הושלמו 1 מתוך 3");
    expect(after.run_id).toBe(first.run_id);
    expect(after.academic_context?.completed_chapters[0].key_points).toEqual(["עיקר הדברים"]);
    expect(after.academic_context?.chapter.role).toBe("conclusion");
    expect(body.paper?.document.sections).toEqual([]);
    expect(advancePaper(roundTrip(after), out("מסקנה")).next!.academic_context?.chapter.role).toBe("introduction");
  });

  it("re-renders one footnote sequence and a bibliography, retaining local locators and distinct query URLs", () => {
    const result = complete();
    expect(result.completeness_status).toBe("complete");
    const notes = result.footnotes as Footnote[];
    expect(notes.map(f => f.index)).toEqual([1, 2, 3, 4]);
    expect(notes.map(f => f.source_id)).toEqual(["S1", "S1", "S2", "S1"]);
    expect(notes[1].locator).toBe("עמ׳ 12");
    expect(notes[3].first_occurrence).toBe(1);
    const answer = String(result.answer_markdown);
    expect(answer.indexOf("שאלת מחקר")).toBeLessThan(answer.indexOf("ממצא ראשון"));
    expect(answer.split("ביבליוגרפיה")[1].match(/מקור /g)?.length).toBe(2);
    expect(answer).not.toContain("מחקר רקע");
    expect(JSON.stringify(result.academic)).not.toContain("verified_span");
    expect(JSON.stringify(result.academic)).not.toContain("owner");
  });

  it("does not inherit a locator from an earlier chapter when a verified claim has none", () => {
    const surface = advancePaper(startPaper(intake({ chapters: ["סקירה"] })), out("רקע")).next!;
    const noLocator = out("דיון");
    Object.assign(noLocator.paper_blocks[0], { source_locators: {} });
    const conclusion = advancePaper(surface, noLocator).next!;
    const intro = advancePaper(conclusion, out("מסקנה")).next!;
    const result = advancePaper(intro, out("מבוא ראשון", "a", "עמ׳ 26")).result!;
    const notes = result.footnotes as Footnote[];
    expect(notes[0].locator).toBe("עמ׳ 26");
    expect(notes[1].locator).toBeUndefined();
    expect(notes[1].citation).not.toContain("26");
  });

  it("updates only the requested original section and can reorder without calling another researcher", () => {
    const previous = complete().paper_snapshot as PaperSnapshot;
    const options = { previous, conversationId: "conv" };
    const reorder = startPaper({ ...intake({ order: [1, 3, 2, 4] }), run_id: "order" }, options);
    expect(reorder.paper?.phase).toBe("assemble");
    const reordered = assemblePaper(reorder.paper!);
    expect(reordered.footnotes.map(f => f.source_id)).toEqual(["S1", "S2", "S1", "S1"]);
    const edit = startPaper({ ...intake({ edit_section: 2, order: [1, 3, 2, 4] }), run_id: "edit" }, options);
    expect(edit.academic_context?.chapter.existing_text_excerpt).toBe("ממצא ראשון");
    const updated = advancePaper(edit, out("פסקה מתוקנת", "c")).result!;
    const snapshot = updated.paper_snapshot as PaperSnapshot;
    expect(snapshot.parent_run_id).toBe("run");
    expect(snapshot.revision).toBe(2);
    expect(snapshot.sections.map(s => s.revision)).toEqual([1, 1, 2, 1]);
    expect(snapshot.sections[1]).toEqual(previous.sections[2]);
    expect(updated.answer_markdown).toContain("פסקה מתוקנת");
    expect(updated.answer_markdown).not.toContain("ממצא ראשון");
    expect(previous.sections[1].blocks[0].text).toBe("ממצא ראשון");
  });

  it("rejects invalid section numbers, repeated positions and an edit that lost its verified support", () => {
    const previous = complete().paper_snapshot as PaperSnapshot;
    expect(canEditPaper({ order: [1, 2, 2, 4] }, previous)).toBe(false);
    expect(canEditPaper({ edit_section: 0 }, previous)).toBe(false);
    const edit = startPaper(intake({ edit_section: 1 }), { previous, conversationId: "conv" });
    const bad = out("מקור חסר");
    bad.paper_blocks[0].source_ids = ["S999"];
    const failed = advancePaper(edit, bad).result!;
    expect(failed.footnotes).toEqual([]);
    expect(failed.paper_snapshot).toBeNull();
    expect(failed.academic).toBeNull();
    expect(failed.answer_markdown).not.toContain("מקור חסר");
  });

  it("does not re-use failed claims or mark a shorter incomplete paper complete", () => {
    const body = advancePaper(startPaper(intake({ target_words: 5000, chapters: ["ניתוח"] })), out("שאלה")).next!;
    const partial = out("טענה שסותרת את הדין");
    Object.assign(partial.verified_evidence.claims[0], { current_state_claim: true, temporal_status: "contradicted" });
    const conclusion = advancePaper(body, partial).next!;
    const intro = advancePaper(conclusion, out("סיכום")).next!;
    const result = advancePaper(intro, out("פתיח")).result!;
    expect(result.answer_markdown).not.toContain("טענה שסותרת את הדין");
    expect(result.completeness_status).toBe("partial");
    expect(result.answer_markdown).toContain("5000");
    expect(result.research_complete).toBe(false);
  });

  it("requires a server-owned prior snapshot matching both owner and conversation", async () => {
    const snapshot = complete().paper_snapshot as PaperSnapshot;
    const admin = {
      from(table: string) {
        return {
          select() { return this; }, order() { return this; }, eq() { return this; }, limit() { return this; },
          async maybeSingle() { return { data: table === "legal_research_jobs" ? { run_id: "run" } : { snapshot } }; },
        };
      },
    } as unknown as SupabaseClient;
    expect(await loadPreviousPaper(admin, "owner", "conv")).toEqual(snapshot);
    expect(await loadPreviousPaper(admin, "other", "conv")).toBeNull();
    expect(await loadPreviousPaper(admin, "owner", "elsewhere")).toBeNull();
  });
});


describe("durable paper checkpoints", () => {
  it("revives a dropped handoff under the existing watchdog cap without replaying the previous transcript", () => {
    const next = advancePaper(begin(), out("רקע")).next!;
    const agent_state = { intake: roundTrip(next), resume: null, paper_handoff: "nonce", job: { user_id: "owner" } };
    const now = Date.now();
    const row = {
      agent_state, run_id: "run", status: "paused", auto_resume_count: 0, watchdog_claimed_at: null,
      created_at: new Date(now - 2 * RESUME_WATCHDOG.STALE_MS).toISOString(),
      last_beat_at: new Date(now - RESUME_WATCHDOG.STALE_MS).toISOString(),
    };
    expect(isPaperHandoff(agent_state, "run")).toBe(true);
    expect(classifyStall(row, now)).toBe("recoverable_no_executor");
    expect(classifyStall({ ...row, auto_resume_count: RESUME_WATCHDOG.MAX_AUTO_RESUMES }, now))
      .toBe("resume_budget_exhausted");
    expect(classifyStall({ ...row, status: "awaiting_user" }, now)).toBe("terminal_status");
    expect(classifyStall({ ...row, last_beat_at: new Date(now).toISOString() }, now)).toBe("still_alive");
    expect(isPaperHandoff(agent_state, "another-run")).toBe(false);
    expect(isPaperHandoff({ ...agent_state, job: { user_id: "another-owner" } }, "run")).toBe(false);
    expect(isPaperHandoff({ ...agent_state, paper_handoff: null }, "run")).toBe(false);
    expect(isPaperHandoff({ ...agent_state, intake: begin() }, "run")).toBe(false);
  });

  it("keeps upload page coverage and the pricing ledger in the run, never in the public paper", () => {
    const initial = begin();
    initial.attachment_manifest = [{
      source_id: "S1", file_name: "own.pdf", kind: "pdf", page_count: 1, reviewed_units: [1],
      head: "private", docket_match: false, truncated: false,
    }];
    initial.paper!.usage = {
      model_calls: 3, prompt_tokens: 4, completion_tokens: 2, prompt_tokens_per_call: [1, 1, 2],
      max_prompt_tokens_single_call: 2,
    };
    const first = advancePaper(roundTrip(initial), out("רקע")).next!;
    expect(first.attachment_manifest?.[0].reviewed_units).toEqual([1]);
    expect(first.paper?.usage?.model_calls).toBe(3);
    expect(JSON.stringify(first.paper!.document)).not.toContain("own.pdf");
    expect(JSON.stringify(first.paper!.document)).not.toContain("model_calls");
  });
});

describe("whole-paper constraints", () => {
  it("distinguishes minimum, maximum and target and counts only the final displayed note text on request", () => {
    const previous = complete().paper_snapshot as PaperSnapshot;
    function count(target_words: number, word_limit: "max" | "min" | "target", count_footnotes = false) {
      const revision = startPaper(intake({ order: [1, 2, 3, 4], word_limit, count_footnotes, target_words }),
        { previous, conversationId: "conv" });
      return assemblePaper(revision.paper!);
    }
    expect(count(2000, "max").completeness_status).toBe("complete");
    expect(count(7, "max").completeness_status).toBe("partial");
    expect(count(8, "max").completeness_status).toBe("complete");
    expect(count(8, "min").completeness_status).toBe("complete");
    expect(count(9, "min").completeness_status).toBe("partial");
    expect(count(3, "target").completeness_status).toBe("partial");
    const withNotes = count(8, "max", true);
    expect(withNotes.completeness_status).toBe("partial");
    expect(withNotes.academic?.prose_words).toBe(8);
    const actual = withNotes.footnotes.reduce((n, f) => n + f.citation.trim().split(/\s+/).length, 0);
    expect(withNotes.academic?.footnote_words).toBe(actual);
    expect(withNotes.academic?.words).toBe(actual + 8);
    expect(count(actual + 8, "max", true).completeness_status).toBe("complete");
  });

  it("allocates a chapter budget from remaining words after checkpointed prose", () => {
    const first = startPaper(intake({ target_words: 1000, word_limit: "max" }));
    expect(first.task_plan?.target_words).toBeUndefined();
    const body = advancePaper(first, out("מתווה")).next!;
    expect(body.task_plan?.target_words).toBe(380);
    const second = advancePaper(roundTrip(body), out("מילה ".repeat(500))).next!;
    expect(second.task_plan?.target_words).toBeLessThan(380);
    expect(second.research_contract).toContain("לכל היותר");
  });

  it("edits multiple original sections atomically after reordering, leaving other sections intact", () => {
    const previous = complete().paper_snapshot as PaperSnapshot;
    const options = { previous, conversationId: "conv" };
    expect(canEditPaper({ edit_sections: [1, 2, 5] }, previous)).toBe(false);
    expect(canEditPaper({ edit_sections: [1, 1] }, previous)).toBe(false);
    const first = startPaper({ ...intake({ order: [1, 3, 2, 4], edit_sections: [1, 2] }), run_id: "changed" }, options);
    expect(first.paper?.queue).toEqual([2, 0]);
    const second = advancePaper(first, out("עריכת גוף")).next!;
    expect(second.paper?.queue).toEqual([0]);
    expect(second.academic_context?.completed_chapters.some(c => c.key_points.includes("עריכת גוף"))).toBe(true);
    const edited = advancePaper(roundTrip(second), out("מבוא מתוקן")).result!;
    const snapshot = edited.paper_snapshot as PaperSnapshot;
    expect(snapshot.revision).toBe(2);
    expect(snapshot.sections.map(s => s.revision)).toEqual([2, 1, 2, 1]);
    expect(snapshot.sections[1]).toEqual(previous.sections[2]);
    expect(snapshot.sections[3]).toEqual(previous.sections[3]);
    const failed = advancePaper(roundTrip(second), { ...out("שגיאה"), completeness_status: "partial" }).result!;
    expect(failed.paper_snapshot).toBeNull();
    expect(failed.footnotes).toEqual([]);
    expect(previous.sections.map(s => s.revision)).toEqual([1, 1, 1, 1]);
  });
});


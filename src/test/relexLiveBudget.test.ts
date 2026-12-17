import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types";
import { parseTurn } from "../../supabase/functions/legal-research-v2/beta/taskPlan";
import { profileFor, applyResearchBudget } from "../../supabase/functions/legal-research-v2/beta/researchBudget";
import { initialResearchHint } from "../../supabase/functions/legal-research-v2/beta/documentFocus";
import { resumeJobAllowed } from "../../supabase/functions/legal-research-v2/beta/resumeGuard";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { preloadExtractedDocuments } from "../../supabase/functions/legal-research-v2/evidence/userDocumentSources";
import { assembleUserDocument } from "../../supabase/functions/_shared/userDocumentsCore";
import { CHAT_FAILURE_HE, CHAT_TIMEOUT_HE, recoverAssistantMessage, researchFailureMessage } from "../../supabase/functions/legal-research-v2/beta/conversation";
import { withOrdinaryReceipts } from "../../supabase/functions/legal-research-v2/shared/ordinaryReceipts";

const file = { storage_path: "owner/1.pdf", file_name: "חוזה.pdf", mime_type: "application/pdf" };
const question = "ומה המשמעות של החריג בסעיף 8 באותו חוזה?";
const raw = { kind: "answer", intent: "perform", requirements: ["ניתוח הדין"], external_search: true,
  public_terms: ["דיני חוזים"], document_scope: "targeted", prior_documents: [1] };
function fixture(): Intake {
  const turn = parseTurn(raw, question, [], [file])!;
  return { run_id: "run", question, normalized_question: question, task_plan: turn.plan,
    attachments: turn.attachments, attachment_text: null, docket_obligations: [], statute_obligations: [],
    attachment_manifest: [{ source_id: "S1", file_name: file.file_name, kind: "pdf", page_count: 20,
      head: "", docket_match: false, truncated: false }], budgets: DEFAULT_BUDGETS };
}

describe("bounded legal research", () => {
  it("limits an unambiguous clause follow-up to the selected document", () => {
    const x = fixture();
    expect(x.task_plan?.external_search).toBe(false);
    expect(x.task_plan?.public_terms).toEqual([]);
    applyResearchBudget(x);
    expect(x.research_profile).toBe("document");
    expect(x.budgets.max_agent_steps).toBe(8);
    expect(x.budgets.max_search_calls).toBe(0);
    expect(new StopPolicy(x.budgets).checkTool("read_range")).toBeNull();
    expect(DEFAULT_BUDGETS.max_search_calls).toBe(8);
    const policy = new StopPolicy(x.budgets);
    policy.steps = 4;
    expect(StopPolicy.fromJSON(x.budgets, policy.toJSON()).researchStepsLeft).toBe(2);
  });
  it("uses private page hints without pasting content or claiming coverage", async () => {
    const x = fixture();
    const store = new EvidenceStore();
    const rawPages = Array.from({ length: 20 }, (_, i) => "הוראה פרטית ".repeat(78) +
      (i === 1 ? "סעיף 80." : i === 2 ? "סעיף 8. הודעה של 30 ימים בכפוף לנספח." : i === 16 ? "למרות סעיף\u200f  8, בשנה הראשונה 14 ימים." : ""));
    const doc = assembleUserDocument({ ...file, id: "u1", docket_match: false, v2: true, remaining_global_chars: 50000, rawPages });
    x.attachment_manifest = (await preloadExtractedDocuments(store, [doc], [], 0)).manifest;
    applyResearchBudget(x);
    const hint = initialResearchHint(x, store)!;
    expect(hint).toContain("3, 17");
    expect(hint).not.toContain("הוראה פרטית");
    expect(x.attachment_manifest[0].reviewed_units ?? []).toEqual([]);
    expect(store.servedQuotes("S1")).toHaveLength(0);
  });
  it("preserves legal questions, local-only search, version choice and explicit requests for authorities", () => {
    for (const q of ["מה המשמעות של סעיף 8 בחוזה לפי הפסיקה?", "האם סעיף 8 בחוזה תקף?", question + " מצא מקור בחוק"]) {
      expect(parseTurn(raw, q, [], [file])!.plan.external_search).toBe(true);
    }
    expect(parseTurn({ ...raw, search_scope: "corpus" }, question, [], [file])!.plan.search_scope).toBe("corpus");
    expect(parseTurn({ ...raw, prior_documents: [], document_scope: "none" }, question, [], [])!.action).toBe("clarify");
    expect(parseTurn(raw, question, [{ ...file, storage_path: "owner/2.pdf" }], [file])!.plan.external_search).toBe(true);
  });
  it("retains full capacity for large, incomplete, extended or multi-jurisdiction work", () => {
    const x = fixture();
    x.task_plan = { ...x.task_plan!, kind: "review", document_scope: "full", external_search: true };
    expect(profileFor(x)).toBe("review");
    expect(profileFor({ ...x, task_plan: { ...x.task_plan, depth: "extended" } })).toBe("standard");
    expect(profileFor({ ...x, task_plan: { ...x.task_plan, jurisdictions: ["א", "ב"] } })).toBe("standard");
    for (const patch of [{ total_units: 90 }, { truncated: true }, { unreadable_units: [17] }, { partial_units: [17] }]) {
      expect(profileFor({ ...x, attachment_manifest: [{ ...x.attachment_manifest![0], ...patch }] })).toBe("standard");
    }
    applyResearchBudget(x);
    expect(x.budgets.max_agent_steps).toBe(18);
  });
  it("bounds a short question without increasing an existing tighter ceiling", () => {
    const x = fixture();
    x.attachments = []; x.attachment_manifest = [];
    x.task_plan = { ...x.task_plan!, depth: "brief", external_search: true, document_scope: "none" };
    x.budgets = { ...x.budgets, max_fetch_calls: 1 };
    applyResearchBudget(x);
    expect(x.budgets.max_agent_steps).toBe(14);
    expect(x.budgets.max_fetch_calls).toBe(1);
    expect(profileFor({ ...x, output_mode: "sources" })).toBe("standard");
    expect(profileFor({ ...x, task_plan: { ...x.task_plan, kind: "paper" } })).toBe("standard");
  });
});

describe("cost and terminal states", () => {
  it("separates the cache-aware direct estimate and conservative ledger amount", () => {
    const row = { usage_complete: true, estimate_complete: true, estimated_usd: 0.1, settled_upper_usd: 0.17, outcome: "ok" };
    const totals = (rows: unknown[]) => (withOrdinaryReceipts({}, rows) as { ordinary_direct_cost: Record<string, unknown> }).ordinary_direct_cost;
    expect(totals([row, row])).toEqual({ attempts: 2, priced_attempts: 2, estimated_usd: 0.2, settled_upper_usd: 0.34 });
    expect(totals([row, { outcome: "network_unknown" }]).estimated_usd).toBeNull();
    expect(totals([{ ...row, estimate_complete: false }]).estimated_usd).toBeNull();
    expect(totals(Array(65).fill(row)).settled_upper_usd).toBeNull();
  });
  it("keeps cap errors actionable and never echoes internal data", () => {
    expect(researchFailureMessage("ordinary_direct_failed:definitive:ordinary_spend_day_cap")).toContain("היומי");
    expect(researchFailureMessage("ordinary_spend_run_cap")).toContain("לבקשה זו");
    expect(researchFailureMessage("private text")).toBe(CHAT_FAILURE_HE);
  });
  it("prevents a stale checkpoint from reopening a closed job and retains its receipts", async () => {
    let status = "running";
    const updates: unknown[] = [];
    const conditions: unknown[] = [];
    const q = { select: () => q, eq: (key: string, value: unknown) => { conditions.push([key, value]); return q; },
      maybeSingle: async () => ({ data: { status } }), update: (body: unknown) => { updates.push(body); return q; } };
    const allowed = () => resumeJobAllowed({ from: () => q } as never, { id: "job", user_id: "user" }, "run", "running", "old");
    expect(await allowed()).toBe(true);
    status = "done"; expect(await allowed()).toBe(false);
    expect(updates).toHaveLength(0);
    status = "timed_out"; expect(await allowed()).toBe(false);
    expect(updates).toHaveLength(1);
    expect(JSON.stringify(updates)).not.toContain("agent_state");
    expect(conditions.slice(-1)).toEqual([["last_beat_at", "old"]]);
  });
  it("persists a timeout explanation once on authenticated chat recovery", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const job = { conversation_id: "c", status: "timed_out", response_message_id: null as string | null };
    const messages: Array<{ content: string }> = [];
    const admin = { from: (table: string) => {
      const q = { select: () => q, eq: () => q, is: () => q,
        insert: (x: { content: string }) => { messages.push(x); return q; },
        update: (data: object) => { if (table === "legal_research_jobs") Object.assign(job, data); return q; },
        maybeSingle: async () => ({ data: table === "legal_research_jobs" ? job : { id } }) };
      return q;
    } };
    for (let i = 0; i < 2; i++) expect(await recoverAssistantMessage(admin as never, id, "owner")).toBe(id);
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe(CHAT_TIMEOUT_HE);
  });
});

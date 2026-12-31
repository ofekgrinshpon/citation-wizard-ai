// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executePlan, newPlanMetrics } from "../../supabase/functions/legal-research-v2/agent/designAExecution.ts";
import { pendingToolCalls } from "../../supabase/functions/legal-research-v2/agent/pendingToolTurn.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import {
  AcquisitionLedger, authorityKeyOf, MAX_CONCRETE_ATTEMPTS_PER_AUTHORITY,
} from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger.ts";
import * as fetchTools from "../../supabase/functions/legal-research-v2/tools/fetch.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import * as searchTools from "../../supabase/functions/legal-research-v2/tools/search.ts";
import { DEFAULT_BUDGETS, type ToolBudgets } from "../../supabase/functions/legal-research-v2/types.ts";

type Options = Parameters<typeof executePlan>[0];
const first = { query: "ערעור ראשון", scope: "web", docket: 'ע"א 1234/21', court: "supreme", kind: "judgment", paragraphs: [1] };
const second = { ...first, query: "ערעור שני", docket: 'ע"א 5678/21' };
const url = "https://example.org/one.pdf";
const key = authorityKeyOf(first)!;

function fixture(branches: object[], limits: Partial<ToolBudgets> = {}): Options {
  const budgets = { ...DEFAULT_BUDGETS, ...limits };
  return {
    intake: {
      run_id: "test", question: "ערעור", normalized_question: "ערעור", attachment_text: null,
      docket_obligations: [], statute_obligations: [], agent_authored_answer: true,
      output_mode: "answer", research_variant: "design_a", budgets,
    },
    call: { id: "plan", name: "research_plan", arguments: JSON.stringify({ branches }) },
    turn: {
      run_id: "test", step: 0, assistant_index: 0, readable_before: 0, model_ms: 0, context_chars: 0,
      prompt_tokens: 0, completion_tokens: 0, tool_ms: 0, turn_action: "", turn_no_op: false,
    },
    store: new EvidenceStore(), policy: new StopPolicy(budgets), ledger: new AcquisitionLedger(),
    discovered: new Map(), admin: {} as never, deadlineAt: Date.now() + 60000,
    save: vi.fn(async () => true), active: vi.fn(), metrics: newPlanMetrics(),
  };
}

function result(docket: string, link = url): searchTools.SearchToolOutput {
  return { scope: "web", results: [{ result_id: "", title: docket + " בית המשפט העליון פסק דין",
    url: link, origin: "web", candidate_kind: "document" }] };
}

const read: typeof fetchTools.runFetch = async (store, discovered, input, _ledger, opts) => {
  const candidate = discovered.get(input.result_id!)!;
  if (!opts?.reserveHttpAttempt?.() || opts.reserveHttpAttempt() || opts.reserveHttpRetry) return { ok: false };
  const body = [
    "בבית המשפט העליון", input.expected_identity!.docket, "בפני:", "כבוד השופט א׳ לדוגמה",
    "המערער: פלוני", "נגד", "המשיב: אלמוני", "פסק דין", "השופט א׳ לדוגמה:", "דיון והכרעה",
    "1. לפנינו ערעור על פסק הדין שניתן בעניינם של הצדדים במסגרת ההליך המתואר כאן.",
    "2. נשקול את כלל הטענות ואת נסיבות המקרה המיוחדות כפי שהן עולות מעיון במסמכים.",
    "3. לאחר בחינת הדברים במלואם." + " טקסט מלאכותי למטרת בדיקה מקומית.".repeat(65),
    "ניתן היום, 1.1.2023",
  ].join("\n");
  const s = await store.append({ ...candidate, fetch_status: "ok", is_actual_document: true, extracted_text: body });
  return { ok: true, source_id: s.source_id, authority_identity_corroborated: true };
};

beforeEach(() => {
  resetResultIds();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network call"); }));
  vi.spyOn(searchTools, "runSearch").mockImplementation(async (_, input) =>
    input.query === second.query ? result(second.docket, "https://example.org/two.pdf") : result(first.docket));
  vi.spyOn(fetchTools, "runFetch").mockImplementation(read);
});

afterEach(() => {
  const network = globalThis.fetch;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(network).not.toHaveBeenCalled();
});

describe("Design A plan execution", () => {
  it("shares the final search and opening but preserves each requested paragraph", async () => {
    const o = fixture([first, { ...first, paragraphs: [2] }]);
    o.policy.search_calls.official = o.intake.budgets.max_search_calls - 1;
    o.policy.fetch_calls = o.intake.budgets.max_fetch_calls - 1;
    const out = await executePlan(o);
    expect(out).toMatchObject({ branches: [
      { result_id: "R1", source_id: "S1", identity_match: true, excerpts: [{ paragraph: 1, quote_id: "S1-q1" }] },
      { result_id: "R1", source_id: "S1", identity_match: true, excerpts: [{ paragraph: 2, quote_id: "S1-q2" }] },
    ] });
    expect(o.metrics).toMatchObject({ search_requests: 1, read_requests: 1, matched: 2, excerpts: 2, gaps: 0 });
    expect(o.policy.totalSearchCalls).toBe(o.intake.budgets.max_search_calls);
    expect(o.policy.fetch_calls).toBe(o.intake.budgets.max_fetch_calls);
    expect(o.turn.plan).toBeUndefined();
    // Both quotas are now exhausted. The existing results and body can still be read.
    expect(await executePlan(o)).toEqual(out);
    expect(searchTools.runSearch).toHaveBeenCalledTimes(1);
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(1);
  });

  it("coalesces equivalent URLs found under separate queries, keeping both result IDs", async () => {
    vi.mocked(searchTools.runSearch).mockResolvedValueOnce(result(first.docket))
      .mockResolvedValueOnce(result(first.docket, url + "?utm_source=other#page=2"));
    const o = fixture([first, { ...first, query: "עותק נוסף" }], { max_fetch_calls: 1 });
    expect(await executePlan(o)).toMatchObject({ branches: [
      { result_id: "R1", source_id: "S1" }, { result_id: "R2", source_id: "S1" },
    ] });
    expect(searchTools.runSearch).toHaveBeenCalledTimes(2);
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(1);
    expect(o.policy.fetch_calls).toBe(1);
  });

  it("overlaps independent requests and assigns IDs in branch order even when each second request finishes first", async () => {
    const done: string[] = [];
    let releaseSearch!: () => void, releaseRead!: () => void;
    const searchGate = new Promise<void>(resolve => { releaseSearch = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    vi.mocked(searchTools.runSearch).mockImplementationOnce(async () => {
      await searchGate;
      done.push("first search");
      return result(first.docket);
    }).mockImplementationOnce(async () => {
      done.push("second search");
      releaseSearch();
      return result(second.docket, "https://example.org/two.pdf");
    });
    vi.mocked(fetchTools.runFetch).mockImplementation(async (...args) => {
      const id = args[2].result_id!;
      if (id === "R1") await readGate;
      const out = await read(...args);
      done.push(id);
      if (id === "R2") releaseRead();
      return out;
    });
    const o = fixture([first, second]);
    expect(await executePlan(o)).toMatchObject({ branches: [
      { result_id: "R1", source_id: "S1", excerpts: [{ quote_id: "S1-q1" }] },
      { result_id: "R2", source_id: "S2", excerpts: [{ quote_id: "S2-q2" }] },
    ] });
    expect(done).toEqual(["second search", "first search", "R2", "R1"]);
    expect(o.store.get("S1")?.url).toBe(url);
    expect(o.store.get("S2")?.url).toBe("https://example.org/two.pdf");
    expect(o.metrics).toMatchObject({ search_requests: 2, read_requests: 2 });
  });

  it.each([
    { searches: 1, reason: "search_budget" },
    { searches: 2, reason: "read_budget" },
  ])("reserves only the first available slot on $reason", async ({ searches, reason }) => {
    const o = fixture([first, second], { max_search_calls: searches, max_fetch_calls: 1 });
    expect(await executePlan(o)).toMatchObject({ branches: [{ source_id: "S1" }, { reason }] });
    expect(searchTools.runSearch).toHaveBeenCalledTimes(searches);
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(1);
    expect(o.policy.fetch_calls).toBe(1);
    expect(o.policy.totalSearchCalls).toBe(searches);
  });

  it("shares the last per-authority attempt across concurrent requests for distinct URLs", async () => {
    const o = fixture([first, { ...first, query: "עותק אחר" }]);
    o.ledger.openTarget(key, { expected_identity: { docket: first.docket } });
    for (let n = 1; n < MAX_CONCRETE_ATTEMPTS_PER_AUTHORITY; n++) o.ledger.noteConcreteAttempt(key);
    vi.mocked(searchTools.runSearch).mockResolvedValueOnce(result(first.docket))
      .mockResolvedValueOnce(result(first.docket, "https://example.org/alternate.pdf"));
    expect(await executePlan(o)).toMatchObject({ branches: [{ source_id: "S1" }, { reason: "read_budget" }] });
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(1);
    expect(o.ledger.target(key)?.concrete_attempts).toBe(MAX_CONCRETE_ATTEMPTS_PER_AUTHORITY);
    expect(o.policy.fetch_calls).toBe(1);
  });

  it.each([{ scope: "corpus" }, { scope: "academic" }, { query: "מספר 123456789" }])(
    "rejects the entire mixed plan before booking an invalid second branch %j", async invalid => {
      const o = fixture([first, { ...second, ...invalid }]);
      expect(await executePlan(o)).toEqual({ error: "invalid_or_disallowed_plan", executed: false });
      expect(o.save).not.toHaveBeenCalled();
      expect(searchTools.runSearch).not.toHaveBeenCalled();
      expect(fetchTools.runFetch).not.toHaveBeenCalled();
      expect(o.policy.totalSearchCalls).toBe(0);
    },
  );

  it("keeps a valid public instruction out of private runs, other pilot arms and the memo reserve", async () => {
    const privateRun = fixture([first]);
    privateRun.intake.attachment_text = "private";
    const oldArm = fixture([first]);
    oldArm.intake.research_variant = "d7";
    const closed = fixture([first]);
    closed.turn.step = closed.policy.steps = closed.policy.researchStepLimit;
    for (const o of [privateRun, oldArm, closed]) {
      expect(await executePlan(o)).toEqual({ error: "invalid_or_disallowed_plan", executed: false });
      expect(o.save).not.toHaveBeenCalled();
    }
    expect(searchTools.runSearch).not.toHaveBeenCalled();
    expect(fetchTools.runFetch).not.toHaveBeenCalled();
  });

  it("preserves a successful sibling and refunds only an undispatched read", async () => {
    const o = fixture([first, second]);
    o.ledger.openTarget(key);
    vi.mocked(fetchTools.runFetch).mockResolvedValueOnce({ ok: false, error: "not_dispatched" });
    expect(await executePlan(o)).toMatchObject({ branches: [
      { reason: "unreadable" }, { result_id: "R2", source_id: "S1", identity_match: true },
    ] });
    expect(o.policy.fetch_calls).toBe(1);
    expect(o.ledger.attemptsRemaining(key)).toBe(MAX_CONCRETE_ATTEMPTS_PER_AUTHORITY);
    expect(o.metrics).toMatchObject({ read_requests: 1, gaps: 1, matched: 1 });
  });

  it("isolates a failed search from the sibling without retrying or minting a phantom result", async () => {
    const o = fixture([first, second]);
    vi.mocked(searchTools.runSearch).mockRejectedValueOnce(new Error("offline"));
    expect(await executePlan(o)).toMatchObject({ branches: [
      { reason: "search_failed", candidates: [] }, { result_id: "R1", source_id: "S1", identity_match: true },
    ] });
    expect(o.policy.totalSearchCalls).toBe(2);
    expect(searchTools.runSearch).toHaveBeenCalledTimes(2);
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(1);
    expect(o.store.get("S1")?.url).toBe("https://example.org/two.pdf");
  });

  it("binds the saved plan to the unanswered call, its original arguments, run, step and arm", () => {
    const o = fixture([first]);
    const messages = [{ role: "assistant" as const, content: "", tool_calls: [{
      id: o.call.id, type: "function" as const, function: { name: o.call.name, arguments: o.call.arguments },
    }] }];
    o.turn.plan = { version: 1, phase: "searching", children: [{ results: [], booked: "search" }],
      call_id: o.call.id, arguments: o.call.arguments };
    const resume = (t: Options["turn"], enabled = true) => pendingToolCalls(messages, t, "test", 0, true, enabled);
    expect(resume(o.turn)).toEqual([o.call]);
    expect(() => resume(o.turn, false)).toThrow("invalid_pending_tool_turn");
    for (const altered of [
      { run_id: "other" }, { step: 1 }, { plan: { ...o.turn.plan, arguments: "{}" } },
      { plan: { ...o.turn.plan, call_id: "other" } },
      { public_fetch: { call_id: o.call.id, attempts: 1 as const } },
    ]) expect(() => resume({ ...o.turn, ...altered })).toThrow("invalid_pending_tool_turn");
  });

  it("rejects a journal attached to another call before dispatch", async () => {
    const o = fixture([first]);
    o.turn.plan = { version: 1, call_id: "other", arguments: o.call.arguments,
      phase: "searching", children: [{ results: [], booked: "search" }] };
    await expect(executePlan(o)).rejects.toThrow("invalid_pending_tool_turn");
    expect(searchTools.runSearch).not.toHaveBeenCalled();
    expect(fetchTools.runFetch).not.toHaveBeenCalled();
  });

  it.each(["searching", "opening"])("rolls back unstarted reservations on refused %s save", async phase => {
    const o = fixture([first, second]);
    o.ledger.openTarget(key);
    o.save = async () => o.turn.plan?.phase !== phase;
    expect(await executePlan(o)).toBeNull();
    const count = phase === "opening" ? 2 : 0;
    expect(o.turn.plan?.phase).toBe(count ? "searched" : undefined);
    expect(o.policy.totalSearchCalls).toBe(count);
    expect(searchTools.runSearch).toHaveBeenCalledTimes(count);
    expect(fetchTools.runFetch).not.toHaveBeenCalled();
    expect(o.policy.fetch_calls).toBe(0);
    expect(o.ledger.attemptsRemaining(key)).toBe(MAX_CONCRETE_ATTEMPTS_PER_AUTHORITY);
    o.save = async () => true;
    expect(await executePlan(o)).toMatchObject({ branches: [{ source_id: "S1" }, { source_id: "S2" }] });
    expect(searchTools.runSearch).toHaveBeenCalledTimes(2);
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(2);
  });

  it.each(["search", "fetch"])("keeps the first finished %s and marks only its missing sibling interrupted", async op => {
    const o = fixture([first, second]);
    let snapshot!: Options;
    o.save = async () => {
      if (o.turn.plan?.first_completed?.op === op) {
        snapshot = {
          ...o, turn: structuredClone(o.turn), metrics: structuredClone(o.metrics), save: async () => true,
          policy: StopPolicy.fromJSON(o.intake.budgets, structuredClone(o.policy.toJSON())),
          ledger: AcquisitionLedger.fromJSON(structuredClone(o.ledger.toJSON())),
          discovered: structuredClone(o.discovered), store: EvidenceStore.fromJSON(structuredClone(o.store.toJSON())),
        };
      }
      return true;
    };
    await executePlan(o);
    expect(snapshot.turn.plan?.first_completed?.op).toBe(op);
    const winner = snapshot.turn.plan!.first_completed!.index;
    vi.mocked(searchTools.runSearch).mockClear();
    vi.mocked(fetchTools.runFetch).mockClear();
    const out = await executePlan(snapshot);
    const replies = out!.branches as Array<Record<string, unknown>>;
    expect(replies[winner]).toMatchObject({ identity_match: true, excerpts: [{ paragraph: 1 }] });
    expect(replies[1 - winner]).toMatchObject({ reason: op + "_interrupted" });
    expect(snapshot.metrics.interrupted).toBe(1);
    expect(searchTools.runSearch).not.toHaveBeenCalled();
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(op === "search" ? 1 : 0);
    expect(snapshot.policy.totalSearchCalls).toBe(2);
    expect(snapshot.policy.fetch_calls).toBe(op === "search" ? 1 : 2);
  });

  it("does not merge equal provider text under two different search scopes", async () => {
    const o = fixture([{ query: "topic official", scope: "web" }, { query: "topic", scope: "official" }]);
    await executePlan(o);
    expect(searchTools.runSearch).toHaveBeenCalledTimes(2);
    expect(fetchTools.runFetch).not.toHaveBeenCalled();
  });

  it.each([
    { phase: "searching", failed: "searched", reason: "search_interrupted", reads: 0 },
    { phase: "opening", failed: "opened", reason: "fetch_interrupted", reads: 1 },
  ])("does not replay uncertain shared work when resuming from $phase", async ({ phase, failed, reason, reads }) => {
    const o = fixture([first, first]);
    o.ledger.openTarget(key);
    let checkpoint!: Options;
    o.save = async () => {
      if (o.turn.plan?.phase === phase) {
        checkpoint = {
          ...o, turn: structuredClone(o.turn), metrics: structuredClone(o.metrics), save: async () => true,
          policy: StopPolicy.fromJSON(o.intake.budgets, o.policy.toJSON()),
          ledger: AcquisitionLedger.fromJSON(structuredClone(o.ledger.toJSON())),
          discovered: structuredClone(o.discovered), store: EvidenceStore.fromJSON(structuredClone(o.store.toJSON())),
        };
      }
      return o.turn.plan?.phase !== failed;
    };
    expect(await executePlan(o)).toBeNull();
    expect(await executePlan(checkpoint)).toMatchObject({ branches: [{ reason }, { reason }] });
    expect(checkpoint.metrics).toMatchObject({ interrupted: 2, gaps: 2, excerpts: 0 });
    expect(checkpoint.turn.plan).toBeUndefined();
    expect(checkpoint.store.toJSON().sources).toHaveLength(0);
    expect(checkpoint.policy.totalSearchCalls).toBe(1);
    expect(checkpoint.policy.fetch_calls).toBe(reads);
    expect(checkpoint.ledger.attemptsRemaining(key)).toBe(MAX_CONCRETE_ATTEMPTS_PER_AUTHORITY - reads);
    expect(searchTools.runSearch).toHaveBeenCalledTimes(1);
    expect(fetchTools.runFetch).toHaveBeenCalledTimes(reads);
  });
});

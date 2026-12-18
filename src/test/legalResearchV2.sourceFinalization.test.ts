import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_BUDGETS, type EvidenceSource, type Footnote, type Intake, type ResearchMemo, type VerificationOutcome } from "../../supabase/functions/legal-research-v2/types";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { assessDocumentCoverage } from "../../supabase/functions/legal-research-v2/evidence/documentTools";
import { EMPTY_ATTACHMENT_TELEMETRY } from "../../supabase/functions/legal-research-v2/evidence/userDocumentSources";
import { newAgentStats, serializeAgentState, deserializeAgentState, type AgentRunResult } from "../../supabase/functions/legal-research-v2/agent/researchAgent";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy";
import { buildCorrectionMessage, correctionBlocker, correctionWindow, usesAnswerReview } from "../../supabase/functions/legal-research-v2/agent/answerCorrection";
import { CommitTracker } from "../../supabase/functions/legal-research-v2/agent/commitPolicy";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger";
import { buildSourcePack, type SourcePack } from "../../supabase/functions/legal-research-v2/sources/sourcePack";
import { RunTimer, resumeGapPhase } from "../../supabase/functions/legal-research-v2/shared/timing";
import { newUsageLedger, type ChatResult } from "../../supabase/functions/legal-research-v2/shared/model";
import { isDirectPilotState } from "../../supabase/functions/legal-research-v2/shared/directProviderPolicy";
import { ordinaryRepairResumeError, repairCheckpointOption, repairCheckpointFields } from "../../supabase/functions/legal-research-v2/shared/ordinaryRepair";
import { freezeForCheckpoint, isValidMemoReady, MEMO_READY_VERSION, restoreMemoReadyResult } from "../../supabase/functions/legal-research-v2/beta/memoCheckpoint";
import { auditFinalAnswer, improvesFinalAnswer } from "../../supabase/functions/legal-research-v2/beta/finalAnswerAudit";
import { buildVerificationForensics } from "../../supabase/functions/legal-research-v2/verification/forensics";
import { decideResearchRepair } from "../../supabase/functions/legal-research-v2/verification/repairPolicy";
import { applyTemporalGate, newTemporalCounters, type TemporalAssessment } from "../../supabase/functions/legal-research-v2/verification/temporalValidity";
import { annotateProvenance, assessPrimaryGap } from "../../supabase/functions/legal-research-v2/verification/primaryProvenance";
import { assessAnswerCompleteness, PARTIAL_ANSWER_NOTICE } from "../../supabase/functions/legal-research-v2/verification/completeness";
import { citedClaimIds, coverageTargets, gateAnswerBlocks, reviewVerifiedBlocks, wordCount, type GateResult } from "../../supabase/functions/legal-research-v2/drafting/draft";
import { projectVerifiedSynthesis } from "../../supabase/functions/legal-research-v2/drafting/synthesis";
import { isAcademicDeliverable } from "../../supabase/functions/legal-research-v2/drafting/draftingBrief";
import { renderAnswer } from "../../supabase/functions/legal-research-v2/drafting/render";
import { applicationMissing } from "../../supabase/functions/legal-research-v2/drafting/application";
import { requiresApplication } from "../../supabase/functions/legal-research-v2/beta/taskPlan";
import { applyResearchBudget } from "../../supabase/functions/legal-research-v2/beta/researchBudget";
import { initialResearchHint } from "../../supabase/functions/legal-research-v2/beta/documentFocus";
import { assessDelivery } from "../../supabase/functions/legal-research-v2/beta/plannedTurn";
import { judgmentReview } from "../../supabase/functions/legal-research-v2/agent/judgmentReview";
import { buildAcademicYield } from "../../supabase/functions/legal-research-v2/evidence/academicYield";

// index.ts starts a Deno HTTP server and is not importable in Vitest. Compile
// its complete, verbatim pipeline declaration, including the real checkpoint
// helper and chunk limits. Do not copy/reimplement the source-mode branch or
// downlevel const: the original regression is a temporal-dead-zone error.
const filename = "supabase/functions/legal-research-v2/index.ts";
const source = readFileSync(resolve(__dirname, "../..", filename), "utf8");
const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
const declarations = ["runPipeline", "saveMemoReadyCheckpoint", "CHUNK"].map((name) => {
  const node = ast.statements.find((statement) =>
    (ts.isFunctionDeclaration(statement) && statement.name?.text === name) ||
    (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) =>
      ts.isIdentifier(declaration.name) && declaration.name.text === name)));
  if (!node) throw new Error(`Missing pipeline declaration: ${name}`);
  return node.getText(ast);
});
const compiled = ts.transpileModule(declarations.join("\n") + "\nexports.runPipeline = runPipeline;", {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

// Keep fixture types local: importing the Deno HTTP entrypoint even for a type
// would pull its URL imports into the frontend TypeScript project.
type PipelineResume = {
  agent_state: ReturnType<typeof serializeAgentState>;
  usage: ReturnType<typeof newUsageLedger>;
  started_at: number;
  chunk_index: number;
  pipeline_phase?: "memo_ready";
  pipeline_phase_version?: typeof MEMO_READY_VERSION;
  pause_kind?: "handoff" | "checkpoint";
};

type PipelineResult = {
  ok: boolean;
  paused?: boolean;
  resume?: PipelineResume;
  awaiting_user?: { question: string };
  output_mode?: string;
  source_pack: SourcePack;
  answer_markdown: string;
  footnotes: Footnote[];
  invariant_errors: string[];
  telemetry: Record<string, unknown>;
};
type PipelineOptions = { chunked?: boolean; resume?: PipelineResume };
type RunPipeline = (admin: unknown, intake: Intake, opts: PipelineOptions) => Promise<PipelineResult>;

const question = "Synthetic local evidence";
const quote = "Synthetic local evidence supports this fixture.";
const secondQuestion = "Which exception applies?";
const secondQuote = "The synthetic exception applies only to the second fixture.";
const uploadedFile = { storage_path: "test/fixture.pdf", file_name: "fixture.pdf", mime_type: "application/pdf" };

// Fake only the model response. The audit parser, issue comparison and
// paragraph validation all see the real rendered answer.
function verdict(covered: boolean[], preserves = true): ChatResult {
  const items = covered.map((value, i) => ({
    id: i + 1, need: [question, secondQuestion][i], covered: value, paragraph_ids: value ? [i + 1] : [],
  }));
  return {
    ok: true, http_status: 200, terminal: false, finish_reason: "stop", tool_calls: [],
    content: JSON.stringify({ exhaustive: true, preserves, items }), prompt_tokens: 0, completion_tokens: 0,
  };
}

function fixture({ memo = true, attachment = false, extraSource = false }: { memo?: boolean; attachment?: boolean; extraSource?: boolean } = {}) {
  const row: EvidenceSource = {
    source_id: "S1", title: "Synthetic local fixture", origin: attachment ? "user_document" : "web",
    sha256: "synthetic", extracted_text: quote, text_length: quote.length, fetched_at: "2026-01-01T00:00:00Z",
    fetch_status: "ok", is_actual_document: true,
    identity_fields: { dockets: [], statutes: [], sections: [] },
  };
  const rows = memo || attachment ? [row] : [];
  if (extraSource) rows.push({
    ...row, source_id: "S2", title: "Synthetic exception", sha256: "second", extracted_text: secondQuote, text_length: secondQuote.length,
  });
  const store = EvidenceStore.fromJSON({ seq: rows.length, sources: rows });
  const researchMemo: ResearchMemo = {
    issue_summary: question, research_complete: true, unresolved_questions: [],
    claims: [{ claim_id: "c1", importance: "core", proposition: quote, evidence: [{ source_id: row.source_id, quoted_span: quote, reason: "Fixture relevance" }] }],
    answer_blocks: [{ type: "paragraph", text: quote, claim_ids: ["c1"] }],
  };
  const agent: AgentRunResult = {
    memo: memo ? researchMemo : null, paused: false, trace: [], messages: [], discovered: new Map(),
    policy: new StopPolicy(DEFAULT_BUDGETS), commit: new CommitTracker(), ledger: new AcquisitionLedger(), stats: newAgentStats(),
  };
  const verification: VerificationOutcome = {
    pack: { claims: [{ claim_id: "c1", proposition: quote, importance: "core", support_status: "supported", sources: [{ source_id: row.source_id, display_title: row.title, verified_span: quote, support: "supports" }] }], unsupported_claims: [] },
    per_source: { S1: { readable: true, identity: true, span: true, support: true } },
    rejected: [], counters: { total_evidence_pairs: 1, identity_verified_pairs: 1, span_verified_pairs: 1, support_verdicts: { supports: 1, supports_partially: 0, does_not_support: 0 } },
  };
  const intake: Intake = {
    run_id: "synthetic-local-only", question, normalized_question: question,
    output_mode: "sources", attachments: attachment ? [uploadedFile] : [],
    attachment_owner_id: attachment ? "synthetic-user" : null,
    docket_obligations: [], statute_obligations: [], attachment_text: null, budgets: { ...DEFAULT_BUDGETS },
  };
  const preload = vi.fn(async () => ({
    ...EMPTY_ATTACHMENT_TELEMETRY,
    attachment_count: 1, attachment_documents_loaded: 1,
    attachment_chars_loaded: quote.length, attachment_sources_preloaded: [row.source_id],
  }));
  const research = vi.fn(async () => agent);
  const verify = vi.fn(async () => verification);
  const temporal = vi.fn(async () => ({ counters: newTemporalCounters(), assessments: [] as TemporalAssessment[] }));
  const modelAudit = vi.fn(async () => verdict([true]));
  const audit = vi.fn((input: Parameters<typeof auditFinalAnswer>[0]) => auditFinalAnswer(input, modelAudit));
  const delivery = vi.fn((plan, scope, text, model, usage, unresolved, documentCoverage) =>
    assessDelivery(plan, scope, text, model, usage, unresolved, documentCoverage, async () => ({
      ...verdict([true]), content: JSON.stringify({
        checks: [{ id: 1, covered: true, paragraph_ids: [1] }], additional_gap: false,
      }),
    })));
  const coverage = vi.fn(async ({ gate }: { gate: GateResult }) => {
    const verdicts = coverageTargets(gate).map(({ index }) => ({ block_index: index, coverage: "covered", reason: "Fixture verdict" }));
    return { verdicts, checked: verdicts.length };
  });
  const sourceRenderer = vi.fn(buildSourcePack);
  const answerRenderer = vi.fn(renderAnswer);
  const drafter = vi.fn(() => { throw new Error("Unexpected separate drafter call"); });
  const update = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
  const admin = { from: vi.fn(() => ({ update })) };
  const context = createContext({
    exports: {}, console, Date, performance,
    Deno: { env: { get: () => undefined } },
    // Acquisition/model/database I/O is mocked; deterministic packing,
    // rendering, telemetry and checkpoint serialization use production code.
    EvidenceStore: function () { return store; },
    preloadUserDocuments: preload, runResearchAgent: research, verifyMemo: verify,
    modelConfig: () => ({ agent: "fixture", verifier: "fixture", drafter: "fixture" }),
    newUsageLedger, isDirectPilotState, ordinaryRepairResumeError, repairCheckpointOption, repairCheckpointFields, EMPTY_ATTACHMENT_TELEMETRY, RunTimer, resumeGapPhase,
    resetEgressStateForRun: vi.fn(), runtimeDiagnosticsActive: () => false,
    serializeAgentState, deserializeAgentState, freezeForCheckpoint,
    isValidMemoReady, restoreMemoReadyResult, MEMO_READY_VERSION,
    decideResearchRepair, buildVerificationForensics, buildSourcePack: sourceRenderer,
    renderAnswer: answerRenderer, runDrafter: drafter,
    // Answer-mode control: only model verdicts are stubbed. Real gates and the
    // renderer must still produce the cited upload and its attachment telemetry.
    newTemporalCounters, applyTemporalGate, assessTemporalValidity: temporal,
    auditFinalAnswer: audit, improvesFinalAnswer, buildCorrectionMessage, correctionBlocker, correctionWindow, usesAnswerReview,
    applyResearchBudget, initialResearchHint, assessDelivery: delivery,
    assessPrimaryGap, annotateProvenance, projectVerifiedSynthesis, isAcademicDeliverable,
    citedClaimIds, gateAnswerBlocks, reviewVerifiedBlocks, agentAnswerWordCount: wordCount,
    checkAnswerBlockCoverage: coverage,
    applicationMissing, requiresApplication, judgmentReview,
    assessDocumentCoverage, assessAnswerCompleteness, PARTIAL_ANSWER_NOTICE, buildAcademicYield, egressTelemetry: () => ({}),
  });
  runInContext(compiled, context, { filename, timeout: 2000 });
  const pipeline = (context.exports as { runPipeline: RunPipeline }).runPipeline;
  return {
    agent, intake, store, researchMemo, verification, preload, research, verify, sourceRenderer, answerRenderer, drafter, update,
    audit, modelAudit, temporal, coverage, delivery,
    run: (opts: PipelineOptions = { chunked: true }) => pipeline(admin, intake, opts),
  };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network access is forbidden in pipeline fixtures"); }));
});
afterEach(() => vi.unstubAllGlobals());

function expectSourcesCompleted(result: PipelineResult, recommended: number) {
  expect(result).toMatchObject({ ok: true, output_mode: "sources", answer_markdown: "", footnotes: [], invariant_errors: [] });
  expect(result.paused).toBeUndefined();
  expect(result.source_pack.recommended).toHaveLength(recommended);
  expect(result.telemetry).toMatchObject({
    output_mode: "sources", recommended_source_count: recommended,
    drafter_invoked: false, attachment_sources_cited: [],
  });
  expect(globalThis.fetch).not.toHaveBeenCalled();
}

describe("source-mode pipeline finalization", () => {
  it.each([false, true])("completes with zero attachments (verified memo: %s)", async (memo) => {
    const f = fixture({ memo });
    const result = await f.run();
    expectSourcesCompleted(result, memo ? 1 : 0);
    expect(result.telemetry).toMatchObject({
      attachment_count: 0, attachment_documents_loaded: 0, attachment_chars_loaded: 0,
      attachment_sources_preloaded: [], attachment_extract_errors: [],
    });
    expect(f.preload).not.toHaveBeenCalled();
    expect(f.research).toHaveBeenCalledOnce();
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.verify).toHaveBeenCalledTimes(memo ? 1 : 0);
    expect(f.sourceRenderer).toHaveBeenCalledOnce();
    expect(f.answerRenderer).not.toHaveBeenCalled();
    expect(f.drafter).not.toHaveBeenCalled();
    if (memo) expect(result.source_pack.recommended[0]).toMatchObject({ source_id: "S1", excerpt: quote, span_verified: true });
  });

  it("reports a loaded, recommended upload without claiming an answer citation", async () => {
    const f = fixture({ attachment: true });
    const result = await f.run();
    expectSourcesCompleted(result, 1);
    expect(result.source_pack.recommended[0].source_id).toBe("S1");
    expect(result.telemetry).toMatchObject({
      attachment_count: 1, attachment_documents_loaded: 1, attachment_chars_loaded: quote.length,
      attachment_sources_preloaded: ["S1"], attachment_extract_errors: [], attachment_authority_rejections: 0,
      identity_verified_pairs: 1, span_verified_pairs: 1,
    });
    expect(f.preload).toHaveBeenCalledOnce();
    expect(f.answerRenderer).not.toHaveBeenCalled();
    expect(f.drafter).not.toHaveBeenCalled();
  });

  it.each(["chunk", "clarification"] as const)("preserves a %s pause and finalizes after resuming without reloading uploads", async (pause) => {
    const f = fixture({ memo: false, attachment: true });
    f.agent.paused = true;
    if (pause === "clarification") f.agent.awaiting_user = { question: "Which synthetic issue?" };
    const paused = await f.run();
    expect(paused).toMatchObject({ ok: true, paused: true, resume: { chunk_index: 1 } });
    expect(paused.telemetry).toBeUndefined();
    expect(f.sourceRenderer).not.toHaveBeenCalled();
    expect(f.verify).not.toHaveBeenCalled();
    if (pause === "clarification") expect(paused.awaiting_user).toEqual(f.agent.awaiting_user);
    else expect(paused.resume?.pause_kind).toBe("handoff");

    f.agent.paused = false;
    delete f.agent.awaiting_user;
    f.agent.memo = f.researchMemo;
    const resumed = await f.run({ chunked: true, resume: paused.resume });
    expectSourcesCompleted(resumed, 1);
    expect(resumed.telemetry).toMatchObject({ chunks_executed: 2, attachment_count: 1, attachment_documents_loaded: 1, attachment_sources_preloaded: ["S1"] });
    expect(f.preload).toHaveBeenCalledOnce();
    expect(f.research).toHaveBeenCalledTimes(2);
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.answerRenderer).not.toHaveBeenCalled();
  });

  it("finalizes a memo-ready resume without repeating the research call", async () => {
    const f = fixture({ attachment: true });
    const resume: PipelineResume = {
      agent_state: serializeAgentState({ result: f.agent, store: f.store }),
      chunk_index: 1, usage: newUsageLedger(), started_at: Date.now(),
      pipeline_phase: "memo_ready", pipeline_phase_version: MEMO_READY_VERSION,
    };
    const result = await f.run({ chunked: true, resume });
    expectSourcesCompleted(result, 1);
    expect(result.telemetry).toMatchObject({ chunks_executed: 2, attachment_count: 1, attachment_documents_loaded: 1, attachment_sources_preloaded: ["S1"] });
    expect(f.research).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.preload).not.toHaveBeenCalled();
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.update).not.toHaveBeenCalled();
    expect(f.answerRenderer).not.toHaveBeenCalled();
  });

  it("keeps answer-mode upload citations and deterministic rendering", async () => {
    const f = fixture({ attachment: true });
    f.intake.output_mode = "answer";
    f.intake.agent_authored_answer = true;
    const result = await f.run();
    expect(result.ok).toBe(true);
    expect(result.paused).toBeUndefined();
    expect(result.answer_markdown).toContain(quote);
    expect(result.footnotes).toHaveLength(1);
    expect(result.telemetry).toMatchObject({ verified_document_applications: 0, judgment_review: { judgments: 0 } });
    expect(result.footnotes[0].sources?.map((s) => s.source_id)).toEqual(["S1"]);
    expect(result.invariant_errors).toEqual([]);
    expect(result.telemetry).toMatchObject({ attachment_sources_cited: ["S1"], cited_source_count: 1, footnote_count: 1, separate_drafter_called: false });
    expect(f.answerRenderer).toHaveBeenCalledOnce();
    expect(f.audit).toHaveBeenCalledOnce();
    expect(f.research).toHaveBeenCalledOnce();
    expect(f.sourceRenderer).not.toHaveBeenCalled();
    expect(f.drafter).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

function correctionFixture() {
  const f = fixture({ extraSource: true });
  f.intake.output_mode = "answer";
  f.intake.agent_authored_answer = true;
  f.agent.stats.memo_coverage_check_triggered = 1;
  f.intake.question = f.intake.normalized_question = question + ". " + secondQuestion;

  // The first memo says research is complete. Only the review of what was
  // actually delivered detects that the second issue was left unanswered.
  const candidate = structuredClone(f.researchMemo);
  candidate.claims.push({
    claim_id: "c2", importance: "core", proposition: secondQuote,
    evidence: [{ source_id: "S2", quoted_span: secondQuote, reason: "Exception" }],
  });
  candidate.answer_blocks!.push({ type: "paragraph", text: secondQuote, claim_ids: ["c2"] });
  const checked = structuredClone(f.verification);
  checked.pack.claims.push({
    claim_id: "c2", importance: "core", proposition: secondQuote, support_status: "supported",
    sources: [{ source_id: "S2", display_title: "Synthetic exception", verified_span: secondQuote, support: "supports" }],
  });
  checked.per_source = { ...checked.per_source, S2: { readable: true, identity: true, span: true, support: true } };
  checked.counters.total_evidence_pairs = checked.counters.identity_verified_pairs = checked.counters.span_verified_pairs = 2;
  checked.counters.support_verdicts.supports = 2;
  f.research.mockResolvedValueOnce(f.agent).mockResolvedValueOnce({ ...f.agent, memo: candidate });
  f.verify.mockResolvedValueOnce(f.verification).mockResolvedValueOnce(checked);
  f.modelAudit.mockResolvedValueOnce(verdict([true, false])).mockResolvedValue(verdict([true, true]));
  return { ...f, candidate, checked };
}

function expectOriginal(result: PipelineResult) {
  expect(result).toMatchObject({ ok: true, invariant_errors: [] });
  expect(result.answer_markdown).toContain(PARTIAL_ANSWER_NOTICE);
  expect(result.answer_markdown).toContain(quote);
  expect(result.answer_markdown).not.toContain(secondQuote);
  expect(result.footnotes.map(n => n.source_id)).toEqual(["S1"]);
  expect(result.telemetry).toMatchObject({
    cited_source_count: 1, footnote_count: 1, span_verified_pairs: 1, completeness_status: "partial",
    final_answer_review: { final_cited_claim_ids: ["c1"] },
  });
  expect(globalThis.fetch).not.toHaveBeenCalled();
}

describe("answer-mode final review and bounded correction", () => {
  it("reuses the original budget, verifies the new evidence and rechecks the rendered answer before accepting", async () => {
    const f = correctionFixture();
    // The agent initially wrote the exception but cited only c1. Its text
    // must disappear before review and return only after c2 is verified.
    f.researchMemo.answer_blocks!.push({ type: "paragraph", purpose: "analysis", text: secondQuote, claim_ids: ["c1"] });
    f.coverage.mockResolvedValueOnce({
      checked: 2, verdicts: [
        { block_index: 0, coverage: "covered", reason: "Supported by c1" },
        { block_index: 1, coverage: "overclaims", reason: "c1 does not establish this exception" },
      ],
    });
    const result = await f.run();
    expect(f.research).toHaveBeenCalledTimes(2);
    expect(f.research).toHaveBeenNthCalledWith(2, expect.objectContaining({
      store: f.store, policy: f.agent.policy, extraUserMessage: expect.stringContaining(secondQuestion),
      answerCorrection: true, allowAskUser: false, maxStepsThisChunk: 3,
    }));
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(f.research).toHaveBeenNthCalledWith(2, expect.objectContaining({
      extraUserMessage: expect.stringContaining("c1 does not establish this exception"),
    }));
    expect(f.verify).toHaveBeenNthCalledWith(2, expect.objectContaining({ memo: f.candidate, allowJoint: true }));
    expect(f.temporal).toHaveBeenCalledTimes(2);
    expect(f.coverage).toHaveBeenCalledTimes(2);
    expect(f.answerRenderer).toHaveBeenCalledTimes(2);
    expect(f.audit).toHaveBeenCalledTimes(2);
    const [first, second] = f.audit.mock.calls.map(([input]) => input);
    expect(first.question).toBe(f.intake.question);
    expect(first.text).toBe(f.answerRenderer.mock.results[0].value.answer_markdown);
    expect(first.text).not.toContain(secondQuote);
    expect(second.priorText).toBe(first.text);
    expect(second.priorFootnotes).toEqual(first.footnotes);
    expect(second.footnotes?.map(n => n.source_id)).toEqual(["S1", "S2"]);
    expect(second.previous?.missing).toEqual([secondQuestion]);
    expect(second.text).toBe(f.answerRenderer.mock.results[1].value.answer_markdown);
    expect(second.text).toContain(secondQuote);
    expect(result).toMatchObject({ ok: true, invariant_errors: [] });
    expect(result.answer_markdown).toBe(second.text);
    expect(result.answer_markdown).toContain(quote);
    expect(result.answer_markdown).toContain(secondQuote);
    expect(result.footnotes.map(n => n.source_id)).toEqual(["S1", "S2"]);
    expect(result.telemetry).toMatchObject({
      cited_source_count: 2, footnote_count: 2, span_verified_pairs: 2, completeness_status: "complete",
      final_answer_review: { status: "ok", attempted: true, outcome: "accepted", missing_before: 1, missing_after: 0,
        blocks_before: [{ index: 1, status: "dropped" }], blocks_after: [] },
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["no net improvement", verdict([true, false])],
    ["lost issue", verdict([false, true])],
    ["lost qualification", verdict([true, true], false)],
    ["changed issue", { ...verdict([true, true]), content: verdict([true, true]).content.replace(secondQuestion, "exception") }],
    ["malformed recheck", { ...verdict([true, true]), content: "{invalid" }],
  ] as const)("keeps the first answer and stops after a single correction on %s", async (_, response) => {
    const f = correctionFixture();
    f.modelAudit.mockResolvedValue(response);
    const result = await f.run();
    expectOriginal(result);
    expect(f.research).toHaveBeenCalledTimes(2);
    expect(f.audit).toHaveBeenCalledTimes(2);
    expect(result.telemetry.final_answer_review).toMatchObject({ attempted: true, outcome: "no_improvement", missing_after: 1 });
  });

  it.each(["verification", "temporal validity"] as const)("keeps the first answer when its evidence is lost during %s", async stage => {
    const f = correctionFixture();
    if (stage === "verification") {
      f.checked.pack.claims.shift();
      f.checked.pack.unsupported_claims.push({ claim_id: "c1", proposition: quote, importance: "core", reasons: ["No supporting span"] });
    } else {
      f.temporal.mockResolvedValueOnce({ counters: newTemporalCounters(), assessments: [] }).mockResolvedValueOnce({
        counters: { ...newTemporalCounters(), temporal_sensitive_claims: 1, temporal_unresolved: 1 },
        assessments: [{ claim_id: "c1", temporal_status: "unresolved", detail: "No current evidence", checked_source_ids: ["S1"] }],
      });
    }
    const result = await f.run();
    expectOriginal(result);
    expect(f.research).toHaveBeenCalledTimes(2);
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(f.temporal).toHaveBeenCalledTimes(2);
    expect(f.answerRenderer.mock.results[1].value.answer_markdown).not.toContain(quote);
    expect(result.telemetry.final_answer_review).toMatchObject({ attempted: true, outcome: "coverage_regression" });
  });

  it("does not start another agent call with an exhausted step budget", async () => {
    const f = correctionFixture();
    f.agent.policy.steps = f.intake.budgets.max_agent_steps;
    const result = await f.run();
    expectOriginal(result);
    expect(f.research).toHaveBeenCalledOnce();
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.audit).toHaveBeenCalledOnce();
    expect(result.telemetry.final_answer_review).toMatchObject({ attempted: false, missing_before: 1 });
  });

  it("does not restart the worker clock to attempt another memo after a slow initial review", async () => {
    const f = correctionFixture();
    f.intake.audit_clarifications = ["הבהרה של המשתמש"];
    let now = 2_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      f.modelAudit.mockReset().mockImplementationOnce(async () => {
        now += 85_000;
        return verdict([true, false]);
      });
      const result = await f.run();
      expectOriginal(result);
      expect(f.research).toHaveBeenCalledOnce();
      expect(f.audit.mock.calls[0][0].requirements).toEqual(f.intake.audit_clarifications);
      expect(result.telemetry.final_answer_review).toMatchObject({ attempted: false, outcome: "time_exhausted" });
    } finally { clock.mockRestore(); }
  });

  it("counts both final checks even if a proposed correction is rejected", async () => {
    const f = correctionFixture();
    let i = 0;
    f.audit.mockImplementation(input => {
      input.usage.model_calls++;
      input.usage.prompt_tokens += 30;
      input.usage.completion_tokens += 4;
      return auditFinalAnswer(input, async () => ++i === 1 ? verdict([true, false]) : verdict([true, true], false));
    });
    const result = await f.run();
    expectOriginal(result);
    expect(result.telemetry.final_answer_review).toMatchObject({
      outcome: "no_improvement", model_calls: 2, prompt_tokens: 60, completion_tokens: 8,
    });
  });

  it("preserves the partial answer when a correction is denied before model dispatch", async () => {
    const f = correctionFixture();
    f.research.mockReset().mockResolvedValueOnce(f.agent).mockResolvedValueOnce({
      ...f.agent, memo: null, error: "correction_budget_denied",
    });
    const result = await f.run();
    expectOriginal(result);
    expect(f.research).toHaveBeenCalledTimes(2);
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.audit).toHaveBeenCalledOnce();
    expect(result.telemetry.final_answer_review).toMatchObject({ outcome: "budget_denied" });
  });

  it("reapplies the task plan and rejects more coverage that violates the user's word limit", async () => {
    const f = correctionFixture();
    f.intake.task_plan = {
      version: 1, kind: "answer", requirements: [question], jurisdictions: [], as_of: null,
      document_scope: "none", external_search: true, public_terms: [], chapters: [],
      target_words: 10, word_limit: "max",
    };
    const result = await f.run();
    expectOriginal(result);
    expect(f.delivery).toHaveBeenCalledTimes(2);
    expect(f.audit.mock.calls[0][0].requirements).toEqual([question]);
    expect(result.telemetry.final_answer_review).toMatchObject({ attempted: true, outcome: "coverage_regression" });
  });

  it("does not retry malformed initial audit output or use it to request another memo", async () => {
    const f = correctionFixture();
    f.modelAudit.mockReset().mockResolvedValue({ ...verdict([true, false]), content: "{invalid" });
    const result = await f.run();
    expectOriginal(result);
    expect(f.research).toHaveBeenCalledOnce();
    expect(f.modelAudit).toHaveBeenCalledOnce();
    expect(result.telemetry.final_answer_review).toMatchObject({ status: "unavailable", attempted: false });
  });
});

// Internal evaluation only. Save the agent's answer verbatim. The existing
// validators get an independent copy, no author callback and no delivery path.
import type { Intake, ResearchMemo } from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { AgentRunResult } from "../agent/researchAgent.ts";
import type { UsageLedger } from "../shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../shared/ordinaryResearchPolicy.ts";
import { autonomousResearch } from "../agent/autonomy.ts";
import { auditFinalAnswer } from "../beta/finalAnswerAudit.ts";
import { gateAnswerBlocks, checkAnswerBlockCoverage, reviewVerifiedBlocks, wordCount } from "../drafting/draft.ts";
import { verifyMemo, type ExpectedIdentity } from "./verify.ts";
import { assessTemporalValidity, applyTemporalGate } from "./temporalValidity.ts";
import { annotateProvenance, assessPrimaryGap } from "./primaryProvenance.ts";

export function assertD4Scope(intake: Intake, chunked: boolean | undefined, hasJob: boolean, hasUploads: boolean) {
  if (intake.research_variant !== "d4" || !chunked || hasJob || hasUploads ||
      !autonomousResearch(intake) || intake.output_mode !== "answer" ||
      intake.agent_model !== ORDINARY_RESEARCH_SETTINGS.agent_model ||
      intake.agent_reasoning_effort !== ORDINARY_RESEARCH_SETTINGS.agent_reasoning_effort) {
    throw new Error("invalid_d4_scope");
  }
}

interface Input {
  intake: Intake;
  agent: AgentRunResult;
  store: EvidenceStore;
  expected: ExpectedIdentity;
  model: string;
  usage: UsageLedger;
  started: number;
  submittedAt: number;
  chunkIndex: number;
  recovered: boolean;
}

// The shadow gate can narrow or reject its private copy only. Keep paragraph
// indices so a reviewer can check each decision against the actual answer.
async function checkEvidence(input: Input, copy: ResearchMemo) {
  const { store, expected, model, usage } = input;
  const check = await verifyMemo({ memo: copy, allowJoint: true, store, expected, model, usage });
  const validity = await assessTemporalValidity({ pack: check.pack, store, model, usage });
  const gated = applyTemporalGate(check.pack, validity.assessments);
  const pack = annotateProvenance(gated.pack, store, expected.dockets);
  const blocks = copy.answer_blocks ?? [];
  const review = await reviewVerifiedBlocks({
    original: gateAnswerBlocks(blocks, pack, copy.claims.map(c => c.claim_id)),
    pack, reviewBases: check.review_bases,
    check: gate => checkAnswerBlockCoverage({ gate, pack, model, usage }),
  });
  return {
    status: review.error ? "partial" : "ok",
    verified_ids: pack.claims.map(c => c.claim_id),
    unsupported: pack.unsupported_claims,
    rejected: check.rejected,
    temporal: validity.assessments,
    primary_gaps: assessPrimaryGap(pack, store, expected.dockets),
    support: check.counters,
    blocks: review.gate.blocks.map(g => ({
      index: g.index,
      decision: g.status === "requires_repair" ? "flagged"
        : g.block.text !== blocks[g.index]?.text ? "narrowed" : g.status,
      issue: g.coverage_issue ?? null,
      failed: g.failed_claim_ids, unknown: g.unknown_claim_ids,
      verified: g.verified_claim_ids,
    })),
    coverage: review.review.verdicts,
  };
}

function counts(usage: UsageLedger) {
  const { model_calls, prompt_tokens, completion_tokens } = usage;
  return { model_calls, prompt_tokens, completion_tokens };
}

export async function finishD4Evaluation(input: Input) {
  const { agent, intake, store, model, usage, started, submittedAt } = input;
  const memo = agent.memo;
  const blocks = memo?.answer_blocks ?? [];
  if (!memo || agent.error || !blocks.length || !blocks.some(b => b.text.trim())) {
    throw new Error("d4_missing_submission");
  }
  // Formatting only. Never derive citations from a grader, discard a paragraph,
  // append a generic warning or substitute a corrected answer.
  const answer = blocks.map(b => (b.type === "heading" ? "## " : b.type === "list_item" ? "- " : "") + b.text).join("\n\n");
  const author = counts(usage);
  const auditStart = Date.now();
  const evidence = await checkEvidence(input, structuredClone(memo)).catch(() => null);
  const coverage = await auditFinalAnswer({
    question: intake.question, requirements: intake.audit_clarifications ?? [],
    text: answer, model, usage,
  }).catch(() => null);
  const finished = Date.now();
  return {
    ok: true as const, run_id: intake.run_id, answer_markdown: answer, footnotes: [],
    completeness_status: "unknown", unverified_experiment: true,
    external_audit: {
      status: evidence?.status === "ok" && coverage?.status === "ok" ? "completed" : "incomplete",
      evidence, coverage,
      // These are author references, never approved footnotes.
      claims: memo.claims.map(c => ({ id: c.claim_id, text: c.proposition,
        sources: [...new Set(c.evidence.map(e => e.source_id))] })),
      block_claims: blocks.map(b => b.claim_ids),
    },
    telemetry: {
      research_experiment: {
        variant: "d4", autonomous_at_delivery: true, audit_only: true,
        pin_updates: agent.stats.pin_updates ?? 0, pins_retained: store.pinnedQuoteIds().length,
        submitted_at: new Date(submittedAt).toISOString(),
        author_ms: submittedAt - started, audit_ms: finished - auditStart,
        audit_start: new Date(auditStart).toISOString(), recovered: input.recovered,
        author, audit: {
          model_calls: usage.model_calls - author.model_calls,
          prompt_tokens: usage.prompt_tokens - author.prompt_tokens,
          completion_tokens: usage.completion_tokens - author.completion_tokens,
        },
      },
      ...counts(usage), latency_ms: finished - started, chunks_executed: input.chunkIndex,
      repair_cycles: 0, agent_steps: agent.policy.steps, agent_step_ceiling: intake.budgets.max_agent_steps,
      search_calls: agent.policy.search_calls, raw_web_search_calls: agent.policy.raw_search_calls,
      fetch_calls: agent.policy.fetch_calls, successful_body_reads: store.readable().length,
      research_claim_count: memo.claims.length, verified_claim_count: evidence?.verified_ids.length ?? null,
      agent_answer_words_initial: wordCount(blocks), final_answer_words: wordCount(blocks),
    },
  };
}

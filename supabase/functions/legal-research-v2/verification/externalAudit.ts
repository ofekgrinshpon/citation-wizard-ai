// Both arms review a copy with no callback to the author. Only the private
// evaluation receives raw text and findings. Enrolled chat gets a separate
// projection with server-bound reading references and fixed disclosures.
import { projectD4Delivery } from "../beta/d4Delivery.ts";
import type { AgentTurnRecord } from "../shared/timing.ts";
import type { Intake, ResearchMemo } from "../types.ts";
import type { EvidenceStore } from "../evidence/evidenceStore.ts";
import type { AgentRunResult } from "../agent/researchAgent.ts";
import type { UsageLedger } from "../shared/model.ts";
import { ORDINARY_RESEARCH_SETTINGS } from "../shared/ordinaryResearchPolicy.ts";
import type { D6CoveragePass } from "./d6Coverage.ts";
import { autonomousResearch, compactPilot, efficientD4 } from "../agent/autonomy.ts";
import { auditFinalAnswer } from "../beta/finalAnswerAudit.ts";
import { gateAnswerBlocks, checkAnswerBlockCoverage, reviewVerifiedBlocks, wordCount } from "../drafting/draft.ts";
import { verifyMemo, type ExpectedIdentity } from "./verify.ts";
import { assessTemporalValidity, applyTemporalGate } from "./temporalValidity.ts";
import { annotateProvenance, assessPrimaryGap } from "./primaryProvenance.ts";

export function assertD4Scope(intake: Intake, chunked: boolean | undefined, hasJob: boolean, hasUploads: boolean) {
  if ((intake.research_variant !== "d4" && intake.research_variant !== "d4_fast" && !compactPilot(intake)) ||
      intake.d4_chat !== undefined || !chunked || hasJob || hasUploads ||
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
  turns?: AgentTurnRecord[];
}

// The shadow gate can narrow or reject its private copy only. Keep paragraph
// indices so a reviewer can check each decision against the actual answer.
async function checkEvidence(input: Input, copy: ResearchMemo, passes?: D6CoveragePass[]) {
  const { store, expected, model, usage } = input;
  const application = compactPilot(input.intake) ? { d5Question: input.intake.question } : {};
  const check = await verifyMemo({ memo: copy, allowJoint: true, store, expected, model, usage, ...application });
  const validity = await assessTemporalValidity({ pack: check.pack, store, model, usage });
  const gated = applyTemporalGate(check.pack, validity.assessments);
  const pack = annotateProvenance(gated.pack, store, expected.dockets);
  const blocks = copy.answer_blocks ?? [];
  const review = await reviewVerifiedBlocks({
    original: gateAnswerBlocks(blocks, pack, copy.claims.map(c => c.claim_id)),
    pack, reviewBases: check.review_bases,
    check: gate => checkAnswerBlockCoverage({
      gate, pack, model, usage, ...application,
      ...(passes ? { d6Coverage: (event: D6CoveragePass) => passes.push(event) } : {}),
    }),
  });
  const report = {
    status: review.error || check.rejected.some(r => r.reason === "verifier_unavailable") ||
        check.counters.joint_batch_failed ? "partial" : "ok",
    verified_ids: pack.claims.map(c => c.claim_id),
    unsupported: pack.unsupported_claims,
    rejected: check.rejected,
    temporal: validity.assessments,
    primary_gaps: assessPrimaryGap(pack, store, expected.dockets),
    support: check.counters,
    ...(check.d5_review ? { d5_review: check.d5_review } : {}),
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
  return { pack, gate: review.gate, report };
}

function counts(usage: UsageLedger) {
  const { model_calls, prompt_tokens, completion_tokens } = usage;
  return { model_calls, prompt_tokens, completion_tokens };
}

// Count requested tools, including failures. Only the author's own trace
// determines whether a pin took up an entire turn. No text or tool names leave here.
function authorChoices(agent: AgentRunResult) {
  const turns = new Map<number, { pins: number; reads: number; total: number }>();
  for (const t of agent.trace ?? []) {
    const n = turns.get(t.step) ?? { pins: 0, reads: 0, total: 0 };
    n.total++;
    if (t.tool === "pin_quotes") n.pins++;
    if (t.tool === "fetch") n.reads++;
    turns.set(t.step, n);
  }
  const all = [...turns.values()];
  return {
    submission_at_limit: agent.policy.researchExhausted(),
    pin_only_turns: all.filter(t => t.pins === t.total).length,
    pin_with_other_turns: all.filter(t => t.pins && t.total > t.pins).length,
    multi_read_turns: all.filter(t => t.reads > 1).length,
    same_turn_reads: agent.stats.d6_local_reads ?? 0,
    same_turn_reads_with_new_quote: agent.stats.d6_local_reads_new_quote ?? 0,
    unresolved_turn_reads: agent.stats.d6_unresolved_reads ?? 0,
  };
}

async function observe(input: Input) {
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
  // Evidence checks are ordered internally. Request coverage only needs
  // frozen text and the question. Settle both even on a partial failure.
  const passes: D6CoveragePass[] | undefined =
    intake.research_variant === "d6" || intake.research_variant === "d7" || intake.research_variant === "design_a" ? [] : undefined;
  const evidenceTask = () => checkEvidence(input, structuredClone(memo), passes).catch(() => null);
  const coverageTask = () => auditFinalAnswer({
    question: intake.question,
    requirements: [...(intake.task_plan?.requirements ?? []), ...(intake.audit_clarifications ?? []),
      ...(intake.task_plan?.clarifications ?? [])],
    text: answer, model, usage,
  }).catch(() => null);
  const parallel = efficientD4(intake);
  const [checked, coverage] = parallel
    ? await Promise.all([evidenceTask(), coverageTask()])
    : [await evidenceTask(), await coverageTask()] as const;
  const finished = Date.now();
  const evidence = checked?.report ?? null;
  const countsByTurn = new Map<number, number>();
  for (const t of agent.trace ?? []) countsByTurn.set(t.step, (countsByTurn.get(t.step) ?? 0) + 1);
  const turns = input.turns ?? [];
  // Aggregate numeric counters only, no raw traces or model-supplied names.
  const diagnostics = {
    parallel_audit: parallel,
    ...(passes ? { d6: {
      ...authorChoices(agent),
      evidence_check: evidence?.status ?? "unavailable",
      request_check: coverage?.status ?? "unavailable",
      coverage_passes: passes,
    } } : {}),
    ...(intake.research_variant === "design_a" ? { design_a: {
      ...agent.stats.design_a,
      compact_bindings: agent.stats.design_a_compact ?? 0,
      blocks_with_question_excerpts: blocks.filter(b => b.question_excerpts?.length).length,
    } } : {}),
    ...(intake.research_variant === "d7" ? { d7: {
      bundled_pin_updates: agent.stats.d7_bundled_pins ?? 0,
      rejected_pin_updates: agent.stats.d7_invalid_pins ?? 0,
      history_chars_saved_over_d5: agent.stats.d7_history_chars ?? 0,
      catalog_chars_saved_over_d5: agent.stats.d7_catalog_chars ?? 0,
      reads_only_known_quotes: agent.stats.d7_repeat_quotes ?? 0,
      section_misses: agent.stats.d7_section_misses ?? 0,
      suppressed_reads: agent.stats.span_hunting_reads_suppressed,
    } } : {}),
    ...(compactPilot(intake) ? {
      overlapping_search_pairs: agent.stats.overlapping_search_pairs,
      merged_search_pairs: agent.stats.merged_search_pairs,
      interrupted_search_pairs: agent.stats.interrupted_search_pairs,
      archived_tool_chars_saved: agent.stats.d5_archived_chars ?? 0,
      compact_catalog_turns: agent.stats.d5_catalog_turns ?? 0,
    } : {}),
    grouped_turns: [...countsByTurn.values()].filter(n => n > 1).length,
    rereads: agent.stats.targeted_rereads, rereads_no_new_quote: agent.stats.targeted_rereads_no_new_quote,
    read_chars_elided: agent.stats.d4_read_chars_saved ?? 0,
    model_ms: turns.reduce((s, t) => s + t.model_ms, 0),
    tool_ms: turns.reduce((s, t) => s + t.tool_ms, 0),
    context_chars: turns.reduce((s, t) => s + t.context_chars, 0),
    final_turn_ms: turns[turns.length - 1]?.model_ms ?? null,
  };
  const result = {
    ok: true as const, run_id: intake.run_id, answer_markdown: answer, footnotes: [],
    completeness_status: "unknown", unverified_experiment: true,
    external_audit: {
      status: evidence?.status === "ok" && coverage?.status === "ok" ? "completed" : "incomplete",
      evidence, coverage,
      // These are author references, never approved footnotes.
      claims: memo.claims.map(c => ({ id: c.claim_id, text: c.proposition,
        sources: [...new Set(c.evidence.map(e => e.source_id))] })),
      block_claims: blocks.map(b => b.claim_ids),
      ...(intake.research_variant === "design_a" ? {
        // Offsets into the original question only. These premises never act as legal evidence.
        block_premises: blocks.map(b => (b.question_excerpts ?? []).map(text =>
          ({ start: intake.question.indexOf(text), length: text.length }))),
      } : {}),
    },
    telemetry: {
      research_experiment: {
        variant: intake.research_variant ?? "d4_chat", autonomous_at_delivery: true, audit_only: true,
        ...diagnostics,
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
  return { result, checked, memo };
}

export async function finishD4Evaluation(input: Input) {
  if (input.intake.d4_chat !== undefined ||
      (input.intake.research_variant !== "d4" && input.intake.research_variant !== "d4_fast" &&
        !compactPilot(input.intake))) {
    throw new Error("invalid_d4_scope");
  }
  return (await observe(input)).result;
}

export async function finishD4Chat(input: Input) {
  if (input.intake.d4_chat !== "v1" || !autonomousResearch(input.intake)) throw new Error("invalid_d4_chat_scope");
  const { result, checked, memo } = await observe(input);
  const delivery = projectD4Delivery({
    memo, store: input.store, expected: input.expected,
    pack: checked?.pack ?? null, gate: checked?.gate ?? null,
    auditComplete: result.external_audit.status === "completed",
    coverage: result.external_audit.coverage,
  });
  const plan = input.intake.task_plan!;
  if (plan.target_words && delivery.footnotes.length && !plan.clarifications?.length) {
    const n = wordCount(memo.answer_blocks!.filter(b => b.type !== "heading"));
    if ((plan.word_limit === "max" && n > plan.target_words) ||
        (plan.word_limit === "min" && n < plan.target_words)) {
      delivery.gaps.push(`גוף התשובה כולל ${n} מילים וחורג מההיקף שהתבקש.`);
      delivery.completeness_status = "partial";
      delivery.research_complete = false;
    }
  }
  if (checked?.report.primary_gaps.unreadable.length && delivery.footnotes.length) {
    delivery.gaps.unshift("לא ניתן היה לבסס את כל ההפניות לפסקי הדין שהתבקשו על נוסח פסק הדין המקורי.");
    delivery.completeness_status = "partial";
    delivery.research_complete = false;
  }
  // No spread of the experimental envelope. A rejected reading must not be
  // retrievable via job debug, retry, history, or conversation recovery.
  const { research_experiment, ...totals } = result.telemetry;
  return {
    ok: true as const, run_id: input.intake.run_id, output_mode: "answer", task_kind: "answer",
    ...delivery, telemetry: { ...totals, d4_chat: {
      ...research_experiment,
      audit_status: result.external_audit.status,
      awaiting_user_ms: input.agent.stats.awaiting_user_duration_ms,
      planner_ms: input.intake.model_route?.router_ms,
      planner_prompt_tokens: input.intake.model_route?.router_prompt_tokens,
      planner_completion_tokens: input.intake.model_route?.router_completion_tokens,
    } },
  };
}

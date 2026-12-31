// A plan is one author tool call. Its children are server-side operations,
// never extra assistant messages or another model choosing the next action.
import { EvidenceStore, normalizeUrlKey } from "../evidence/evidenceStore.ts";
import { registerCandidateProvenance } from "../shared/egressTelemetry.ts";
import type { ChatToolCall } from "../shared/model.ts";
import type { SupabaseClient } from "../shared/primitives.ts";
import { isSafeFetchUrl } from "../shared/urlSafety.ts";
import { authorityKeyOf, type AcquisitionLedger } from "../tools/acquisitionLedger.ts";
import { corroborateAuthority } from "../tools/authorityCorroboration.ts";
import { attachDiscoveryResults } from "../tools/acquisitionOrchestrator.ts";
import { runFetch } from "../tools/fetch.ts";
import { rawQueryKey } from "../tools/rawWebSearch.ts";
import { nextResultId, seedResultIds } from "../tools/resultIds.ts";
import { directSearchInput, runSearch } from "../tools/search.ts";
import type { Intake, SearchResult } from "../types.ts";
import { autonomousResearch } from "./autonomy.ts";
import { DESIGN_A_TOOL, parsePlan, readVerified, selectCandidate, type PlanBranch } from "./designAPlan.ts";
import type { PendingToolTurn } from "./pendingToolTurn.ts";
import { checkResearchAction, privateCorpusQuery } from "./planTools.ts";
import type { StopPolicy } from "./stopPolicy.ts";

type Child = {
  results: string[];
  // A booked operation without a settled result must never be replayed.
  booked?: "search" | "fetch";
  source?: string;
  error?: string;
  read_error?: string;
};

export interface PlanJournal {
  version: 1;
  call_id: string;
  arguments: string;
  phase: "searching" | "searched" | "opening" | "opened";
  children: Child[];
  // One response may win the race while the other operation is still booked.
  // Preserve it without minting result or source IDs in completion order.
  first_completed?:
    | { index: number; op: "search"; key: string; result: Discovery }
    | { index: number; op: "fetch"; result_id: string; result: Awaited<ReturnType<typeof download>> };
}

export interface PlanMetrics {
  plans: number;
  branches: number;
  search_ms: number;
  read_ms: number;
  search_requests: number;
  read_requests: number;
  reused: number;
  interrupted: number;
  matched: number;
  excerpts: number;
  gaps: number;
}

export function newPlanMetrics(): PlanMetrics {
  return {
    plans: 0, branches: 0, search_requests: 0, read_requests: 0, search_ms: 0, read_ms: 0,
    reused: 0, interrupted: 0, matched: 0, excerpts: 0, gaps: 0,
  };
}

interface Options {
  intake: Intake;
  call: ChatToolCall;
  turn: PendingToolTurn;
  policy: StopPolicy;
  store: EvidenceStore;
  ledger: AcquisitionLedger;
  discovered: Map<string, SearchResult>;
  admin: SupabaseClient;
  deadlineAt: number;
  save: () => Promise<boolean>;
  active: (kind: "searching" | "reading") => void;
  metrics: PlanMetrics;
}

const limit = 6;
const searchKey = (b: PlanBranch) => rawQueryKey(directSearchInput(b.query.trim(), b.scope, limit));
// Include the requested scope and limit even when the provider rewrites two
// distinct instructions into the same query text.
const planKey = (b: PlanBranch) => JSON.stringify([b.scope, limit, searchKey(b)]);
const invalid = () => { throw new Error("invalid_pending_tool_turn"); };

// A separate staging store per request lets downloads overlap without minting
// live source/quote IDs in completion order or exposing unselected windows.
async function download(o: Options, candidate: SearchResult, branch: PlanBranch) {
  const staging = new EvidenceStore();
  let dispatched = false;
  try {
    const out = await runFetch(staging, o.discovered, {
      result_id: candidate.result_id, expected_identity: { docket: branch.docket },
    }, undefined, {
      deadlineAt: o.deadlineAt,
      // Exactly one reserved opening. No new search, alternate copy, automatic
      // 504 retry or link followed from an untrusted landing page.
      reserveHttpAttempt: () => {
        if (dispatched || Date.now() >= o.deadlineAt) return false;
        dispatched = true;
        return true;
      },
    });
    const entry = out.source_id && staging.get(out.source_id);
    if (out.ok && entry && entry.is_actual_document && !out.expected_identity_conflict &&
        out.authority_identity_corroborated !== false) return { entry, dispatched };
    const read_error = /^http_\d{3}$/.test(out.error ?? "") ? out.error : undefined;
    return { error: out.ok ? "identity_unconfirmed" : "unreadable", read_error, dispatched };
  } catch {
    return { error: "read_failed", dispatched };
  }
}

type Discovery = { results: SearchResult[]; error?: string };
type Task = { first: number; copies: number[] };

async function discover(o: Options, branches: PlanBranch[], j: PlanJournal) {
  const { policy, discovered, metrics } = o;
  const before = { ...policy.search_calls };
  const work = new Map<string, Task>();
  for (const [i, b] of branches.entries()) {
    const child = j.children[i];
    const key = planKey(b);
    const existing = [...discovered.values()].filter(r => r.plan_key === key && r.query_key === searchKey(b) && r.url);
    if (existing.length) {
      child.results = existing.slice(0, limit).map(r => r.result_id);
      continue;
    }
    const prior = work.get(key);
    if (prior) { prior.copies.push(i); continue; }
    if (policy.checkTool("search", b.scope)) { child.error = "search_budget"; continue; }
    policy.note("search", b.scope);
    child.booked = "search";
    work.set(key, { first: i, copies: [] });
  }
  for (const { copies } of work.values()) for (const i of copies) j.children[i].booked = "search";
  o.turn.plan = j;
  if (work.size && (!await o.save() || Date.now() >= o.deadlineAt)) {
    policy.search_calls = before;
    delete o.turn.plan;
    return false;
  }
  metrics.reused += j.children.filter(c => !c.error).length - work.size;
  metrics.search_requests += work.size;
  if (work.size) o.active("searching");
  const requests = [...work.values()];
  const started = Date.now();
  const pending = requests.map(async ({ first }): Promise<Discovery> => {
    const { scope, query } = branches[first];
    try {
      const out = await runSearch(o.admin, { scope, query, limit }, { corpusOnly: false, deferResultIds: true });
      if (!out.error) return { results: out.results.slice(0, limit) };
    } catch { /* Surface the failed action without storing provider errors. */ }
    return { error: "search_failed", results: [] };
  });
  if (pending.length === 2) {
    const { index, result } = await Promise.race(pending.map(async (p, n) => ({ index: requests[n].first, result: await p })));
    j.first_completed = { index, op: "search", key: planKey(branches[index]), result };
    // Even if this intermediate save fails, drain both outstanding requests.
    // No opening is authorized until their combined checkpoint succeeds.
    await o.save();
    delete j.first_completed;
  }
  const answers = await Promise.all(pending);
  const elapsed = Date.now() - started;
  o.turn.tool_ms += elapsed;
  metrics.search_ms += elapsed;
  for (const [n, task] of requests.entries()) settleSearch(o, branches, j, task, answers[n]);
  j.phase = "searched";
  return o.save();
}

function settleSearch(o: Options, branches: PlanBranch[], j: PlanJournal, { first, copies }: Task, answer: Discovery) {
  const b = branches[first];
  seedResultIds(o.discovered.keys());
  const found = answer.error ? [] : answer.results.map(r =>
    ({ ...r, query_key: searchKey(b), plan_key: planKey(b), result_id: nextResultId() }));
  for (const r of found) {
    o.discovered.set(r.result_id, r);
    registerCandidateProvenance(r.url, b.scope === "official" ? "search_first" : "retrieved");
  }
  attachDiscoveryResults(o.ledger, found);
  for (const i of [first, ...copies]) {
    const child = j.children[i];
    delete child.booked;
    child.results = found.map(r => r.result_id);
    if (answer.error) child.error = "search_failed";
  }
}

function candidates(o: Options, b: PlanBranch, child: Child) {
  return child.results.map(id => {
    const r = o.discovered.get(id);
    if (!r || r.result_id !== id || r.query_key !== searchKey(b) || r.plan_key !== planKey(b)) return invalid();
    return r;
  });
}

async function openSelected(o: Options, branches: PlanBranch[], j: PlanJournal) {
  const { store, policy, metrics } = o;
  const prev = policy.fetch_calls;
  const work = new Map<string, Task & { candidate: SearchResult }>();
  const before = j.children.map(c => ({ ...c }));
  // Reserve by authority as well as URL. Two mirrors of one decision share the ceiling.
  const release: (() => void)[] = [];
  for (const [i, b] of branches.entries()) {
    const child = j.children[i];
    if (child.error) continue;
    const candidate = selectCandidate(b, candidates(o, b, child));
    if (!candidate?.url) {
      child.error = child.results.length ? "select_manually" : "no_candidates";
      continue;
    }
    if (candidate.local_document_id || !isSafeFetchUrl(candidate.url) ||
        checkResearchAction(o.intake, "fetch", { result_id: candidate.result_id }, o.discovered, store)) {
      child.error = "read_blocked";
      continue;
    }
    const cached = store.findByUrl(candidate.url);
    if (cached) {
      const check = corroborateAuthority({
        expected: { docket: b.docket }, title: cached.title, text: cached.extracted_text,
        identity_fields: cached.identity_fields, is_actual_document: cached.is_actual_document,
      });
      if (check.corroborated) child.source = cached.source_id;
      else child.error = "identity_unconfirmed";
      continue;
    }
    const key = normalizeUrlKey(candidate.url);
    const prior = work.get(key);
    if (prior) {
      const primary = branches[prior.first];
      if (primary.docket !== b.docket || primary.court !== b.court || primary.date !== b.date) {
        child.error = "select_manually";
      } else prior.copies.push(i);
      continue;
    }
    const authority = authorityKeyOf({ docket: b.docket });
    if (policy.checkTool("fetch") || (authority && o.ledger.attemptsRemaining(authority) <= 0)) {
      child.error = "read_budget";
      continue;
    }
    if (authority) {
      const row = o.ledger.openTarget(authority, { expected_identity: { docket: b.docket } });
      o.ledger.noteConcreteAttempt(authority);
      release[i] = () => { row.concrete_attempts = Math.max(0, (row.concrete_attempts ?? 0) - 1); };
    }
    policy.note("fetch");
    work.set(key, { first: i, copies: [], candidate });
  }
  if (!work.size) {
    metrics.reused += j.children.filter(c => c.source).length;
    j.phase = "opened";
    return true;
  }
  const requests = [...work.values()];
  for (const { first, copies } of requests) {
    for (const i of [first, ...copies]) j.children[i].booked = "fetch";
  }
  j.phase = "opening";
  if (!await o.save() || Date.now() >= o.deadlineAt) {
    release.forEach(undo => undo());
    policy.fetch_calls = prev;
    j.children = before;
    j.phase = "searched";
    return false;
  }
  metrics.reused += j.children.filter(c => !c.error).length - requests.length;
  o.active("reading");
  const started = Date.now();
  const pending = requests.map(t => download(o, t.candidate, branches[t.first]));
  if (pending.length === 2) {
    const { n, result } = await Promise.race(pending.map(async (p, n) => ({ n, result: await p })));
    const { first: index, candidate } = requests[n];
    j.first_completed = { index, op: "fetch", result_id: candidate.result_id, result };
    await o.save();
    delete j.first_completed;
  }
  const answers = await Promise.all(pending);
  for (const [n, task] of requests.entries()) {
    await settleRead(o, branches, j, task, answers[n]);
  }
  const elapsed = Date.now() - started;
  o.turn.tool_ms += elapsed;
  metrics.read_ms += elapsed;
  j.phase = "opened";
  return o.save();
}

async function settleRead(o: Options, branches: PlanBranch[], j: PlanJournal,
  { first, copies, candidate }: Task & { candidate: SearchResult }, result: Awaited<ReturnType<typeof download>>) {
  const { entry, error, dispatched } = result;
  const key = authorityKeyOf({ docket: branches[first].docket });
  if (dispatched) o.metrics.read_requests++;
  else {
    o.policy.fetch_calls--;
    const row = key ? o.ledger.target(key) : null;
    if (row?.concrete_attempts) row.concrete_attempts--;
  }
  if (entry && (!dispatched || !entry.url || !candidate.url ||
      normalizeUrlKey(entry.url) !== normalizeUrlKey(candidate.url) || entry.user_document ||
      entry.origin === "user_document" || entry.fetch_status !== "ok" || !entry.is_actual_document)) return invalid();
  const source = entry ? await o.store.append(entry) : undefined;
  for (const i of [first, ...copies]) {
    const child = j.children[i];
    delete child.booked;
    if (source) child.source = source.source_id;
    else {
      child.error = error ?? "read_failed";
      if (result.read_error) child.read_error = result.read_error;
    }
  }
  if (key && !source && dispatched) o.ledger.note(key, {
    url: candidate.url!, outcome: "failed", reason: error ?? "read_failed", at: new Date().toISOString(),
  });
}

async function restoreCompleted(o: Options, branches: PlanBranch[], j: PlanJournal) {
  const saved = j.first_completed;
  if (!saved) return;
  const first = saved.index;
  if (branches.length !== 2 || (first !== 0 && first !== 1) || !saved.result ||
      !j.children.every(c => c.booked === saved.op && !c.error && !c.source)) return invalid();
  const b = branches[first];
  if (saved.op === "search" && j.phase === "searching") {
    if (saved.key !== planKey(b) || !Array.isArray(saved.result.results) ||
        saved.result.results.length > limit) return invalid();
    settleSearch(o, branches, j, { first, copies: [] }, saved.result);
  } else if (saved.op === "fetch" && j.phase === "opening") {
    const candidate = selectCandidate(b, candidates(o, b, j.children[first]));
    if (!candidate || candidate.result_id !== saved.result_id ||
        checkResearchAction(o.intake, "fetch", { result_id: candidate.result_id }, o.discovered, o.store)) return invalid();
    await settleRead(o, branches, j, { first, copies: [], candidate }, saved.result);
  } else return invalid();
  delete j.first_completed;
}

export async function executePlan(o: Options): Promise<Record<string, unknown> | null> {
  const { call, intake, turn, metrics, store } = o;
  let args: unknown;
  try { args = JSON.parse(call.arguments); } catch { args = null; }
  const branches = parsePlan(args);
  const journal = turn.plan;
  if (!branches || call.name !== DESIGN_A_TOOL.name || intake.research_variant !== "design_a" ||
      !autonomousResearch(intake) || intake.d4_chat !== undefined || intake.output_mode !== "answer" ||
      !call.id || turn.public_fetch || turn.parallel_search ||
      turn.run_id !== intake.run_id || turn.step !== o.policy.steps ||
      o.policy.researchExhausted() || branches.some(b => {
        const params = { query: b.query, scope: b.scope };
        return privateCorpusQuery(intake, "search", params, o.discovered) ||
          checkResearchAction(intake, "search", params, o.discovered, store);
      })) {
    if (journal) return invalid();
    return { error: "invalid_or_disallowed_plan", executed: false };
  }
  const j: PlanJournal = journal ?? {
    version: 1, call_id: call.id, arguments: call.arguments,
    phase: "searching", children: branches.map(() => ({ results: [] })),
  };
  if (journal) {
    if (j.version !== 1 || j.call_id !== call.id || j.arguments !== call.arguments ||
        !["searching", "searched", "opening", "opened"].includes(j.phase) ||
        !Array.isArray(j.children) || j.children.length !== branches.length) return invalid();
    if (j.children.some(c => !c || !Array.isArray(c.results) || c.results.length > limit)) return invalid();
    await restoreCompleted(o, branches, j);
    for (const child of j.children) {
      if (child.booked) {
        if (!(j.phase === "searching" && child.booked === "search") &&
            !(j.phase === "opening" && child.booked === "fetch")) return invalid();
        child.error = child.booked + "_interrupted";
        delete child.booked;
        metrics.interrupted++;
      }
    }
    if (j.phase === "searching") j.phase = "searched";
    if (j.phase === "opening") j.phase = "opened";
  } else if (!await discover(o, branches, j)) return null;

  if (j.phase === "searched" && !await openSelected(o, branches, j)) return null;
  metrics.plans++;
  metrics.branches += branches.length;
  const outputs = branches.map((b, i) => {
    const child = j.children[i];
    const found = candidates(o, b, child);
    if (child.error || !child.source) {
      metrics.gaps++;
      return { reason: child.error ?? "read_unavailable", read_error: child.read_error, candidates: found.map(r => ({
        result_id: r.result_id, title: r.title.slice(0, 160), domain: r.domain?.slice(0, 100),
      })) };
    }
    const s = store.get(child.source);
    const chosen = selectCandidate(b, found);
    if (!s || !chosen?.url || store.findByUrl(chosen.url)?.source_id !== s.source_id ||
        checkResearchAction(intake, "fetch", { result_id: chosen.result_id }, o.discovered, store)) return invalid();
    const read = readVerified(b, s, store);
    const key = authorityKeyOf({ docket: b.docket });
    if (key && !o.ledger.attemptOn(key, chosen.url)) {
      o.ledger.note(key, {
        url: chosen.url, outcome: read.identity_match ? "acquired" : "readable_unconfirmed_identity",
        identity_corroborated: read.identity_match, reason: "design_a_body_check", at: new Date().toISOString(),
      }, read.identity_match ? s.source_id : undefined);
    }
    if (read.identity_match) metrics.matched++;
    if (!read.identity_match || read.missing.length) metrics.gaps++;
    metrics.excerpts += read.excerpts.length;
    return { result_id: chosen.result_id, ...read };
  });
  // Issuing a quote in the second branch may have evicted a previously served handle.
  for (const out of outputs) {
    if (!("excerpts" in out)) continue;
    for (const excerpt of out.excerpts) {
      if (excerpt.quote_id && !store.quote(excerpt.quote_id)) delete excerpt.quote_id;
    }
  }
  // The outer checkpoint commits quotes and exactly one corresponding tool reply together.
  delete turn.plan;
  return { branches: outputs };
}

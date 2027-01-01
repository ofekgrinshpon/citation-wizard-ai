import { parseJsonLoose, type ChatToolCall } from "../shared/model.ts";
import type { SupabaseClient } from "../shared/primitives.ts";
import { directSearchInput, runSearch, type SearchToolOutput } from "../tools/search.ts";
import { rawQueryKey } from "../tools/rawWebSearch.ts";
import { nextResultId, seedResultIds } from "../tools/resultIds.ts";
import type { Intake, SearchResult, SearchScope } from "../types.ts";
import type { PendingToolTurn } from "./pendingToolTurn.ts";
import { checkResearchAction, corpusOnlyPlan, privateCorpusQuery } from "./planTools.ts";
import type { StopPolicy } from "./stopPolicy.ts";

/** Same search options in a single call and in a pair, including the first-web-only filter. */
export function agentSearchRequest(
  intake: Intake, args: Record<string, unknown>, caseLawRequested: boolean, webCount: number,
) {
  const scope = typeof args.scope === "string" ? args.scope as SearchScope : "web";
  const query = String(args.query ?? "");
  const requested = typeof args.limit === "number" ? Math.min(10, Math.max(1, Math.floor(args.limit))) : 6;
  const prioritizeCases = caseLawRequested && scope !== "academic";
  const israeliCaseDiscovery = prioritizeCases && webCount === 0 && !intake.statute_obligations.length &&
    /ישראל|\bIsrael(?:i)?\b/iu.test(intake.question) &&
    !/משווה|בריטניה|האיחוד האירופי|ארצות הברית|ארה["״]ב|קנדה|\b(?:US|UK|EU|comparative)\b/iu.test(intake.question) &&
    !/(?:חוק|תקנות|מאמר|statute|legislation)/iu.test(query);
  return {
    input: { scope, query, limit: prioritizeCases ? 10 : requested },
    requested, prioritizeCases, israeliCaseDiscovery,
  };
}

interface SearchPairOptions {
  calls: ChatToolCall[];
  turn: PendingToolTurn;
  intake: Intake;
  admin: SupabaseClient;
  policy: StopPolicy;
  discovered: ReadonlyMap<string, SearchResult>;
  declared: ReadonlySet<string>;
  designB?: boolean;
  caseLawRequested: boolean;
  deadlineAt: number;
  save: () => Promise<boolean>;
  onStart: () => void;
}

interface SearchPair {
  outputs?: Map<string, SearchToolOutput>;
  ms: number;
  pause?: boolean;
}

/**
 * Only overlap independent searches already requested together. No prefetch.
 * The caller appends both observations in model order in one checkpoint.
 * No query text or responses go into the pre-dispatch marker.
 */
export async function parallelSearchPair(options: SearchPairOptions): Promise<SearchPair> {
  const { calls, turn, intake, policy, discovered, admin, deadlineAt } = options;
  const serial = { ms: 0 };
  // Reserve an auto request as web until its local preflight resolves.
  // On an interrupted pair the conservative debit remains, without replay.
  const auto = (args: Record<string, unknown>) =>
    options.designB === true && (args.scope == null || args.scope === "auto");
  const pause = { ms: 0, pause: true };
  if (turn.parallel_search) {
    // The server-owned pending turn validator binds the whole pair.
    // Refuse any mismatch even if this helper is used independently.
    if (calls.length !== 2 || calls.some((c, i) => c.id !== turn.parallel_search?.[i] || c.name !== "search")) {
      throw new Error("invalid_pending_tool_turn");
    }
    // Dispatch status is unknown. Preserve the debits without contacting
    // either provider again or pretending an empty search succeeded.
    const outputs = new Map<string, SearchToolOutput>();
    for (const call of calls) {
      const args = parseJsonLoose<Record<string, unknown>>(call.arguments) ?? {};
      const scope = auto(args) ? "web" : agentSearchRequest(intake, args, false, 0).input.scope;
      outputs.set(call.id, { results: [], scope, error: "search_interrupted" });
    }
    return { ms: 0, outputs };
  }
  if (calls.length !== 2 || calls.some(c => !c.id || c.name !== "search") ||
    calls[0].id === calls[1].id || turn.public_fetch || !options.declared.has("search")) return serial;
  const requests: (ReturnType<typeof agentSearchRequest> & { automatic: boolean })[] = [];
  let webCount = policy.search_calls.web;
  for (const call of calls) {
    const parsed = parseJsonLoose<Record<string, unknown>>(call.arguments);
    const automatic = !!parsed && auto(parsed);
    const args = automatic ? { ...parsed, scope: undefined } : parsed;
    // The first result may establish a public docket for a later private
    // query. Leave rewrites, denied requests and unknown arguments in order.
    if (!args || typeof args.query !== "string" || !args.query.trim() ||
      privateCorpusQuery(intake, call.name, args, discovered) ||
      checkResearchAction(intake, call.name, args, discovered)) return serial;
    const request = agentSearchRequest(intake, args, options.caseLawRequested, webCount);
    requests.push({ ...request, automatic });
    if (request.input.scope === "web") webCount++;
  }
  const keys = requests.map(({ input, israeliCaseDiscovery }) => input.scope === "corpus"
    ? "local:" + input.query.trim()
    : rawQueryKey(directSearchInput(input.query.trim(), input.scope, input.limit, israeliCaseDiscovery)));
  // Cached searches already cost no provider call and use existing handles.
  if ([...discovered.values()].some(r => r.query_key && r.url && keys.includes(r.query_key))) return serial;
  const duplicate = keys[0] === keys[1];
  if (duplicate && (requests[0].input.scope !== requests[1].input.scope ||
    requests[0].automatic !== requests[1].automatic)) return serial;
  if (duplicate) requests[0].input.limit = Math.max(requests[0].input.limit, requests[1].input.limit);
  const work = duplicate ? requests.slice(0, 1) : requests;

  if (Date.now() >= deadlineAt) return pause;
  const prior = { ...policy.search_calls };
  for (const { input } of work) {
    if (policy.checkTool("search", input.scope)) {
      policy.search_calls = prior;
      return serial;
    }
    policy.note("search", input.scope);
  }
  turn.parallel_search = [calls[0].id, calls[1].id];
  const saved = await options.save();
  if (!saved || Date.now() >= deadlineAt) {
    delete turn.parallel_search;
    policy.search_calls = prior;
    if (saved) await options.save(); // No search dispatched before this pause.
    return pause;
  }

  const started = Date.now();
  options.onStart();
  const outputs = await Promise.all(work.map(async ({ input, israeliCaseDiscovery, automatic }): Promise<SearchToolOutput> => {
    try {
      return await runSearch(admin, automatic ? { ...input, scope: undefined } : input, {
        ...(options.designB ? { designB: true } : {}),
        corpusOnly: corpusOnlyPlan(intake), israeliCaseDiscovery, deferResultIds: true,
      });
    } catch {
      return { results: [], scope: input.scope, error: "search_failed" };
    }
  }));
  for (const [i, request] of work.entries()) {
    if (request.automatic && outputs[i].scope === "corpus") {
      policy.search_calls.web--;
      policy.search_calls.corpus++;
    }
  }
  // Assign live handles only once all results have settled. Neither a
  // faster sibling nor a fresh worker can steal another candidate's ID.
  seedResultIds(discovered.keys());
  for (const out of outputs) for (const r of out.results) r.result_id = nextResultId();
  if (duplicate) {
    const first = outputs[0];
    outputs.push({ ...first, results: first.results.map(r => ({ ...r })), reused: true });
  }
  return { ms: Date.now() - started, outputs: new Map(calls.map((call, i) => [call.id, outputs[i]])) };
}

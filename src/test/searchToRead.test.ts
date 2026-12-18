import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Intake, type SearchResult, DEFAULT_BUDGETS } from "../../supabase/functions/legal-research-v2/types";
import { runSearch } from "../../supabase/functions/legal-research-v2/tools/search";
import { runResearchAgent } from "../../supabase/functions/legal-research-v2/agent/researchAgent";
import { newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";

const missing = "https://law.example.org/article/404";
const source = "https://cases.example.org/ruling";
const docId = "11111111-1111-4111-8111-111111111111";
const cases = { result_id: "R2", origin: "corpus", title: "פסק דין בעניין הסכם", url: source,
  candidate_kind: "local_document", local_document_id: docId, possible_source_type: "caselaw" } satisfies SearchResult;
const article = { result_id: "R1", origin: "perplexity:web", title: "מאמר", url: missing };
const body = "פסק דין. דיון והכרעה. הצדדים התקשרו בהסכם. נקבע כי תקופת ההודעה נבחנת לפי נסיבות ההתקשרות. ".repeat(30);
const rpc = vi.fn(async () => ({ data: [
  { document_id: "22222222-2222-4222-8222-222222222222", document_title: "מאמר", source_type: "journal_article" },
  { document_id: docId, document_title: cases.title, source_type: "caselaw" },
] }));
const admin = (content: string) => ({ rpc, from: () => ({ select: () => ({ eq: () => ({
  maybeSingle: async () => ({ data: { id: docId, title: cases.title, content, source_url: source } }),
}) }) }) }) as never;
const net = vi.fn(async (url: string, _init?: RequestInit) => {
  if (url === missing) return new Response(null, { status: 404 });
  if (url === source) return new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
  if (url === "https://api.perplexity.ai/search") return Response.json({
    choices: [{ message: { content: JSON.stringify({ sources: [{ url: missing }] }) } }],
    results: [{ title: "פסק דין רשמי", url: "https://www.court.gov.il/opinion" },
      { url: "https://www.court.gov.il/opinion#repeat" }, { url: "https://court.gov.il.example.com/false" },
      { url: "http://127.0.0.1:8080" }, { title: "no link" }],
  });
  throw new Error("unexpected destination");
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("Deno", { env: { get: (k: string) => k === "PERPLEXITY_API_KEY" ? "fake" : undefined } });
  vi.stubGlobal("fetch", net);
});
afterEach(() => vi.unstubAllGlobals());

function run(name: "fetch" | "search", args: Record<string, unknown>, cap = 8, step = 12) {
  const budgets = { ...DEFAULT_BUDGETS, max_agent_steps: 18, max_fetch_calls: cap };
  const policy = new StopPolicy(budgets);
  policy.steps = step;
  const question = "בדוק את ההסכם לפי פסיקה ישראלית";
  return runResearchAgent({
    admin: admin(body), store: new EvidenceStore(), policy, usage: newUsageLedger(), model: "offline",
    intake: { run_id: "test", question, normalized_question: question, docket_obligations: [], statute_obligations: [],
      attachment_text: "private", budgets } as Intake,
    priorMessages: [{ role: "assistant", content: "", tool_calls: [
      { id: "read", type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] }],
    pendingToolTurn: { run_id: "test", step, assistant_index: 0, readable_before: 0, model_ms: 1,
      context_chars: 10, prompt_tokens: 1, completion_tokens: 1, tool_ms: 0, turn_action: "", turn_no_op: false },
    discovered: new Map<string, SearchResult>([["R1", article], ["R2", cases]]),
    maxStepsThisChunk: 1, checkpoint: async () => true,
  });
}
describe("scoped search to a verified read candidate", () => {
  it("uses direct provider URLs, filters scoped domains, avoids duplicates and reuses results", async () => {
    const input = { query: "פסק דין ישראל", scope: "official" as const };
    const out = await runSearch(admin(body), input);
    expect(out.results.map(r => r.url)).toEqual(["https://www.court.gov.il/opinion"]);
    const reused = await runSearch(admin(body), input, {
      corpusOnly: false, known: new Map(out.results.map(r => [r.result_id, r])),
    });
    expect(reused.reused).toBe(true);
    expect(net).toHaveBeenCalledOnce();
    expect(JSON.parse(String(net.mock.calls[0][1]?.body))).toMatchObject({ query: input.query, search_domain_filter: expect.arrayContaining(["court.gov.il"]) });
  });
  it("ranks judgments before slicing, with only safe terms going to SQL", async () => {
    const result = await run("search", { query: "הודעה מוקדמת בדוי-פרטי", scope: "corpus", limit: 1 });
    expect(JSON.stringify(rpc.mock.calls)).not.toContain("בדוי");
    const reply = JSON.parse(result.messages.at(-1)!.content);
    expect(reply.local_terms_only).toBe(true);
    expect(reply.results).toHaveLength(1);
    expect(reply.results[0]).toMatchObject({ title: cases.title, possible_judgment: true, local_body_available: true });
    expect(result.stats.commit_directives).toContain("step12:read_alternative");
    expect(net).not.toHaveBeenCalled();
  });
  it("recovers a private mixed read from a server-issued judgment without a second web call", async () => {
    const result = await run("fetch", { result_id: "R1" });
    expect(result.trace[0].summary).toContain("http_404 → primary_case recovered");
    expect(result.stats).toMatchObject({ alternate_read_attempts: 1, alternate_read_successes: 1, local_corpus_acquisitions: 1 });
    expect(result.policy.fetch_calls).toBe(2);
    expect(net).toHaveBeenCalledOnce();
    expect(net.mock.calls[0][0]).toBe(missing);
    expect(JSON.parse(result.messages.at(-1)!.content).alternate_read.result_id).toBe("R2");
  });
  it("never exceeds the fetch ceiling when there is only one permitted attempt", async () => {
    const result = await run("fetch", { result_id: "R1" }, 1);
    expect(result.policy.fetch_calls).toBe(1);
    expect(result.stats.alternate_read_attempts).toBe(0);
    expect(result.stats.commit_directives).toContain("step12:mandatory_commit");
    expect(net).toHaveBeenCalledOnce();
  });
  it("cannot retarget a local handle, and can open its own link only if mixed and unreadable", async () => {
    const map = new Map<string, SearchResult>([["R2", cases]]);
    const get = (url?: string, corpusOnly = false, content = "") => runFetch(
      new EvidenceStore(), map, { result_id: "R2", url }, undefined, { admin: admin(content), corpusOnly });
    expect((await get(missing)).error).toBe("conflicting_result_url");
    expect((await get(undefined, true)).ok).toBe(false);
    expect((await get(source, false, body)).acquisition_transport).toBe("local_corpus");
    expect(net).not.toHaveBeenCalled();
    const read = await get();
    expect(read.ok).toBe(true);
    expect(net.mock.calls.map(c => c[0])).toEqual([source]);
  });
});

describe("subject-aware case selection", () => {
  it("prioritizes a factually matching judgment over a higher ranked but unrelated case", async () => {
    const { rankByCaseRelevance } = await import("../../supabase/functions/legal-research-v2/tools/failedReadRecovery");
    const unrelated = { ...cases, title: "פסק דין קופת גמל", snippet: "קבלת כספים", result_id: "R4" };
    const matching = { ...cases, title: "פסק דין בדבר סיום התקשרות", snippet: "הודעה מוקדמת על סיום חוזה" };
    const rows = [unrelated, { ...article, title: "מאמר הודעה מוקדמת על סיום חוזה" }, matching];
    rankByCaseRelevance(rows, "הודעה מוקדמת סיום חוזה פסק דין");
    expect(rows[0]).toBe(matching);
  });
  it("constrains only the selected Israeli judgment query to server-defined publishers", async () => {
    await runSearch(admin(body), { query: "סיום חוזה", scope: "web" }, { corpusOnly: false, israeliCaseDiscovery: true });
    await runSearch(admin(body), { query: "סיום חוזה", scope: "web" });
    const params = net.mock.calls.map(c => JSON.parse(String(c[1]?.body)));
    expect(params[0].search_domain_filter).toContain("court.gov.il");
    expect(params[0].query).toBe("סיום חוזה פסק דין");
    expect(params[1].search_domain_filter).toBeUndefined();
  });
});

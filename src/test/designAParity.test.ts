// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executePlan, newPlanMetrics } from "../../supabase/functions/legal-research-v2/agent/designAExecution.ts";
import type { PlanBranch } from "../../supabase/functions/legal-research-v2/agent/designAPlan.ts";
import { StopPolicy } from "../../supabase/functions/legal-research-v2/agent/stopPolicy.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import * as primitives from "../../supabase/functions/legal-research-v2/shared/primitives.ts";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger.ts";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch.ts";
import * as raw from "../../supabase/functions/legal-research-v2/tools/rawWebSearch.ts";
import { resetResultIds } from "../../supabase/functions/legal-research-v2/tools/resultIds.ts";
import { runSearch } from "../../supabase/functions/legal-research-v2/tools/search.ts";
import { DEFAULT_BUDGETS } from "../../supabase/functions/legal-research-v2/types.ts";

const docket = "בג״ץ 7654/23";
const request: PlanBranch = {
  query: "פסק דין " + docket, scope: "official", docket, court: "supreme", kind: "judgment",
};
const title = "בית המשפט העליון – פסק דין " + docket;
const url = "https://supremedecisions.court.gov.il/sample.html";
const snippet = "מחרוזת ייחודית לגילוי בלבד";
const discovery = [
  { title: "תקציר " + title, url: url + "?abstract", snippet },
  { title, url, snippet },
];

// Entirely synthetic text, long enough for the ordinary substantive-judgment gate.
const para = (n: number) => n + ". לאחר שעיינתי בתיעוד הדוגמה ובחנתי את טענות הצדדים, אביא את פרטי הבדיקה מספר " +
  n + " ואת הנסיבות השונות שהוצגו לפנינו על פי סדר הופעתן במסמכים.";
const html = [
  "בבית המשפט העליון", docket, "בפני:", "כבוד השופט א׳ לדוגמה", "העותר: פלוני", "נגד", "המשיב: אלמוני",
  "פסק דין", "השופט א׳ לדוגמה:", "דיון והכרעה", ...Array.from({ length: 20 }, (_, i) => para(i + 1)),
  "סוף דבר", "העתירה נדחית.", "ניתן היום, 1.1.2024",
].map(line => "<p>" + line + "</p>").join("");

type Options = Parameters<typeof executePlan>[0];

function fresh(paragraphs: number[]): Options {
  const budgets = { ...DEFAULT_BUDGETS };
  return {
    intake: {
      run_id: "parity", question: request.query, normalized_question: request.query, attachment_text: null,
      docket_obligations: [], statute_obligations: [], agent_authored_answer: true,
      output_mode: "answer", research_variant: "design_a", budgets,
    },
    call: { id: "compare", name: "research_plan", arguments: JSON.stringify({ branches: [{ ...request, paragraphs }] }) },
    turn: {
      run_id: "parity", step: 0, assistant_index: 0, readable_before: 0, model_ms: 0, context_chars: 0,
      prompt_tokens: 0, completion_tokens: 0, tool_ms: 0, turn_action: "", turn_no_op: false,
    },
    store: new EvidenceStore(), policy: new StopPolicy(budgets), ledger: new AcquisitionLedger(),
    discovered: new Map(), admin: {} as never, deadlineAt: Date.now() + 60000,
    save: async () => true, active: () => {}, metrics: newPlanMetrics(),
  };
}

// Only the two HTTP boundaries are replaced. runSearch, provider response parsing,
// authority corroboration, runFetch, HTML extraction and quote issuance are real.
const searchHttp = vi.fn(async () => Response.json({ results: discovery }));
const documentHttp = vi.fn(async (_url: string) => new Response(html, {
  headers: { "content-type": "text/html; charset=utf-8" },
}));

beforeEach(() => {
  resetResultIds();
  documentHttp.mockReset();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected network access"); }));
  const realRaw = raw.runRawWebSearch;
  vi.spyOn(raw, "runRawWebSearch").mockImplementation((input, options) =>
    realRaw(input, { ...options, fetchImpl: searchHttp, apiKey: "offline-fixture" }));
  vi.spyOn(primitives, "officialFetch").mockImplementation(documentHttp);
});

afterEach(() => {
  const network = globalThis.fetch;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  expect(network).not.toHaveBeenCalled();
});

async function compare(paragraphs: number[]) {
  const manual = fresh(paragraphs);
  const { store, discovered, ledger, admin } = manual;
  const { results } = await runSearch(admin, { query: request.query, scope: request.scope });
  for (const r of results) discovered.set(r.result_id, r);
  const chosen = results.find(r => r.url === url)!;
  const open = await runFetch(store, discovered, {
    result_id: chosen.result_id, expected_identity: { docket },
  }, ledger);
  const reads = [];
  if (open.ok && open.authority_identity_corroborated) {
    for (const n of paragraphs) {
      reads.push(await runFetch(store, discovered, { source_id: open.source_id, locator: "פסקה " + n }, ledger));
    }
  }

  const planned = fresh(paragraphs);
  const out = await executePlan(planned);
  expect(searchHttp).toHaveBeenCalledTimes(2);
  expect(documentHttp.mock.calls.map(([link]) => link)).toEqual([url, url]);
  expect(planned.metrics).toMatchObject({ plans: 1, branches: 1, search_requests: 1, read_requests: 1 });
  expect(planned.policy.totalSearchCalls).toBe(1);
  expect(planned.policy.fetch_calls).toBe(1);
  expect(JSON.stringify(out)).not.toContain(snippet);
  return { manual, open, reads, planned, out };
}

describe("research_plan and separate search, fetch and local reads", () => {
  it("returns the same body, positions and literal text, without retaining unrequested staging quotes", async () => {
    const { manual, open, reads, planned, out } = await compare([12, 7]);
    expect(open).toMatchObject({ ok: true, is_actual_document: true, authority_identity_corroborated: true });
    const original = manual.store.get(open.source_id!)!;
    const retained = planned.store.findByUrl(url)!;
    expect(retained.extracted_text).toBe(original.extracted_text);
    expect(retained.sha256).toBe(original.sha256);
    const excerpts = [12, 7].map((paragraph, i) => {
      const quote = reads[i].exact_source_text![0];
      expect(quote.text).toEqual(para(paragraph));
      expect(quote.locator).toContain("פסקה " + paragraph);
      expect(manual.store.quote(quote.quote_id)?.text).toBe(quote.text);
      const issued = planned.store.servedQuotes(retained.source_id)[i];
      expect(issued.text).toBe(quote.text);
      return { paragraph, text: quote.text, role: quote.role, quote_id: issued.quote_id };
    });
    expect(out).toMatchObject({ branches: [{
      source_id: retained.source_id, version: original.sha256, identity_match: true, excerpts, missing: [],
    }] });
    expect(planned.store.servedQuotes()).toHaveLength(2);
    expect(planned.metrics).toMatchObject({ matched: 1, excerpts: 2, gaps: 0 });
  });

  it("preserves an existing position when a second local request misses", async () => {
    const { reads, planned, out } = await compare([9, 99]);
    expect(reads[0].exact_source_text?.[0].text).toBe(para(9));
    expect(reads[1].exact_source_text ?? []).toEqual([]);
    expect(reads[1].no_new_evidence).toBe(true);
    expect(out).toMatchObject({ branches: [{
      identity_match: true, excerpts: [{ paragraph: 9, text: para(9) }], missing: [99],
    }] });
    expect(planned.store.servedQuotes()).toHaveLength(1);
    expect(planned.metrics).toMatchObject({ matched: 1, excerpts: 1, gaps: 1 });
  });

  it("honors ordinary corroboration failure when the discovery label names a different case", async () => {
    documentHttp.mockImplementation(async () => new Response(html.replace(docket, "בג״ץ 8888/23"), {
      headers: { "content-type": "text/html; charset=utf-8" },
    }));
    const { manual, open, planned, out } = await compare([9]);
    expect(manual.store.get(open.source_id!)?.extracted_text).toContain("8888/23");
    expect(open.authority_identity_corroborated).toBe(false);
    expect(out).toMatchObject({ branches: [{ reason: "identity_unconfirmed" }] });
    expect(planned.store.servedQuotes()).toEqual([]);
    expect(planned.metrics).toMatchObject({ matched: 0, excerpts: 0, gaps: 1 });
  });

  it("withholds a same-docket interim decision when the agent specifically requested a judgment", async () => {
    documentHttp.mockImplementation(async () => new Response(html.replace("פסק דין", "החלטה"), {
      headers: { "content-type": "text/html; charset=utf-8" },
    }));
    const { open, planned, out } = await compare([9]);
    expect(open.authority_identity_corroborated).toBe(true);
    expect(out).toMatchObject({ branches: [{ reason: "identity_mismatch", identity_match: false, missing: [9], excerpts: [] }] });
    expect(planned.store.servedQuotes()).toEqual([]);
    expect(planned.metrics).toMatchObject({ matched: 0, excerpts: 0, gaps: 1 });
  });

  it("returns a failed opening to the agent without fetching another candidate or inventing evidence", async () => {
    documentHttp.mockImplementation(async () => new Response("missing", { status: 404 }));
    const { manual, open, reads, planned, out } = await compare([9]);
    expect(open).toMatchObject({ ok: false, error: "http_404" });
    expect(reads).toEqual([]);
    expect(out).toMatchObject({ branches: [{ reason: "unreadable", read_error: open.error, candidates: [{ title: discovery[0].title }, { title }] }] });
    for (const x of [manual, planned]) {
      expect(x.store.readable()).toEqual([]);
      expect(x.store.servedQuotes()).toEqual([]);
    }
    expect(planned.metrics).toMatchObject({ matched: 0, excerpts: 0, gaps: 1 });
  });
});

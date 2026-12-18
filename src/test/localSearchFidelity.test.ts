import { afterEach, describe, expect, it, vi } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";
import { localSearchQueries } from "../../supabase/functions/legal-research-v2/tools/localSearchQuery";
import { runSearch } from "../../supabase/functions/legal-research-v2/tools/search";

const id = "86cbfc79-b34a-48bc-875e-396c775a9608";
const row = {
  document_id: id, document_title: "מסמך לדוגמה", source_type: "journal_article",
  source_url: "https://example.org/old-address", chunk_content: "תקציר לצורכי חיפוש בלבד",
};

function fixture() {
  const rpc = vi.fn(async (_name: string, _params: { search_query: string }) => ({
    data: [row], error: null as null | { message: string },
  }));
  const content = "במסמך המקורי נבחנות הוראות החוזה והיחס בין הכלל לבין החריג שנקבע בנספח. ".repeat(30);
  const eq = vi.fn(() => ({ maybeSingle: async () => ({
    data: { id, content, title: row.document_title, source_url: row.source_url },
  }) }));
  const admin = { rpc, from: () => ({ select: () => ({ eq }) }) } as unknown as Parameters<typeof runSearch>[0];
  return { admin, rpc, eq, content };
}

describe("local search preserves the literal phrase and reads by server handle", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    "הודעה מוקדמת", "הפרת חוזה", "הגנת הפרטיות", "הסכם שכירות",
    "הוצאות משפט", "התעשרות שלא כדין", "הודאה בחקירה", "הטעיה בכריתת חוזה",
    'בג"ץ 4602/13', "ת״א 30724-02-18", "30724-02-18", "חוק החוזים סעיף 8",
  ])("sends %s unchanged as plain text", async query => {
    const { admin, rpc } = fixture();
    await runSearch(admin, { scope: "corpus", query });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("search_legal_chunks_text", { search_query: query, match_count: 6 });
  });

  it("preserves docket anchors, removes tsquery syntax and never guesses arbitrary stems", () => {
    expect(localSearchQueries(" (הוצאות & משפט) | ודאות! 30724 – 02 – 18 ")).toEqual(["הוצאות משפט ודאות 30724-02-18"]);
    expect(localSearchQueries("הפרת חוזה")).toEqual(["הפרת חוזה"]);
    expect(localSearchQueries("הודעה מוקדמת")).toEqual(["הודעה מוקדמת"]);
    expect(localSearchQueries("הטעיה בכריתת חוזה")).toEqual(["הטעיה בכריתת חוזה"]);
    expect(localSearchQueries("הדיון בתיק 123 / 45")).toEqual(["הדיון בתיק 123/45"]);
    expect(localSearchQueries(" (| !&*) ")).toEqual([]);
  });

  it("tries at most one conservative local variant and only on an empty successful response", async () => {
    const { admin, rpc } = fixture();
    const query = "הודעה מוקדמת בחוזה";
    rpc.mockResolvedValueOnce({ data: [], error: null });
    const out = await runSearch(admin, { scope: "corpus", query });
    expect(rpc.mock.calls.map(([, args]) => args.search_query)).toEqual([query, "הודעה מוקדמת חוזה"]);
    expect(out.results[0].local_document_id).toBe(id);
    rpc.mockClear().mockResolvedValueOnce({ data: [], error: { message: "db unavailable" } });
    expect((await runSearch(admin, { scope: "corpus", query })).error).toContain("corpus_rpc_error");
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("reads a linked result without HTTP for corpusOnly=%s", async corpusOnly => {
    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    const network = vi.fn(async () => { throw new Error("No external read expected"); });
    vi.stubGlobal("fetch", network);
    const { admin, rpc, eq, content } = fixture();
    rpc.mockResolvedValueOnce({ data: [row, { ...row, chunk_content: "קטע נוסף באותו מסמך" }], error: null });
    const { results } = await runSearch(admin, { scope: "corpus", query: "הודעה מוקדמת" }, { corpusOnly });
    expect(results).toHaveLength(1);
    const r = results[0];
    expect(r).toMatchObject({ origin: "corpus", local_document_id: id, candidate_kind: "local_document" });
    expect(r.url).toBe(corpusOnly ? undefined : row.source_url);
    const store = new EvidenceStore();
    const body = await runFetch(store, new Map([[r.result_id, r]]), { result_id: r.result_id },
      undefined, { admin, corpusOnly });
    expect(eq).toHaveBeenCalledWith("id", id);
    expect(body).toMatchObject({ ok: true, acquisition_transport: "local_corpus", is_actual_document: true });
    expect(store.readable()[0].extracted_text.trim()).toBe(content.trim());
    expect(network).not.toHaveBeenCalled();
  });

  it("never trusts malformed IDs or hands out external URLs in a closed run", async () => {
    const { admin, rpc } = fixture();
    const bad = { ...row, document_id: "invalid" };
    rpc.mockResolvedValue({ data: [bad], error: null });
    const input = { scope: "corpus" as const, query: "הודעה מוקדמת" };
    expect((await runSearch(admin, input, { corpusOnly: true })).results).toEqual([]);
    expect((await runSearch(admin, input)).results[0].local_document_id).toBeUndefined();
    rpc.mockResolvedValue({ data: [{ ...row, source_url: "file:///never" }], error: null });
    const r = (await runSearch(admin, input)).results[0];
    expect(r.local_document_id).toBe(id);
    expect(r.url).toBeUndefined();
  });
});

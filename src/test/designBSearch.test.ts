// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex, type SupabaseClient } from "../../supabase/functions/legal-research-v2/shared/primitives.ts";
import { runLookupAuthority } from "../../supabase/functions/legal-research-v2/tools/lookupAuthority.ts";
import { resetSearchResultIds, runSearch } from "../../supabase/functions/legal-research-v2/tools/search.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch.ts";

const options = { designB: true, corpusOnly: false };
const statute = "חוק הבדיקה";
const source = "https://fs.knesset.gov.il/9/law/9_lsr_222.pdf";
const id = "11111111-8888-4111-8111-111111111111";
const id2 = "22222222-8888-4111-8111-222222222222";
const title = statute + ", התשפ״ד–2024";
const text = ["ספר החוקים", title, "1. בחוק זה הכלל חל בכפוף לחריגים שבסעיף 20.",
  "2. נוסח הסעיף להמחשה בלבד. ".repeat(65)].join("\n");
const snippet = { document_id: id, document_title: title, chunk_content: "תקציר של טקסט חלופי",
  source_url: source, source_type: "israeli_law" };
const net = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json({ results: [
  { url: source, title: "חלופה מהרשת" },
  { url: "https://www.gov.il/legal-document", title: "מסמך נוסף" },
] })));
beforeEach(() => {
  vi.stubGlobal("fetch", net);
  vi.stubGlobal("Deno", { env: { get: (k: string) => k === "PERPLEXITY_API_KEY" ? "fake" : undefined } });
  resetSearchResultIds();
  net.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function stored(content = text, docket = false) {
  return {
    id, title: docket ? 'ע"א 3141/22' : title, content,
    source_type: docket ? "caselaw" : "israeli_law", case_number: docket ? "3141/22" : null,
    source_url: docket
      ? "https://supremedecisions.court.gov.il/Home/Download?path=HebrewVerdicts/22/410/031/a01&fileName=22031410.a01&type=4"
      : source,
    ingestion_status: "complete", metadata: { design_b: true, fetched_at: new Date().toISOString(),
      body_sha256: await sha256Hex(content), temporal_validity: "unknown",
      identity_basis: docket ? "docket_present_in_body" : "statute_title_present_in_body",
      reuse_family: docket ? "supreme_judgments" : "knesset_lsr" },
  };
}
function fixture(rows: Record<string, unknown>[], chunks: Record<string, unknown>[] = []) {
  const maybeSingle = vi.fn(() => Promise.resolve({ data: rows[0], error: null }));
  const rpc = vi.fn(() => Promise.resolve({ data: chunks, error: null as null | {message: string} }));
  const abortSignal = vi.fn((_signal: AbortSignal) => Promise.resolve({ data: rows, error: null }));
  const limit = vi.fn(() => ({ abortSignal, data: rows, error: null }));
  const select = vi.fn(() => ({ eq: () => ({ maybeSingle }),
    in: () => ({ limit }), ilike: () => ({ limit }) }));
  const from = vi.fn(() => ({ select }));
  // Legacy coverage, with a healthy but empty derived index. Track chunk
  // requests separately from versioned index queries.
  const client = { from, rpc: (name: string) =>
    name === "design_b_corpus_lookup" ? Promise.resolve({ data: [], error: null }) : rpc() };
  return { admin: client as unknown as SupabaseClient, rpc, from, limit, maybeSingle, abortSignal };
}

describe("Design B discovery in the existing search and authority tools", () => {
  it("avoids web for a unique complete recent local statute without chunks, and only fetch creates evidence", async () => {
    const row = await stored();
    const { admin, rpc } = fixture([row]);
    const store = new EvidenceStore();
    const found = await runSearch(admin, { query: "נוסח מקורי סעיף 2 ל" + statute }, options);
    expect(found).toMatchObject({ scope: "corpus", local_check: "exact" });
    const r = found.results[0];
    expect(r).toMatchObject({ local_document_id: id, local_body_sha256: row.metadata.body_sha256,
      expected_identity: { statute, section: "2" }, result_id: "R1", origin: "corpus" });
    expect(r.snippet).toContain("תחולה לא נבדקה");
    expect(JSON.stringify(found)).not.toContain("נוסח הסעיף");
    expect(store.readable()).toEqual([]);
    const body = await runFetch(store, new Map([[r.result_id, r]]), { result_id: r.result_id }, undefined,
      { admin, ...options });
    expect(body).toMatchObject({ ok: true, acquisition_transport: "local_corpus" });
    expect(store.readable()).toHaveLength(1);
    expect(rpc).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  });

  it("a fresh historical publication cannot suppress current or date-specific live research", async () => {
    const { admin } = fixture([await stored()]);
    const general = await runSearch(admin, { query: statute }, options);
    expect(general).toMatchObject({ scope: "web", local_check: "partial" });
    expect(general.results[1].snippet).toContain("פרסום מקורי");
    await runSearch(admin, { query: title }, options);
    await runSearch(admin, { query: statute + " בשנת 2020" }, options);
    expect(net).toHaveBeenCalledTimes(3);
    // Distinguish a specific original edition from an "as of" request.
    expect((await runSearch(admin, { query: "נוסח מקורי " + title }, options)).local_check).toBe("exact");
    expect((await runSearch(admin, { query: "נוסח מקורי " + title.replace("2024", "2021") }, options)).scope).toBe("web");
    expect(net).toHaveBeenCalledTimes(4);
  });

  it("requires the exact case in the caption and preserves an explicit web choice afterwards", async () => {
    const judgment = ['בבית המשפט העליון', 'ע"א 3141/22', "לפני כבוד השופט א' כהן",
      'המערער: ראובן\nנגד\nהמשיבה: חברה בע"מ', "פסק דין",
      ...Array.from({length: 50}, (_, n) => `${n+1}. דיון משפטי מפורט בטענות הצדדים וכן ניתוח הדין ויישום מסקנותיו לנסיבות העניין.`),
      "אשר על כן, הערעור נדחה. ניתן היום."].join("\n");
    const { admin } = fixture([await stored(judgment, true)]);
    const query = "ע״א 3141/22";
    const exact = await runSearch(admin, { query }, { ...options, deferResultIds: true });
    expect(exact).toMatchObject({ scope: "corpus", local_check: "exact", results: [{ result_id: "" }] });
    expect(net).not.toHaveBeenCalled();
    const web = await runSearch(admin, { query, scope: "web" }, options);
    expect(web.scope).toBe("web");
    expect(web.results[0].result_id).toBe("R1");
    const wrong = await runSearch(admin, { query: "ע״פ 3141/22" }, options);
    expect(wrong.local_check).toBe("partial");
    expect(net).toHaveBeenCalledTimes(2);
  });

  it.each(["missing", "old", "future", "changed", "incomplete", "wrong title", "no heading", "credentials"])(
    "keeps a live choice when the local candidate is %s", async variant => {
      const row = await stored(variant === "wrong title" ? text.replace(title, "חוק אחר") : text);
      if (variant === "missing") row.content = "";
      if (variant === "old") row.metadata.fetched_at = "2023-02-01T00:00:00Z";
      if (variant === "future") row.metadata.fetched_at = "2222-01-01T00:00:00Z";
      if (variant === "changed") row.content += " שינוי מאוחר";
      if (variant === "incomplete") row.ingestion_status = "partial_failure";
      if (variant === "credentials") row.source_url = "https://private:test@example.org/p.pdf";
      const { admin } = fixture([row]);
      const query = "נוסח מקורי " + statute + (variant === "no heading" ? " סעיף 20" : "");
      const out = await runSearch(admin, { query, limit: 2 }, options);
      expect(net).toHaveBeenCalledOnce();
      expect(out).toMatchObject({ scope: "web", local_check: "partial" });
      expect(out.results.map(r => r.origin)).toEqual(["perplexity:web", "corpus"]);
      expect(JSON.stringify(out)).not.toContain("private:test");
    },
  );

  it("sees competing editions even with limit=1; lookup exposes both distinct versions", async () => {
    const original = await stored(), revision = { ...await stored(text + " תיקון"), id: id2 };
    const { admin, limit, maybeSingle } = fixture([original, revision]);
    const out = await runSearch(admin, { query: "נוסח מקורי " + statute, limit: 1 }, options);
    expect(limit).toHaveBeenCalledWith(5);
    expect(maybeSingle).not.toHaveBeenCalled();
    expect(net).toHaveBeenCalledOnce();
    expect(out.local_check).toBe("ambiguous");
    expect(out.results.map(r => r.origin)).toEqual(["perplexity:web"]);
    const lookup = await runLookupAuthority(admin, { kind: "statute", statute }, options);
    const rows = lookup.candidates.filter(r => r.local_document_id);
    expect(rows.map(r => r.local_body_sha256)).toEqual([original.metadata.body_sha256, revision.metadata.body_sha256]);
    expect(rows[0].note).toContain("תחולה לא נבדקה");
  });

  it("opens an older lookup via its stored public alternative without disclosing a signed URL", async () => {
    const row = { ...await stored(), metadata: {}, source_url: source + "?access_token=secret", pdf_url: source };
    const { admin } = fixture([row]);
    const lookup = await runLookupAuthority(admin, { kind: "statute", statute }, options);
    const result = lookup.candidates.find(c => c.local_document_id)!;
    expect(result.url).toBe(source);
    expect(JSON.stringify(lookup)).not.toContain("secret");
    const handle = { ...result, result_id: result.result_id!, title: result.label };
    const store = new EvidenceStore();
    const out = await runFetch(store, new Map([[handle.result_id, handle]]),
      { result_id: handle.result_id }, undefined, { ...options, admin });
    expect(out.ok).toBe(true);
    expect(store.get(out.source_id!)?.url).toBe(source);
    expect(net).not.toHaveBeenCalled();
  });

  it("shows legacy, unversioned candidates and preserves topical web results without converting snippets into evidence", async () => {
    const { admin, maybeSingle } = fixture([{...await stored(), metadata: {}}], [snippet, snippet]);
    const out = await runSearch(admin, { query: statute }, options);
    expect(out.local_check).toBe("partial");
    expect(out.results[1].snippet).toContain("גרסה לא ידועה");
    const topical = await runSearch(admin, { query: "שאלת משפט בזמן מסוים" }, options);
    expect(topical.results.map(r => r.origin)).toEqual(["perplexity:web", "corpus", "perplexity:web"]);
    expect(topical.results[1]).not.toHaveProperty("expected_identity");
    expect(maybeSingle).not.toHaveBeenCalled();
    expect(net).toHaveBeenCalledTimes(2);
  });

  it("keeps all web choices available after a truncated mixed preview and a checkpoint", async () => {
    const { admin } = fixture([], [snippet, { ...snippet, document_id: id2 }]);
    const query = "הוראות בחוזה";
    const web = [1, 2, 3].map(n => ({ url: `https://www.gov.il/legal/${n}`, title: `מסמך ${n}` }));
    net.mockResolvedValueOnce(Response.json({ results: web })).mockResolvedValueOnce(Response.json({ results: web }));
    const mixed = await runSearch(admin, { query, limit: 3 }, options);
    expect(mixed.results.map(r => r.origin)).toEqual(["perplexity:web", "corpus", "corpus"]);
    expect(mixed.results.every(r => !r.query_key)).toBe(true);
    const known = new Map(mixed.results.map(r => [r.result_id, JSON.parse(JSON.stringify(r))]));
    const out = await runSearch(admin, { query, scope: "web", limit: 3 }, { ...options, known });
    expect(out.results.map(r => r.url)).toEqual(web.map(r => r.url));
    expect(out.reused).toBeUndefined();
    expect(net).toHaveBeenCalledTimes(2);
    // Showing the same mixed preview from a full cache must not erase that cache.
    for (const r of out.results) known.set(r.result_id, r);
    const preview = await runSearch(admin, { query, limit: 3 }, { ...options, known });
    for (const r of preview.results) known.set(r.result_id, r);
    const prior = await runSearch(admin, { query, scope: "web", limit: 3 }, { ...options, known });
    expect(prior.reused).toBe(true);
    expect(prior.results.map(r => r.url)).toEqual(web.map(r => r.url));
    expect(net).toHaveBeenCalledTimes(2);
  });

  it("still reuses an untruncated mixed search without an extra call", async () => {
    const { admin } = fixture([], [snippet]);
    const query = "סעיפי החוזה";
    const mixed = await runSearch(admin, { query, limit: 3 }, options);
    const known = new Map(mixed.results.map(r => [r.result_id, r]));
    const out = await runSearch(admin, { query, scope: "web", limit: 3 }, { ...options, known });
    expect(out.reused).toBe(true);
    expect(out.results.map(r => r.origin)).toEqual(["perplexity:web", "perplexity:web"]);
    expect(net).toHaveBeenCalledOnce();
  });

  it.each(["official", "web", "academic"] as const)("respects explicit %s, and D6 remains web by default", async scope => {
    const { admin, from, rpc } = fixture([await stored()]);
    await runSearch(admin, { query: statute, scope }, options);
    await runSearch(admin, { query: statute }, { corpusOnly: false });
    expect(net).toHaveBeenCalledTimes(2);
    expect(rpc).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it("never sends a closed search outside, or mints a handle for an invalid id", async () => {
    const { admin } = fixture([], [snippet, { ...snippet, document_id: "bad" }]);
    const closed = { designB: true, corpusOnly: true };
    expect((await runSearch(admin, {query: statute}, closed)).error).toBe("corpus_scope_required");
    const out = await runSearch(admin, { query: statute, scope: "corpus" }, closed);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].url).toBeUndefined();
    expect(net).not.toHaveBeenCalled();
  });

  it("falls back once on empty or broken local discovery and retains live failures", async () => {
    const { admin, rpc } = fixture([]);
    const miss = await runSearch(admin, { query: statute }, options);
    expect(miss.local_check).toBe("miss");
    rpc.mockResolvedValueOnce({ data: [], error: { message: "internal db detail" } });
    net.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const fail = await runSearch(admin, { query: "כלל משפטי" }, options);
    expect(fail).toMatchObject({ local_check:"unavailable", error: "perplexity_http_503", results: [] });
    expect(JSON.stringify(fail)).not.toContain("internal db detail");
    expect(net).toHaveBeenCalledTimes(2);
  });

  it("bounds a stalled SQL request and creates no late handles", async () => {
    vi.useFakeTimers();
    const { admin, rpc } = fixture([]);
    let release!: (value: {data: Record<string,unknown>[]; error: null}) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = runSearch(admin, { query:"שאלה כללית" }, options);
    await vi.advanceTimersByTimeAsync(900);
    expect((await pending).local_check).toBe("unavailable");
    release({ data: [snippet], error: null });
    await vi.advanceTimersByTimeAsync(0);
    const next = await runSearch(admin, { query: "שאלה שנייה", scope: "web" }, options);
    expect(next.results[0].result_id).toBe("R3");
  });
});

describe("indexed Design B choices and fallback", () => {
  it("keeps the web available for uncertain matches and keeps explicit corpus reads local", async () => {
    const row = await stored();
    const client = fixture([row]);
    const candidate = { id, title, source_type: "israeli_law", source_url: source, body_sha256: row.metadata.body_sha256,
      stamp: "a".repeat(64), warnings: [], reading_order: "unchanged", year_basis: "corroborated",
      title_year: 2024, edition: "original", section: null };
    const index = vi.fn(async () => ({ data: [candidate, { ...candidate, id: id2 }], error: null }));
    const admin = { from: client.from, rpc: index } as unknown as SupabaseClient;
    const query = "נוסח מקורי " + statute;
    const one = await runSearch(admin, { query, limit: 1 }, options);
    expect(one).toMatchObject({ scope: "web", local_check: "ambiguous", index_status: "ambiguous" });
    expect(one.results.map(r => r.origin)).toEqual(["perplexity:web"]);
    const local = await runSearch(admin, { query, scope: "corpus" }, options);
    expect(local.results.map(r => r.local_document_id)).toEqual([id, id2]);
    expect(client.from).not.toHaveBeenCalled();
    expect(net).toHaveBeenCalledOnce();
  });

  it("does not skip web on a broken index, downgrade a dated query or expose SQL errors", async () => {
    const client = fixture([await stored()]);
    const admin = { from: client.from, rpc: vi.fn(async () =>
      ({ data: null, error: { message: "internal-service-detail" } })) } as unknown as SupabaseClient;
    const query = "נוסח מקורי " + statute;
    const automatic = await runSearch(admin, { query }, options);
    expect(automatic).toMatchObject({ scope: "web", index_status: "unavailable", local_check: "partial" });
    const dated = await runSearch(admin, { query: statute + " נכון ליום 2020-01-01", scope: "corpus" }, options);
    expect(dated).toMatchObject({ results: [], local_check: "unavailable", index_status: "unavailable" });
    expect(JSON.stringify([automatic, dated])).not.toContain("internal-service-detail");
    expect(client.from).toHaveBeenCalledOnce();
    expect(client.maybeSingle).not.toHaveBeenCalled();
    expect(net).toHaveBeenCalledOnce();
  });

  it("does not mint a handle or dispatch a second lookup after an index timeout", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const from = vi.fn();
    const rpc = vi.fn(() => new Promise(resolve => { release = () => resolve({ data: [], error: null }); }));
    const admin = { from, rpc } as unknown as SupabaseClient;
    const pending = runSearch(admin, { scope: "corpus", query: statute }, options);
    await vi.advanceTimersByTimeAsync(810);
    expect(await pending).toMatchObject({ local_check: "unavailable", results: [] });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(from).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledOnce();
    expect(net).not.toHaveBeenCalled();
    expect((await runSearch(admin, { scope: "web", query: statute }, options)).results[0].result_id).toBe("R1");
  });
});

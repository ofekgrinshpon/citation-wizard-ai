// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { indexBatch, PARSER_VERSION } from "../../supabase/functions/legal-research-v2/corpus/indexer.ts";
import { lookupJudgment, lookupLaw } from "../../supabase/functions/legal-research-v2/corpus/lookup.ts";

import { runSearch } from "../../supabase/functions/legal-research-v2/tools/search.ts";
import { runLookupAuthority } from "../../supabase/functions/legal-research-v2/tools/lookupAuthority.ts";
import { designBLookupView } from "../../supabase/functions/legal-research-v2/agent/designB.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch.ts";
import type { SupabaseClient } from "../../supabase/functions/legal-research-v2/shared/primitives.ts";

const file = (path: string) => readFileSync(path, "utf8");
const name = "חוק הבדיקה";
const law = "📙 מבוא 7. הבהרה. 25ח. כותרת (א) (1) כלל ראשון. (2) חלופה אחרת. (ב) פירוט נוסף. 25יד. הוראות.";
const request = { kind: "law", law_key: name, section: "25ח", subsection: "א/2" };
type Row = Record<string, unknown>;
let db: PGlite;
async function lookup(input: Row) {
  const r = await db.query<{ results: Row[] }>("select public.design_b_corpus_lookup($1) as results", [JSON.stringify(input)]);
  return r.rows[0].results;
}
async function add(title: string, content = law, type = "israeli_law") {
  return (await db.query<{ id: string }>(`insert into legal_documents
    (title,content,source_type,citation,metadata) values ($1,$2,$3,$1,
    '{"design_b":false,"body_sha256":"bad","private_key":"private"}') returning id`,
    [title, content, type])).rows[0].id;
}
async function build() {
  await db.exec("set role service_role");
  await indexBatch(db, { mode: "build" });
}

describe("Design B read-only corpus RPC in isolated PostgreSQL", () => {
  beforeAll(async () => {
    db = new PGlite();
    const tables = file("supabase/migrations/20260407203156_65a18dee-921a-4292-9bd7-ad14749b5831.sql")
      .split("-- Create legal_documents table")[1].split("-- RLS policies")[0]
      .split("extensions.vector(768)").join("text");
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls;" + tables);
    await db.exec(file("supabase/migrations/20260408101801_7360bdd4-5266-4279-866a-72b187957966.sql"));
    await db.exec("grant select on legal_documents to service_role");
    for (const tag of ["0021_corpus_index", "0022_design_b_public_read", "0023_design_b_corpus_lookup"]) {
      await db.exec(file("drizzle/migrations/" + tag + ".sql"));
    }
  }, 90000);
  beforeEach(async () => { await db.exec("reset role; truncate legal_documents cascade"); });
  afterEach(() => { vi.unstubAllGlobals(); });
  afterAll(async () => { await db?.close(); });

  it("limits execution to the service role and needs no writes", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      const acl = await db.query(`select has_function_privilege($1,'public.design_b_corpus_lookup(jsonb)','EXECUTE') as ok`, [role]);
      expect(acl.rows).toEqual([{ ok: role === "service_role" }]);
    }
    await expect(lookup(request)).rejects.toMatchObject({ code: "42501" });
    await add(name);
    await build();
    await db.exec("begin read only");
    try { expect(await lookup(request)).toHaveLength(1); }
    finally { await db.exec("rollback"); }
  });

  it("resolves nested provisions, keeps collisions and filters both years and amendment numbers", async () => {
    const id = await add(name + ", 2007");
    await add(name + ", 1911", "2. כותרת אחרת.");
    await add(name + " (תיקון מס׳ 6), 2017");
    await build();
    const rows = await lookup(request);
    const reference = await lookupLaw(db, { title: name, section: "25ח(א)(2)" });
    expect(rows.map(r => r.id)).toEqual(reference.candidates.map(c => c.id));
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.id !== id)).toMatchObject({ section: null, snippet: null });
    const [hit] = await lookup({ ...request, year: 2007 });
    expect(hit).toMatchObject({ id, section: "25ח", subsection: "א/2", snippet: "(2) חלופה אחרת.",
      title_year: 2007, body_sha256: createHash("sha256").update(law).digest("hex") });
    for (const key of ["content", "metadata", "decision_date", "case_number", "citation", "ingestion_status"]) {
      expect(hit).not.toHaveProperty(key);
    }
    const amendment = { ...request, edition: "amendment", edition_detail: "amendment/6" };
    expect(await lookup(amendment)).toHaveLength(1);
    expect(await lookup({ ...amendment, edition_detail: "amendment/5" })).toEqual([]);
    expect(await lookup({ ...request, year: 2017 })).toEqual([]);
  });

  it("requires reviewed coverage, respects the exclusive end and invalidates stale references", async () => {
    const id = await add(name + " [נוסח משולב]");
    await build();
    const day = { ...request, as_of: "2020-01-01" };
    expect(await lookup(day)).toEqual([]);
    await db.exec(`reset role;
      insert into research_corpus.edition_reviews (document_id,stamp,law_key,edition,valid_from,valid_until,evidence)
      select document_id,stamp,law_key,edition,'2020-01-01','2020-03-01','Synthetic review'
      from research_corpus.documents;
      set role service_role`);
    const [found] = await lookup(day);
    expect(found).toMatchObject({ id });
    expect(await lookup({ ...day, as_of: "2020-03-01" })).toEqual([]);
    const read = { kind: "read", id, stamp: found.stamp };
    expect(await lookup({ ...read, stamp: "0".repeat(64) })).toEqual([]);
    expect(await lookup({ kind: "read", id })).toEqual([]);
    const [raw] = await lookup(read);
    expect(raw).toMatchObject({ content: law, ingestion_status: "complete", body_sha256: found.body_sha256 });
    expect(raw.metadata).toEqual({ design_b: false, body_sha256: "bad" });
    await db.exec("reset role; update legal_documents set title=title || ' 2021'; set role service_role");
    expect(await lookup(read)).toEqual([]);
    expect(await lookup(request)).toEqual([]);
    expect(await lookup({ kind: "search", words: "חלופה" })).toEqual([]);
    await build();
    expect(await lookup(read)).toEqual([]);
    expect(await lookup(day)).toEqual([]);
    expect(await lookup(request)).toHaveLength(1);
  });

  it("ignores incomplete and mismatched parser versions on discovery and read", async () => {
    const id = await add(name);
    await build();
    const [hit] = await lookup(request);
    const read = { kind: "read", id, stamp: hit.stamp };
    for (const change of ["update legal_documents set ingestion_status='pending'",
      `update legal_documents set ingestion_status='complete'; update research_corpus.documents set parser_version=${PARSER_VERSION - 1}`]) {
      await db.exec("reset role; " + change + "; set role service_role");
      expect(await lookup(request)).toEqual([]);
      expect(await lookup(read)).toEqual([]);
    }
  });

  it("preserves docket and court qualifiers while keeping reversed text out of reads", async () => {
    const raw = 'אזרחיים לערעורים משפט כבית בשבתו העליון המשפט בבית\n2274/21 א"ע\nדיון בפסק דין מיום 18.02.2021\n' +
      'של דינו לפסק 173-172 בפסקאות כאמור הערעור את לקבל אחד-פה הוחלט\n.(1.1.2023) ג"התשפ בטבת ח ,היום ניתן\n67';
    const id = await add('ע"א 2274/21 דוגמה', raw, "caselaw");
    await add("ע״פ (מחוזי חיפה) 2274/21 דוגמה", "ע״פ (מחוזי חיפה) 2274/21\nהכרעה", "caselaw");
    await build();
    const query = { kind: "judgment", number: "2274/21", proceeding: "", court: null };
    expect(await lookup(query)).toHaveLength(2);
    const [ref] = (await lookupJudgment(db, "ע״א 2274-21")).candidates;
    const [hit] = await lookup({ ...query, proceeding: ref.proceeding });
    expect(hit).toMatchObject({ id, reading_order: "reordered", decision_on: "2023-01-01" });
    expect(await lookup({ ...query, proceeding: ref.proceeding, court: "מחוזי חיפה" })).toEqual([]);
    const [district] = (await lookupJudgment(db, "ע״פ (מחוזי חיפה) 2274-21")).candidates;
    expect(await lookup({ ...query, court: district.court_qualifier })).toHaveLength(1);
    expect((await lookup({ kind: "read", id, stamp: hit.stamp }))[0].content).toBe(raw);
  });

  it("bounds lexical results, one fragment per document, and rejects invalid search input", async () => {
    for (let i = 0; i < 8; i++) await add(name + i, "משפט בדיקה ".repeat(300) + "סיכומים");
    await build();
    const hits = await lookup({ kind: "search", words: "סיכומים" });
    expect(new Set(hits.map(h => h.id)).size).toBe(6);
    expect(hits).toHaveLength(6);
    for (const hit of hits) {
      expect(hit.snippet).toContain("סיכומים");
      expect(String(hit.snippet).length).toBeLessThanOrEqual(500);
      expect(hit).not.toHaveProperty("content");
    }
    // The first two results expire without an index rebuild. Fresh matches
    // farther down must remain visible in the six-row window.
    await db.exec("reset role");
    await db.query("update legal_documents set content='changed' where id in ($1,$2)", [hits[0].id, hits[1].id]);
    await db.exec("set role service_role");
    const fresh = await lookup({ kind: "search", words: "סיכומים" });
    expect(fresh).toHaveLength(6);
    for (const stale of hits.slice(0, 2)) expect(fresh.some(h => h.id === stale.id)).toBe(false);
    for (const q of [{ kind: "search", words: "x".repeat(301) }, { ...request, as_of: "today" }, { kind: "write" }]) {
      await expect(lookup(q)).rejects.toMatchObject({ code: "22023" });
    }
  });

  // The transport alone is adapted to in-process PostgreSQL. Requests,
  // service-role SQL, durable handles and the evidence store are real.
  function offlineClient() {
    const network = vi.fn(() => { throw new Error("offline"); });
    vi.stubGlobal("fetch", network);
    const rpc = vi.fn(async (name: string, { p_request }: { p_request: Row }) => {
      if (name !== "design_b_corpus_lookup") throw new Error("unexpected fallback");
      return { data: await lookup(p_request), error: null };
    });
    return { admin: { rpc } as unknown as SupabaseClient, rpc, network };
  }

  const options = { designB: true, corpusOnly: false };
  it("replays an indexed year + nested section through discovery, lookup, fetch and a changed revision", async () => {
    const title = name + ", התשס״ח–2007";
    const words = "המבחן השני חל על בקשה מפורטת אשר צורפו לה כל האסמכתאות הנדרשות לצורך הבירור.";
    const text = title + " 1. הגדרות. " + "נוסח בדיקה ארוך. ".repeat(80) +
      "25ח. כותרת (א) (1) כלל ראשון. (2) " + words + " (ב) פירוט נפרד. 26. הוראה אחרת.";
    const id = await add(name, text);
    await add(name + ", 1911");
    await build();
    const { admin, network } = offlineClient();
    const store = new EvidenceStore();
    const search = (query: string) => runSearch(admin, { query, limit: 1, scope: "corpus" }, options);
    const section = "25ח(א)(2)";
    expect(await search(name + " סעיף " + section)).toMatchObject({ local_check: "ambiguous", index_status: "ambiguous" });
    const out = await search("סעיף " + section + " ל" + title);
    expect(out).toMatchObject({ scope: "corpus", index_status: "candidate", results: [{
      local_document_id: id, expected_identity: { statute: title, section },
    }] });
    const candidate = out.results[0];
    const named = await runLookupAuthority(admin, { kind: "statute", statute: title, section }, options);
    expect(named.candidates[0].corpus_stamp).toBe(candidate.corpus_stamp);
    expect(JSON.stringify(designBLookupView(named.candidates))).not.toMatch(/corpus_stamp|local_body_sha256|local_document_id/);
    expect(store.readable()).toHaveLength(0);
    const handle = JSON.parse(JSON.stringify(candidate));
    const open = () => runFetch(store, new Map([[candidate.result_id, handle]]), {
      result_id: candidate.result_id, passages: [{ locator: "סעיף " + section }],
    }, undefined, { ...options, admin });
    const response = await open();
    expect(response).toMatchObject({ ok: true, acquisition_transport: "local_corpus", temporal_validity: "unverified",
      passage_reads: [{ status: "found" }] });
    expect(store.quote(response.passage_reads![0].quote_id!)?.text).toBe("(2) " + words);
    await db.exec("reset role; update legal_documents set citation='new edition'; set role service_role");
    expect((await open()).ok).toBe(false);
    expect(store.readable()).toHaveLength(1);
    expect(network).not.toHaveBeenCalled();
  });

  it("retains unreviewed historical leads separately and never substitutes another edition", async () => {
    const act = "חוק השכירות והשאילה";
    await add(act + ", 1971");
    await build();
    const { admin, rpc, network } = offlineClient();
    const q = "סעיף 25ח ל" + act + ", 1971 נכון ליום ";
    const closed = await runSearch(admin, { scope: "corpus", query: q + "2016-03-01" }, options);
    expect(closed).toMatchObject({ index_status: "no_reviewed_edition", results: [] });
    expect(closed.related_publications).toBeUndefined();
    expect(await runSearch(admin, { scope: "corpus", query: q + "2016-02-31" }, options))
      .toMatchObject({ index_status: "invalid_request", results: [] });
    expect(rpc).toHaveBeenCalledOnce();
    const named = await runLookupAuthority(admin, { kind: "statute", statute: act + ", 1971", section: "14" }, options);
    expect(named.index_status).toBe("section_missing");
    expect(named.related_publications?.map(x => x.form)).toEqual(["original", "amendment"]);
    expect(named.related_publications?.every(x => x.discovery_only && x.coverage === "unreviewed")).toBe(true);
    expect(network).not.toHaveBeenCalled();
  });

  it("finds a judgment missing its catalogue docket and keeps reordered snippets out of evidence", async () => {
    const text = 'ע" פ5121/98 כותרת לבדיקה\n' + "טיעון. ".repeat(200).trim() + "\nעבירות משלוש המערער את לזכות יש";
    const id = await add("פסק דין", text, "caselaw");
    await build();
    const { admin, network } = offlineClient();
    const search = (query: string) => runSearch(admin, { scope: "corpus", query }, options);
    const hit = await search("ע״פ 05121/1998");
    expect(hit.results[0]).toMatchObject({ local_document_id: id, possible_docket: "5121/98" });
    expect((await search("לזכות המערער משלוש עבירות")).results[0].local_document_id).toEqual(id);
    const store = new EvidenceStore();
    const [r] = hit.results;
    const out = await runFetch(store, new Map([[r.result_id, r]]), { result_id: r.result_id,
      passages: [{ query: "לזכות המערער משלוש עבירות" }] }, undefined, { ...options, admin });
    expect(out).toMatchObject({ ok: true, passage_reads: [{ status: "not_found" }] });
    expect(store.get(out.source_id!)?.extracted_text).toBe(text);
    expect(network).not.toHaveBeenCalled();
  });
});

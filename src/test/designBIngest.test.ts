// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { designBPublicRead, enqueueDesignBIngest } from "../../supabase/functions/legal-research-v2/tools/designBIngest";
import type { SupabaseClient } from "../../supabase/functions/legal-research-v2/shared/primitives";
import * as pdf from "../../supabase/functions/legal-research-v2/shared/pdfExtractionBoundary";
import { runSearch } from "../../supabase/functions/legal-research-v2/tools/search";
import { runFetch, type FetchOutput } from "../../supabase/functions/legal-research-v2/tools/fetch";

const lawUrl = "https://fs.knesset.gov.il/15/law/15_lsr_123456.PDF";
const law = "ספר החוקים\nחוק בדיקת מקורות, התשס״א–2001\n1. הגדרות\n" +
  Array.from({ length: 60 }, (_, i) => (i + 2) + ". הגורם האחראי יבחן את הנתונים לפני ביצוע הפעולה כאמור בחוק זה.").join("\n") +
  "\nהוראת מעבר בדבר שומרהסף.";
const caseUrl = "https://supremedecisions.court.gov.il/Home/Download?path=HebrewVerdicts%2F19%2F520%2F084%2Ff15&fileName=19084520.F15&type=2";
const judgment = [
  "בבית המשפט העליון בשבתו כבית משפט לערעורים אזרחיים",
  'ע"א 8452/19', "לפני כבוד השופט א' כהן", "המערער: פלוני", "נגד", "המשיבה: אלמונית", "פסק דין",
  ...Array.from({ length: 50 }, (_, i) => (i + 1) + ". הנימוק המפורט בסוגיה שלפנינו, ובחינת טענות הצדדים לגופן, לרבות ההלכה הפסוקה."),
  "אשר על כן, הערעור נדחה.", 'ניתן היום, בטבת התשפ"ה.',
].join("\n");

async function source(url = lawUrl, text = law) {
  return new EvidenceStore().append({
    url, title: "private discovery title", origin: "perplexity:web", extracted_text: text,
    is_actual_document: true, fetch_status: "ok", acquisition_status: "acquired", content_type: "application/pdf",
    pdf_extraction: {
      document_url: url, sha256: "a".repeat(64), first_page: 1, last_page: 1, pages_attempted: 1,
      pages_extracted: 1, total_pages: 1, pages: [{ page: 1, status: "read" }],
      last_page_complete: true, stop_reason: "document_end",
    },
  });
}
const extra = [
  { family: "other_il_judgments", publisher: "בית המשפט המחוזי בירושלים", kind: "caselaw",
    title: 'ת"א 1234-02-25', header: "בית המשפט המחוזי בירושלים\nפסק דין", end: "ניתן היום, במעמד הצדדים." },
  { family: "academic_articles", publisher: "Example Law Journal", kind: "academic",
    title: "Independent reading of legal judgments", header: "Jane Doe\nExample Law Journal 2025\nDOI 10.1234/article.1\nLicense: CC BY 4.0\nAbstract", end: "References\nSample legal work." },
  { family: "official_guidance", publisher: "משרד הדוגמה", kind: "official_guidance",
    title: "הנחיות לביצוע בדיקה שנתית", header: "משרד הדוגמה\nחוזר 5/2025", end: "תחילה ביום הפרסום." },
  { family: "foreign_primary", publisher: "Example Court", kind: "foreign_primary",
    title: "Example Appellant v Example Respondent", header: "Example Court\n[2025] UKSC 25\nJudgment", end: "The appeal is dismissed." },
] as const;
const extraBody = (item: typeof extra[number]) => [
  item.title, item.header, ...Array.from({ length: 12 }, (_, i) =>
    (i + 1) + ". This is a synthetic document used to check the complete acquisition and subsequent retrieval of public legal materials."),
  "UniqueSearchMarker", item.end,
].join("\n");
const markup = (text: string) => {
  const [title, ...lines] = text.split("\n");
  return '<html><head><title>Page</title></head><body><nav>Page navigation</nav><article><h1>' +
    title + "</h1>" + lines.map(line => "<p>" + line + "</p>").join("") + "</article></body></html>";
};
const exampleUrl = "https://legal.example.org/published/42";
const newGrants = extra.map(e => e.family).join(",");
type Publication = { _family: string; _url: string; _title: string; _case_number: string | null; _body: string;
  _body_sha: string; _pdf_sha: string | null; _pages: number | null; _fetched_at: string; _permission_id?: string };

const read: FetchOutput = {
  source_id: "S1", ok: true, is_actual_document: true, acquisition_transport: "http",
  title: "private query", windows: ["private snippet"],
};
const families = "knesset_lsr,supreme_judgments";
type Row = NonNullable<ReturnType<typeof designBPublicRead>>;
async function row(url = lawUrl, text = law) {
  const value = designBPublicRead(await source(url, text), read, families);
  expect(value).not.toBeNull();
  return value!;
}

describe("Design B public copy boundary", () => {
  it("persists only body-grounded titles, identifiers and origin, never discovery metadata", async () => {
    expect(await row()).toMatchObject({ _title: "חוק בדיקת מקורות, התשס״א–2001", _case_number: null });
    expect(await row(caseUrl, judgment)).toMatchObject({ _title: 'ע"א 8452/19', _case_number: "8452/19" });
    expect(JSON.stringify(await row())).not.toContain("private");
    const s = await source();
    expect(designBPublicRead(s, read, "")).toBeNull();
    expect(designBPublicRead(s, read, "supreme_judgments")).toBeNull();
    expect(designBPublicRead(s, read, "*")).toBeNull();
  });

  it("rejects uploads, partial pages, corrupt text, URL substitutions and re-reads", async () => {
    const s = await source();
    for (const patch of [
      { origin: "user_document" }, { user_document: {} }, { origin: "local_corpus" },
      { fetch_status: "error" }, { extraction_status: "low_quality" }, { is_actual_document: false },
    ]) expect(designBPublicRead({ ...s, ...patch } as typeof s, read, families)).toBeNull();
    for (const patch of [
      { total_pages: 2 }, { last_page_complete: false }, { pages_extracted: 0 }, { stop_reason: "deadline_reached" },
      { document_url: lawUrl + "?private" }, { pages: [{ page: 1, status: "empty" }] },
    ]) expect(designBPublicRead({ ...s, pdf_extraction: { ...s.pdf_extraction, ...patch } } as typeof s, read, families)).toBeNull();
    for (const patch of [
      { acquisition_transport: "local_corpus" }, { source_id: "S2" }, { authority_identity_corroborated: false },
      { already_read: true }, { repository_pdf_followed: true }, { expected_identity_conflict: "mismatch" },
      { expected_authority_key: "statute:חוק אחר" }, { expected_authority_key: "case:8452/19" },
    ] as const) expect(designBPublicRead(s, { ...read, ...patch }, families)).toBeNull();
  });

  it("declines unofficial or tracking links, commentary, restricted and ambiguous decisions", async () => {
    for (const url of [lawUrl + "?access=secret", lawUrl.replace(".gov.il", ".gov.il.evil.com"),
      lawUrl.replace("/law/", "/Committees/"), lawUrl.replace("https", "http"), caseUrl + "&extra=1",
      caseUrl.replace("19084520.F15", "personal-note"), caseUrl.replace("HebrewVerdicts", "secret")]) {
      const s = await source(url, url.includes("court.gov") ? judgment : law);
      expect(designBPublicRead(s, read, families)).toBeNull();
    }
    const j = await source(caseUrl, judgment);
    expect(designBPublicRead(j, { ...read, expected_authority_key: "case:1111/12" }, families)).toBeNull();
    for (const body of ["תקציר פסק הדין\n" + law, judgment + "\nאיסור פרסום", judgment.replace("8452/19", '8452/19\nע"א 1111/12')]) {
      expect(designBPublicRead(await source(caseUrl, body), read, families)).toBeNull();
    }
    expect(designBPublicRead(await source(lawUrl, judgment), read, families)).toBeNull();
  });

  it("schedules a single bounded background write; failure is isolated and logs no payload", async () => {
    const rpc = vi.fn().mockRejectedValue(new Error("private database error"));
    const tasks: Promise<unknown>[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = enqueueDesignBIngest({ rpc } as unknown as SupabaseClient, await source(), read,
        { grants: families, waitUntil: p => tasks.push(p) });
      expect(result).toBeUndefined();
      expect(tasks).toHaveLength(1);
      await Promise.all(tasks);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledWith("design_b_store_public_read", expect.objectContaining({ _url: lawUrl }));
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    } finally { warn.mockRestore(); }
  });
});

describe("Design B using isolated local PostgreSQL and existing text retrieval", () => {
  let db: PGlite;
  const file = (path: string) => readFileSync(path, "utf8");
  beforeAll(async () => {
    db = new PGlite();
    // Use existing corpus definitions (replace unused pgvector field only)
    // plus the real search RPC and migration. No production credentials.
    const tables = file("supabase/migrations/20260407203156_65a18dee-921a-4292-9bd7-ad14749b5831.sql")
      .split("-- Create legal_documents table")[1].split("-- RLS policies")[0]
      .split("extensions.vector(768)").join("text");
    await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;" + tables);
    await db.exec(file("supabase/migrations/20260408101801_7360bdd4-5266-4279-866a-72b187957966.sql"));
    await db.exec(file("supabase/migrations/20260908230657_cd7649b4-6c7d-4b8e-bb16-63aaed32528b.sql"));
    await db.exec("GRANT SELECT, INSERT, UPDATE ON public.legal_documents, public.legal_document_chunks TO service_role");
    await db.exec(file("drizzle/migrations/0022_design_b_public_read.sql"));
  }, 45000);
  beforeEach(async () => { await db.exec("BEGIN; SET LOCAL ROLE service_role"); });
  afterEach(async () => { await db.exec("ROLLBACK"); });
  afterAll(async () => { await db?.close(); });

  async function persist(x: Publication) {
    return (await db.query<{id:string}>("SELECT public.design_b_store_public_read($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS id",
      [x._family, x._url, x._title, x._case_number, x._body, x._body_sha, x._pdf_sha, x._pages, x._fetched_at, x._permission_id ?? null])).rows[0].id;
  }

  async function approval(item: typeof extra[number]) {
    await db.exec("RESET ROLE");
    const rights = item.family === "academic_articles" ? "cc-by-4.0" : "licensed";
    const record = (await db.query<{id:string}>(`INSERT INTO design_b_reuse_permissions
      (family,host,path_scope,publisher,rights,rights_reference,reviewed_at,expires_at)
      VALUES ($1,'legal.example.org','/published/',$2,$3,'https://legal.example.org/license',
        now()-interval '1 day',now()+interval '1 day') RETURNING *`, [item.family,item.publisher,rights])).rows[0];
    await db.exec("SET LOCAL ROLE service_role");
    const rpc = vi.fn(async (_name: string, payload: Publication) => ({ data: await persist(payload), error: null }));
    const query = { select: () => query, eq: () => query, gt: () => query, limit: () => query,
      abortSignal: async () => ({ data: (await db.query("SELECT * FROM design_b_reuse_permissions")).rows }) };
    const from = vi.fn(() => query);
    const admin = { from, rpc } as unknown as SupabaseClient;
    const tasks: Promise<unknown>[] = [];
    const save = (s: Awaited<ReturnType<typeof source>>, out: FetchOutput, html?: string) =>
      enqueueDesignBIngest(admin, s, out, { html, grants: newGrants, waitUntil: p => tasks.push(p) });
    return { admin, rpc, from, tasks, save, record };
  }

  it.each(extra)("stores only the verified HTML work and makes $family discoverable", async item => {
    const { rpc, tasks, save, record } = await approval(item);
    const text = extraBody(item);
    const network = vi.fn(async () => new Response(markup(text), { headers: { "Content-Type": "text/html; charset=utf-8" } }));
    vi.stubGlobal("fetch", network);
    try {
      const store = new EvidenceStore();
      const out = await runFetch(store, new Map(), { url: exampleUrl }, undefined, { designB: true, onPublicRead: save });
      expect(out.ok).toBe(true);
      await Promise.all(tasks);
      expect(network).toHaveBeenCalledOnce();
      expect(rpc).toHaveBeenCalledExactlyOnceWith("design_b_store_public_read", expect.objectContaining({
        _permission_id: record.id, _family: item.family, _body: text, _title: item.title, _pages: null, _pdf_sha: null,
      }));
      const { rows } = await db.query("SELECT content,source_url,source_type,pdf_url,metadata FROM legal_documents");
      expect(rows).toMatchObject([{ content: text, source_url: exampleUrl, source_type: item.kind, pdf_url: null,
        metadata: { permission_id: record.id, publisher: item.publisher, format: "html", temporal_validity: "unknown" } }]);
      expect(JSON.stringify(rows)).not.toContain("navigation");
      expect(JSON.stringify(rows)).not.toContain("legal.example.org/license");
      const hits = await db.query("SELECT source_type FROM search_legal_chunks_text('UniqueSearchMarker',8)");
      expect(hits.rows).toEqual([{ source_type: item.kind }]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("stores a complete licensed PDF, rejects unavailable permissions, and rechecks the grant in SQL", async () => {
    const { save, tasks, rpc, record } = await approval(extra[1]);
    const src = await source(exampleUrl, extraBody(extra[1]));
    save({ ...src, origin: "perplexity:academic" }, read);
    await Promise.all(tasks);
    expect(rpc).toHaveBeenCalledOnce();
    const payload = rpc.mock.calls[0][1];
    expect(payload).toMatchObject({ _permission_id: record.id, _family: "academic_articles", _pages: 1 });
    expect((await db.query("SELECT pdf_url,metadata->>'format' AS format FROM legal_documents")).rows)
      .toEqual([{ pdf_url: exampleUrl, format: "pdf" }]);
    for (const patch of [{ _permission_id: undefined }, { _url: exampleUrl.replace("published", "published-other") },
      { _family: "official_guidance" }, { _url: exampleUrl + "?session=abc" }]) {
      await db.exec("SAVEPOINT wrong");
      await expect(persist({ ...payload, ...patch })).rejects.toBeTruthy();
      await db.exec("ROLLBACK TO wrong");
    }
    await db.exec("RESET ROLE; UPDATE design_b_reuse_permissions SET expires_at = now() - interval '1 second'; SET LOCAL ROLE service_role");
    save(src, read);
    await Promise.all(tasks);
    expect(rpc).toHaveBeenCalledOnce();
    await expect(persist(payload)).rejects.toMatchObject({ code: "42501" });
  });

  it("declines a newly ambiguous approval both in the background and at database write time", async () => {
    const { save, tasks, rpc } = await approval(extra[1]);
    const src = await source(exampleUrl, extraBody(extra[1]));
    save(src, read);
    await Promise.all(tasks);
    expect(rpc).toHaveBeenCalledOnce();
    const payload = rpc.mock.calls[0][1];
    await db.exec(`RESET ROLE;
      INSERT INTO design_b_reuse_permissions
        (family,host,path_scope,publisher,rights,rights_reference,reviewed_at,expires_at)
      SELECT family,host,'/published/42',publisher,rights,rights_reference,reviewed_at,expires_at
      FROM design_b_reuse_permissions;
      SET LOCAL ROLE service_role`);
    save(src, read);
    await Promise.all(tasks);
    expect(rpc).toHaveBeenCalledOnce();
    await expect(persist(payload)).rejects.toMatchObject({ code: "42501" });
  });

  it("rejects unscoped locations, mismatched identities, incomplete PDFs and conflicting use terms before writing", async () => {
    const { save, tasks, rpc, admin, from } = await approval(extra[1]);
    const text = extraBody(extra[1]);
    const src = await source(exampleUrl, text);
    enqueueDesignBIngest(admin, src, read, { grants: "", waitUntil: p => tasks.push(p) });
    for (const url of ["http://legal.example.org/published/42", exampleUrl + "?token=abc", exampleUrl + "#secret",
      exampleUrl.replace("legal.", "user@legal."), exampleUrl.replace("42", "%2e%2e/secret"), exampleUrl.replace("42", "private/123")]) {
      save(await source(url, text), read);
    }
    save({ ...src, pdf_extraction: { ...src.pdf_extraction!, last_page_complete: false } }, read);
    await Promise.all(tasks);
    expect(from).not.toHaveBeenCalled();
    for (const url of [exampleUrl.replace("published", "published-nearby"), exampleUrl.replace(".org", ".org.other.com")]) {
      save(await source(url, text), read);
    }
    for (const bad of [text.replace("License: CC BY 4.0", "CC BY-NC 4.0"), text + "\nCC BY-ND 4.0",
      text.replace("License: CC BY 4.0", "") + "\nLicense: CC BY 4.0", text.replace("Example Law Journal", "Example Other Journal"),
      text.replace("10.1234/article.1", "invalid"), text.replace("References", "unfinished"),
      text + "\nאיסור\nפרסום", text + "\nAll rights\nreserved", text + "\nתעודת זהות 123456789"]) {
      save(await source(exampleUrl, bad), read);
    }
    save(src, { ...read, expected_authority_key: "case:1234/15" });
    await Promise.all(tasks);
    expect(from).toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect((await db.query("SELECT id FROM legal_documents")).rows).toHaveLength(0);
  });

  it("rejects restricted, incomplete, ambiguous or dynamic HTML without removing the agent's live read", async () => {
    const { save, tasks, rpc, from } = await approval(extra[2]);
    const doc = markup(extraBody(extra[2]));
    const invalid = [doc.slice(0, -16), doc.replace("<article>", "<article hidden>"),
      doc.replace("<article>", "<article></article><article>"), doc.replace("<body>", "<body hidden class='view'>"),
      doc.replace("<body>", "<body/hidden>"), doc.replace("</body>", "</body></body>"),
      doc.replace("<p>", "<p hidden class='private'>"), doc.replace("<p>", "<p style='display:none'>"),
      doc.replace("<p>", "<p><!--private-->"), doc.replace("<p>", "<p><svg></svg>"),
      doc.replace("<p>", "<p><a rel='license' href='https://creativecommons.org/licenses/by-nc/4.0/'>terms</a>"),
      doc.replace("<p>", "<p><form><input></form>"), doc.replace("<h1>", "<h1>Other</h1><h1>"),
      doc.replace("<head>", "<head><link rel='next' href='/more'>")];
    const network = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", network);
    try {
      const run = async (body: string, headers: Record<string, string> = {}) => {
        network.mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", ...headers } }));
        const out = await runFetch(new EvidenceStore(), new Map(), { url: exampleUrl }, undefined,
          { designB: true, onPublicRead: save });
        expect(out.ok).toBe(true);
      };
      for (const html of invalid) await run(html);
      await run(doc, { "Cache-Control": "private" });
      await run(doc, { "Content-Range": "bytes 1-500/1000" });
      await run(doc, { "Content-Length": "999999" });
      await run(doc, { "Vary": "Cookie" });
      await run(doc, { "Set-Cookie": "session=private" });
      await run(doc, { "X-Robots-Tag": "noarchive" });
      await Promise.all(tasks);
      expect(from).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("checks repeated PDF publication notices before canonicalization strips page furniture", async () => {
    const text = judgment.split("\n").map((line, i) => i % 10 === 0 ? "איסור פרסום\n" + line : line).join("\n");
    const capture = vi.fn();
    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("%PDF-synthetic bytes", { headers: { "Content-Type": "application/pdf" } })));
    const parse = vi.spyOn(pdf, "extractPdfPagesBounded").mockResolvedValue({
      text, total_pages: 1, pages: [{ page: 1, status: "read", start: 0, end: text.length }],
      first_page_extracted: 1, last_page_extracted: 1, pages_attempted: 1, pages_extracted: 1,
      latency_ms: 0, chars_extracted: text.length, stopped_reason: "document_end",
    });
    try {
      const store = new EvidenceStore();
      const out = await runFetch(store, new Map(), { url: caseUrl }, undefined, { designB: true, onPublicRead: capture });
      expect(out, out.error).toMatchObject({ ok: true });
      expect(store.get(out.source_id!)?.extracted_text).toContain("הערעור נדחה");
      expect(store.get(out.source_id!)?.extracted_text).not.toContain("איסור פרסום");
      expect(capture).not.toHaveBeenCalled();
    } finally { parse.mockRestore(); vi.unstubAllGlobals(); }
  });

  it("never permits grant creation by runtime callers or exposes the grant registry to clients", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      expect((await db.query("SELECT has_table_privilege($1,'design_b_reuse_permissions','SELECT') AS read, has_table_privilege($1,'design_b_reuse_permissions','INSERT, UPDATE, DELETE') AS write", [role])).rows)
        .toEqual([{ read: role === "service_role", write: false }]);
    }
  });

  it.each([
    { raw: lawUrl.replace("/law/", "//law/"), url: lawUrl, text: law, expected_identity: { statute: "חוק בדיקת מקורות" } },
    { raw: caseUrl, url: caseUrl, text: judgment, expected_identity: { docket: 'ע"א 8452/19' } },
  ])("takes a real fetch through background storage and local retrieval of $url", async ({ raw, url, text, expected_identity }) => {
    const fetch = vi.fn(async () => new Response("%PDF-synthetic bytes", { headers: { "Content-Type": "application/pdf" } }));
    vi.stubGlobal("Deno", { env: { get: (name: string) => name === "V2_DESIGN_B_REUSE" ? families : undefined } });
    vi.stubGlobal("fetch", fetch);
    const parse = vi.spyOn(pdf, "extractPdfPagesBounded").mockResolvedValue({
      text, total_pages: 1, pages: [{ page: 1, status: "read", start: 0, end: text.length }],
      first_page_extracted: 1, last_page_extracted: 1, pages_attempted: 1, pages_extracted: 1,
      latency_ms: 0, chars_extracted: text.length, stopped_reason: "document_end",
    });
    const tasks: Promise<unknown>[] = [];
    const rpc = vi.fn(async (_name: string, payload: Row) => ({ data: await persist(payload), error: null }));
    const admin = { rpc } as unknown as SupabaseClient;
    const store = new EvidenceStore();
    try {
      const discovered = new Map([["R1", { result_id: "R1", origin: "perplexity:official", url: raw,
        title: "private discovery label", snippet: "private snippet", expected_identity }]]);
      const first = await runFetch(store, discovered, { result_id: "R1" }, undefined, {
        designB: true,
        onPublicRead: (s, out) => enqueueDesignBIngest(admin, s, out, {
          waitUntil: p => tasks.push(p),
        }),
      });
      expect(first, first.error).toMatchObject({ ok: true, acquisition_transport: "http", authority_identity_corroborated: true });
      expect(store.get(first.source_id!)?.pdf_extraction?.document_url).toBe(url);
      await Promise.all(tasks);
      expect(rpc).toHaveBeenCalledExactlyOnceWith("design_b_store_public_read", expect.objectContaining({ _url: url, _body: text }));
      const { rows } = await db.query("SELECT source_url,content FROM public.legal_documents");
      expect(rows).toEqual([{ source_url: url, content: text }]);
      // A separate question starts with an empty evidence store. The fake
      // PostgREST adapter forwards reads to the actual local tables + text RPC.
      const local = {
        rpc: async (name: string, { search_query, match_count }: { search_query: string; match_count: number }) => {
          expect(name).toBe("search_legal_chunks_text");
          return { data: (await db.query("SELECT * FROM public.search_legal_chunks_text($1,$2)", [search_query, match_count])).rows };
        },
        from: () => ({ select: () => ({ eq: (_key: string, id: string) => ({
          maybeSingle: async () => ({ data: (await db.query("SELECT * FROM public.legal_documents WHERE id = $1", [id])).rows[0] }),
        }) }) }),
      } as unknown as SupabaseClient;
      const second = new EvidenceStore();
      const query = url === lawUrl ? "שומרהסף" : "הערעור";
      const found = await runSearch(local, { query, scope: "corpus" }, { designB: true, corpusOnly: true });
      const candidate = found.results[0];
      expect(candidate?.local_body_sha256).toBe(store.get(first.source_id!)!.sha256);
      expect(second.readable()).toHaveLength(0);
      const localRead = await runFetch(second, new Map([[candidate.result_id, candidate]]), {
        result_id: candidate.result_id, passages: [{position: "start"}, {position: "end"}],
      }, undefined, { designB: true, corpusOnly: true, admin: local });
      expect(localRead).toMatchObject({ ok: true, acquisition_transport: "local_corpus" });
      expect(localRead.exact_source_text?.some(q => q.text.includes(query))).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
      expect(parse).toHaveBeenCalledOnce();
    } finally {
      parse.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("stores fresh HTTP editions after local and explicit reads at the same URL, never a cache hit", async () => {
    const initial = await row();
    const id = await persist(initial);
    const tasks: Promise<unknown>[] = [];
    const rpc = vi.fn(async (_name: string, payload: Row) => ({ data: await persist(payload), error: null }));
    const admin = {
      rpc,
      from: () => ({ select: () => ({ eq: () => ({
        maybeSingle: async () => ({ data: (await db.query("SELECT * FROM public.legal_documents WHERE id=$1", [id])).rows[0] }),
      }) }) }),
    } as unknown as SupabaseClient;
    const options = {
      designB: true, admin,
      onPublicRead: (s: Awaited<ReturnType<typeof source>>, out: FetchOutput) =>
        enqueueDesignBIngest(admin, s, out, { grants: families, waitUntil: p => tasks.push(p) }),
    };
    const store = new EvidenceStore();
    const candidate = { result_id: "R1", origin: "corpus", url: lawUrl, title: initial._title,
      local_document_id: id, local_body_sha256: initial._body_sha };
    const versions = [law, law + " תיקון ראשון.", law + " תיקון שני."];
    let index = 0;
    const http = vi.fn(async () => new Response("%PDF-" + ++index, { headers: { "Content-Type": "application/pdf" } }));
    vi.stubGlobal("fetch", http);
    const parse = vi.spyOn(pdf, "extractPdfPagesBounded").mockImplementation(async (): ReturnType<typeof pdf.extractPdfPagesBounded> => {
      const text = versions[index];
      return {
        text, total_pages: 1, pages: [{ page: 1, status: "read", start: 0, end: text.length }],
        first_page_extracted: 1, last_page_extracted: 1, pages_attempted: 1, pages_extracted: 1,
        latency_ms: 0, chars_extracted: text.length, stopped_reason: "document_end",
      };
    });
    try {
      const local = await runFetch(store, new Map([["R1", candidate]]), { result_id: "R1" }, undefined, options);
      expect(local.acquisition_transport).toBe("local_corpus");
      expect(tasks).toHaveLength(0);
      const fresh = await runFetch(store, new Map(), { url: lawUrl }, undefined, options);
      expect(fresh.acquisition_transport).toBe("http");
      expect(tasks).toHaveLength(1);
      const cached = await runFetch(store, new Map(), { url: lawUrl }, undefined, options);
      expect(cached.already_read).toBe(true);
      expect(tasks).toHaveLength(1);
      const refreshed = await runFetch(store, new Map(), { url: lawUrl, refetch_reason: "עדכון" }, undefined, options);
      expect(refreshed.acquisition_transport).toBe("http");
      expect(tasks).toHaveLength(2);
      await Promise.all(tasks);
      expect(http).toHaveBeenCalledTimes(2);
      expect(rpc).toHaveBeenCalledTimes(2);
      expect([local, fresh, refreshed].map(r => store.get(r.source_id!)?.extracted_text)).toEqual(versions);
      const { rows } = await db.query<{ content: string }>("SELECT content FROM public.legal_documents");
      expect(rows.map(r => r.content).sort()).toEqual(versions.slice().sort());
    } finally {
      parse.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("deduplicates repeats, versions changed bodies and makes the final chunk searchable", async () => {
    const x = await row();
    const id = await persist(x);
    const old = new Date(Date.parse(x._fetched_at) - 15000).toISOString();
    expect(await persist({ ...x, _fetched_at: old })).toBe(id);
    expect(await persist({ ...x, _url: lawUrl.replace("123456", "123457") })).toBe(id);
    const chunks = (await db.query<{content:string}>("SELECT content FROM legal_document_chunks ORDER BY chunk_index")).rows;
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map(({ content }, i) => i === 0 ? content : content.slice(160)).join("")).toBe(law);
    const hits = await db.query("SELECT document_id FROM search_legal_chunks_text('שומרהסף',8)");
    expect(hits.rows).toEqual([{ document_id: id }]);
    const second = await persist(await row(lawUrl, law + " שינוי מהותי."));
    expect(second).not.toBe(id);
    const doc = (await db.query<{metadata:Record<string,string>;content:string}>(
      "SELECT content,metadata FROM legal_documents WHERE id=$1", [id])).rows[0];
    expect(doc.content).toBe(law);
    expect(doc.metadata).toMatchObject({ body_sha256: x._body_sha, temporal_validity: "unknown", design_b: true });
    expect(Date.parse(doc.metadata.fetched_at)).toBe(Date.parse(x._fetched_at));
    expect(await persist(await row(caseUrl, judgment))).toBeTruthy();
    expect((await db.query("SELECT case_number FROM legal_documents WHERE source_type='caselaw'")).rows)
      .toEqual([{ case_number: "8452/19" }]);
  });

  it("denies anonymous and signed-in callers even if a later grant is too broad", async () => {
    for (const role of ["anon", "authenticated"]) {
      const grant = await db.query("SELECT has_function_privilege($1,oid,'EXECUTE') AS ok FROM pg_proc WHERE proname='design_b_store_public_read'", [role]);
      expect(grant.rows).toEqual([{ ok: false }]);
      await db.exec("SAVEPOINT client; RESET ROLE; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO " + role + "; SET LOCAL ROLE " + role);
      await expect(persist(await row())).rejects.toMatchObject({ code: "42501" });
      await db.exec("ROLLBACK TO client");
    }
  });

  it("rejects corrupted transport and rolls back the document when chunk insertion fails", async () => {
    const x = await row();
    await db.exec("SAVEPOINT invalid");
    await expect(persist({ ...x, _body_sha: "0".repeat(64) })).rejects.toMatchObject({ code: "22023" });
    await db.exec("ROLLBACK TO invalid; RESET ROLE; ALTER TABLE legal_document_chunks ADD CHECK (chunk_index < 1); SET LOCAL ROLE service_role; SAVEPOINT insert_read");
    await expect(persist(x)).rejects.toMatchObject({ code: "23514" });
    await db.exec("ROLLBACK TO insert_read");
    expect((await db.query("SELECT id FROM legal_documents")).rows).toHaveLength(0);
    expect((await db.query("SELECT id FROM legal_document_chunks")).rows).toHaveLength(0);
  });
});

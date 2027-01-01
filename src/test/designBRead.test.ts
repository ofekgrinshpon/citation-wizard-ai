// @vitest-environment node
/** Local fixtures, with every HTTP response supplied in memory. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchResult } from "../../supabase/functions/legal-research-v2/types";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { sha256Hex } from "../../supabase/functions/legal-research-v2/shared/primitives";
import { FETCH_LIMITS, runFetch, type FetchInput, type FetchOutput } from "../../supabase/functions/legal-research-v2/tools/fetch";
import { boundedBody } from "../../supabase/functions/legal-research-v2/tools/designBRead";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger";

const court = [
  "בבית המשפט העליון", "ע״א 7890/24", "המערערת: חברה לדוגמה", "נגד", "המשיבה: חברה אחרת",
  "פסק דין", "השופט א' לוי:", "טענות הצדדים",
  "1. המערערת טענה כי הקביעה של בית המשפט הקודם שגויה מאחר שחסרה ראיה מסוימת.",
  "דיון והכרעה", "2. לאחר שעיינתי בחומר הראיות ובעדות העד אני דוחה את הטענה לפי נסיבות המקרה.",
  "השופטת תמר כהן (בדעת מיעוט):", "דיון והכרעה",
  "2. לדעתי המשיבה לא הרימה את הנטל ואני סבורה שיש לקבל את הערעור בעניין זה.",
  "סוף דבר", "הוחלט כאמור בפסק דינו של השופט לוי לדחות את הערעור. ניתן היום.",
].join("\n");
const law = [
  "חוק ההדגמה", "במבוא יש אזכור של סעיף 40 בלבד. ".repeat(8),
  "14א. הוראה לפני הסעיף המבוקש. ".repeat(10),
  "14. (א) מדובר בנוסח לדוגמה שאינו משקף כל חוק קיים ונכתב לצורך בדיקה נקודתית.",
  "(ב) הטקסט של הסעיף הקטן מופיע רק כאן לצורך בדיקה מקומית.",
  "15. (ג) אין לייחס פסקה זו לסעיף הקודם. ".repeat(15),
].join("\n");
const url = "https://archive.example.org/public/42";
const id = "10000000-0000-4000-8000-000000000001";
function local(content: string, pin?: string) {
  const row = { id, source_url: url, title: "דוגמה", content };
  const db = { from: () => db, select: () => db, eq: () => db,
    maybeSingle: async () => ({ data: row, error: null }) };
  const result: SearchResult = {
    result_id: "R1", title: row.title, origin: "corpus", candidate_kind: "local_document", url,
    local_document_id: id, local_body_sha256: pin,
  };
  return { row, map: new Map([["R1", result]]), opts: { admin: db as never, designB: true } };
}

function assertLiteral(store: EvidenceStore, out: FetchOutput) {
  const source = store.get(out.source_id!)!;
  expect(out.body_sha256).toBe(source.sha256);
  expect(JSON.stringify(out).length).toBeLessThanOrEqual(FETCH_LIMITS.MAX_RESPONSE_CHARS);
  for (const read of out.passage_reads!) {
    if (read.status !== "found") {
      expect(read.quote_id).toBeUndefined();
      continue;
    }
    const q = out.exact_source_text!.find(row => row.quote_id === read.quote_id)!;
    expect(store.quote(q.quote_id)).toMatchObject({ source_id: source.source_id, text: q.text });
    expect(source.extracted_text.slice(read.start, read.end)).toEqual(q.text);
  }
}

function fakeHttp(text: string, status = 200, redirected = false) {
  const fetch = vi.fn(async () => {
    const res = new Response(text, { status, headers: { "content-type": "text/plain;charset=utf-8" } });
    Object.defineProperty(res, "url", { value: url });
    Object.defineProperty(res, "redirected", { value: redirected });
    return res;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => vi.unstubAllGlobals());

describe("B • navigation inside a public source", () => {
  it("delivers only the requested actual passages and keeps distinct opinions separate", async () => {
    const store = new EvidenceStore(), { opts, map } = local(court);
    const out = await runFetch(store, map, { result_id: "R1", passages: [
      { locator: "טענות הצדדים" }, { locator: "פסקה 2 (השופטת תמר כהן)" }, { locator: "סוף דבר" },
    ] }, new AcquisitionLedger(), opts);
    expect(out.ok).toBe(true);
    expect(out.temporal_validity).toBe("unverified");
    expect(out.exact_source_text?.map(x => x.role)).toEqual(["argument", "reasoning", "order"]);
    expect(out.exact_source_text?.[1]).toMatchObject({ dissent: true, locator: "פסקה 2 (השופטת תמר כהן)" });
    expect(out.passage_reads!.map(x => x.status)).toEqual(["found", "found", "found"]);
    expect(store.servedQuotes()).toHaveLength(3);
    expect(out.text_head).toBeUndefined();
    assertLiteral(store, out);
    const resumed = EvidenceStore.fromJSON(structuredClone(store.toJSON()));
    const reread = await runFetch(resumed, new Map(), { source_id: out.source_id,
      passages: [{ locator: "פסקה 2" }, { locator: "פסקה 99" }, { query: "לא הרימה" }],
    }, undefined, { designB: true });
    expect(reread.passage_reads!.map(x => x.status)).toEqual(["ambiguous", "not_found", "found"]);
    expect(reread.new_quote_count).toBe(0);
    assertLiteral(resumed, reread);
  });

  it("requires a statute heading and confines subsection markers to it", async () => {
    const store = new EvidenceStore(), { opts, map } = local(law);
    const out = await runFetch(store, map, { result_id: "R1", passages: [
      { locator: "סעיף 14(ב)" }, { locator: "סעיף 14(ג)" }, { locator: "סעיף 40" },
    ] }, undefined, opts);
    expect(out.passage_reads!.map(x => x.status)).toEqual(["found", "not_found", "not_found"]);
    expect(out.exact_source_text?.[0].text).toContain("(ב) הטקסט");
    expect(store.servedQuotes()).toHaveLength(1);
    assertLiteral(store, out);
  });

  it("reaches past the D6 cap, preserves the ordered last hit and respects cumulative bounds on resume", async () => {
    const text = "הוחלט בבקשה מוקדמת.\n" + "הוראה נוספת מופיעה במקום זה. ".repeat(11000) + "\nהוחלט בערעור הנוכחי. הטקסט נחתם כאן.";
    const { opts, map } = local(text);
    const store = new EvidenceStore();
    const out = await runFetch(store, map, { result_id: "R1", passages: [
      { position: "start" }, { query: "הוחלט", occurrence: "last" }, { position: "end" },
    ] }, undefined, { ...opts, corpusOnly: true });
    expect(out.passage_reads?.[1].matches).toBe(2);
    expect(out.passage_reads?.[1].start).toBeGreaterThan(200_000);
    expect(out.exact_source_text?.slice(-1)[0]?.text).toContain("בערעור הנוכחי");
    assertLiteral(store, out);
    const restored = EvidenceStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    const repeated = await runFetch(restored, map, { result_id: "R1", passages: [{ position: "end" }] }, undefined, opts);
    expect(repeated.already_read).toBe(true);
    expect(repeated.new_quote_count).toBe(0);
    assertLiteral(restored, repeated);
    expect(boundedBody(restored, "x".repeat(2_000_000), 200_000).length + restored.get(out.source_id!)!.text_length).toBe(2_200_000);
    const d6 = await runFetch(new EvidenceStore(), map, { result_id: "R1" }, undefined, { ...opts, designB: false });
    expect(d6.text_length).toBeLessThanOrEqual(200_000);
    expect(d6.body_scope).toBeUndefined();
  });

  it("rejects a changed public URL and never reintroduces a hidden unsafe locator", async () => {
    const { map, opts, row } = local(law);
    const store = new EvidenceStore(), network = fakeHttp(court);
    row.source_url = "https://archive.example.org/public/43";
    const changed = await runFetch(store, map, { result_id: "R1" }, undefined, opts);
    expect(changed.error).toBe("local_revision_mismatch");
    expect(store.all()).toHaveLength(0);
    delete map.get("R1")!.url;
    row.source_url = "https://user:secret@archive.example.org/private";
    const localOnly = await runFetch(store, map, { result_id: "R1" }, undefined, opts);
    expect(localOnly.ok).toBe(true);
    expect(store.get(localOnly.source_id!)!.url).toBeFalsy();
    expect(JSON.stringify(store.toJSON())).not.toContain("secret");
    expect(network).not.toHaveBeenCalled();
  });

  it("does not retain hidden quote handles when a long ordinary read is trimmed", async () => {
    const find = ["אבגד", "הוזח", "טיכל"];
    const { map, opts, row } = local(find.map(word =>
      "נוסח מקדים לחיפוש ".repeat(70) + word + " וזאת לשם בדיקת אורך ".repeat(70)).join("\n"));
    row.title = "כותרת ארוכה ".repeat(120);
    const store = new EvidenceStore();
    const out = await runFetch(store, map, { result_id: "R1", find }, undefined, opts);
    expect(out.ok).toBe(true);
    const shown = out.exact_source_text ?? [];
    expect(shown.length).toBeGreaterThan(0);
    expect(store.quoteRevision).toBeGreaterThan(shown.length);
    expect(out.new_quote_count).toEqual(shown.length);
    const restored = EvidenceStore.fromJSON(structuredClone(store.toJSON()));
    expect(restored.servedQuotes().map(q => q.quote_id)).toEqual(shown.map(q => q.quote_id));
    expect(restored.quote("S1-q3")).toBeNull();
  });

  it("pins separate versions under a shared URL, reports changed candidates and allows explicit live reads", async () => {
    const store = new EvidenceStore(), { opts, map, row } = local(law, await sha256Hex(law));
    const request = { result_id: "R1", passages: [{ locator: "14" }] };
    const http = fakeHttp(court);
    const old = await runFetch(store, map, request, undefined, opts);
    row.content = law.replace("בנוסח", "בתיקון");
    const stale = await runFetch(store, map, request, undefined, opts);
    expect(stale.error).toBe("local_revision_mismatch");
    map.get("R1")!.local_body_sha256 = await sha256Hex(row.content);
    const current = await runFetch(store, map, request, undefined, opts);
    expect(current.source_id).not.toEqual(old.source_id);
    expect(current.body_sha256).not.toEqual(old.body_sha256);
    expect(http).not.toHaveBeenCalled();
    const live = await runFetch(store, new Map(), { url, passages: [{ locator: "פסקה 1" }] }, undefined, opts);
    expect(http).toHaveBeenCalledOnce();
    expect(live.acquisition_transport).toBe("http");
    expect(live.source_id).not.toEqual(current.source_id);
    for (const out of [old, current, live]) assertLiteral(store, out);
  });

  it("never substitutes a live read on local miss, includes no evidence for a private or partial end", async () => {
    const http = fakeHttp(court);
    const { map, opts } = local("");
    const store = new EvidenceStore();
    const missing = await runFetch(store, map, { result_id: "R1" }, undefined, opts);
    expect(missing.error).toBe("local_body_empty");
    expect(http).not.toHaveBeenCalled();
    for (const origin of ["user_document", "web"]) {
      const src = await store.append({ title: "A", origin, extracted_text: court, is_actual_document: true,
        fetch_status: "ok", pdf_extraction: { last_page: 1, total_pages: 2, last_page_complete: true } });
      const res = await runFetch(store, map, { source_id: src.source_id,
        passages: [{ position: "end" }, { query: "הוחלט", occurrence: "last" }] }, undefined, opts);
      if (origin === "user_document") expect(res.error).toBe("public_body_required");
      else expect(res.passage_reads?.map(x => x.status)).toEqual(["partial_body", "partial_body"]);
      expect(res.exact_source_text).toBeUndefined();
    }
    expect(store.servedQuotes()).toHaveLength(0);
  });

  it("keeps the oldest repeated quote resolvable when the same batch also adds a new excerpt", async () => {
    const store = new EvidenceStore();
    const text = Array.from({ length: 27 }, (_, i) => "פסקה לדוגמה " + i + ". " + "טקסט נוסף לקריאה. ".repeat(50) + "סיום פסקה " + i).join("\n");
    const src = await store.append({ title: "בדיקה", origin: "web", extracted_text: text, is_actual_document: true, fetch_status: "ok" });
    const request: FetchInput = { source_id: src.source_id, passages: [{ position: "start" }] };
    const first = await runFetch(store, new Map(), request, undefined, { designB: true });
    store.serveQuotes(src.source_id, text.split("\n").slice(1, 24));
    expect(store.servedQuotes()).toHaveLength(24);
    const next = await runFetch(store, new Map(), { source_id: src.source_id,
      passages: [{ position: "start" }, { position: "end" }] }, undefined, { designB: true });
    expect(next.passage_reads?.[0].quote_id).toBe(first.passage_reads?.[0].quote_id);
    expect(next.new_quote_count).toBe(1);
    expect(store.servedQuotes()).toHaveLength(24);
    assertLiteral(store, next);
  });

  it("preserves old evidence while honoring an explicit refresh on the same public URL", async () => {
    const store = new EvidenceStore();
    fakeHttp(law);
    const request = { url, passages: [{ locator: "14(ב)" }] };
    const original = await runFetch(store, new Map(), request, undefined, { designB: true });
    const http = fakeHttp(law.replace("הקטן", "המתוקן"));
    const changed = await runFetch(store, new Map(), { ...request, refetch_reason: "נוסח חדש" }, undefined, { designB: true });
    expect(http).toHaveBeenCalledOnce();
    expect(changed.source_id).not.toBe(original.source_id);
    expect(changed.body_sha256).not.toBe(original.body_sha256);
    expect(changed.exact_source_text?.[0].text).toContain("המתוקן");
    const resumed = EvidenceStore.fromJSON(structuredClone(store.toJSON()));
    assertLiteral(resumed, original);
    assertLiteral(resumed, changed);
  });

  it("keeps clipped local bodies marked partial after a resume, with no quote for the apparent end", async () => {
    const store = new EvidenceStore();
    const { map, opts } = local("פתיחת הטקסט. " + "פרק נוסף ובו נתונים. ".repeat(101_000) + "סוף המסמך");
    const out = await runFetch(store, map, { result_id: "R1", passages: [{ position: "start" }, { position: "end" }] }, undefined, opts);
    expect(out.body_scope).toBe("partial");
    expect(out.text_length).toBeLessThanOrEqual(2_000_000);
    expect(out.passage_reads?.map(p => p.status)).toEqual(["found", "partial_body"]);
    const restored = EvidenceStore.fromJSON(structuredClone(store.toJSON()));
    assertLiteral(restored, out);
    const again = await runFetch(restored, new Map(), { source_id: out.source_id,
      passages: [{ position: "end" }, { query: "סוף המסמך" }] }, undefined, { designB: true });
    expect(again.passage_reads?.map(p => p.status)).toEqual(["partial_body", "partial_body"]);
    expect(again.exact_source_text).toBeUndefined();
    expect(restored.servedQuotes()).toHaveLength(1);
  }, 20_000);

  it("does not mint an ambiguous handle when a requested literal is duplicated across opinions", async () => {
    const { opts, map } = local(court.replace("לדעתי המשיבה לא הרימה את הנטל ואני סבורה שיש לקבל את הערעור בעניין זה.",
      "לאחר שעיינתי בחומר הראיות ובעדות העד אני דוחה את הטענה לפי נסיבות המקרה."));
    const store = new EvidenceStore();
    const out = await runFetch(store, map, { result_id: "R1", passages: [
      { locator: "פסקה 2 (השופטת תמר כהן)" },
    ] }, undefined, opts);
    expect(out.passage_reads?.[0].status).toBe("ambiguous");
    expect(out.exact_source_text).toBeUndefined();
    expect(store.servedQuotes()).toHaveLength(0);
  });

  it("rejects invalid and mixed requests without IO and ignores attempts to activate B via tool input", async () => {
    const http = fakeHttp(law);
    for (const passages of [null, [], [{ query: "a", locator: "14" }], [{ position: "bad" }],
      [{ query: " " }], [{ locator: "9", url }], Array(4).fill({ locator: "14" })]) {
      const r = await runFetch(new EvidenceStore(), new Map(), { url, passages } as FetchInput, undefined, { designB: true });
      expect(r.error).toBe("invalid_passages");
    }
    const r = await runFetch(new EvidenceStore(), new Map(), { url, designB: true, passages: [{ locator: "14" }] } as FetchInput);
    expect(r.error).toBe("invalid_passages");
    expect(http).not.toHaveBeenCalled();
  });

  it("keeps an acquisition readable when the background consumer throws and never re-enqueues cached reads", async () => {
    const http = fakeHttp(law), store = new EvidenceStore();
    const onPublicRead = vi.fn(() => { throw Error("unavailable"); });
    const request = { url, passages: [{ locator: "14(א)" }] };
    const out = await runFetch(store, new Map(), request, undefined, { designB: true, onPublicRead });
    expect(out.ok).toBe(true);
    expect(out.passage_reads?.[0].status).toBe("found");
    assertLiteral(store, out);
    const again = await runFetch(store, new Map(), request, undefined, { designB: true, onPublicRead });
    expect(again.already_read).toBe(true);
    expect(onPublicRead).toHaveBeenCalledOnce();
    expect(http).toHaveBeenCalledOnce();
    for (const [status, redirect] of [[206, false], [200, true], [404, false]] as const) {
      fakeHttp(law, status, redirect);
      await runFetch(new EvidenceStore(), new Map(), request, undefined, { designB: true, onPublicRead });
    }
    expect(onPublicRead).toHaveBeenCalledOnce();
  });
});

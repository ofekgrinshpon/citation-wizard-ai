// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { sha256Hex } from "../../supabase/functions/legal-research-v2/shared/primitives";
import { AcquisitionLedger } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger";
import { openIndexedDocument } from "../../supabase/functions/legal-research-v2/tools/designBCorpusOpen";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";
import type { SearchResult } from "../../supabase/functions/legal-research-v2/types";

const title = "חוק ההדגמה, התשס״ז-2007";
const law = [
  title,
  "1. אלה הוראות שנוצרו לצורך בדיקה. " + "זה טקסט סינתטי בלבד. ".repeat(23),
  "14א. (א) (1) הכלל הראשון עוסק בשאלה אחת ואין ללמוד ממנו על תנאים אחרים.",
  "(2) הכלל השני כולל סייג מפורש שנועד להופיע אך ורק בקטע המבוקש. לפי סעיף 88(ג) אין כאן דוגמה נוספת.",
  "15. סעיף נוסף שאינו כלול בתוצאה. סוף ההדגמה.",
].join(" ");
const id = "11111111-1111-4111-8111-111111111111";
const url = "https://archive.example.org/official/public";
const stamp = "1".repeat(64);
const input = { result_id: "R1", passages: [{ locator: "14א(א)(2)" }] };

async function fixture(content = law) {
  const sha = await sha256Hex(content);
  const row = {
    id, stamp, title, source_url: url, content, source_type: "israeli_law",
    body_sha256: sha, ingestion_status: "complete", metadata: {}, case_number: null, citation: null,
  };
  const hit: SearchResult = {
    result_id: "R1", title, url, origin: "corpus", candidate_kind: "local_document", local_document_id: id,
    possible_source_type: row.source_type, local_body_sha256: sha, corpus_stamp: stamp,
    expected_identity: { statute: title, section: "14א(א)(2)" },
    snippet: "discovery text is not evidence",
  };
  const rpc = vi.fn(async () => ({ data: [row], error: null }));
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const from = vi.fn();
  const opts = { designB: true, admin: { from, rpc } as never, reserveHttpAttempt: vi.fn(() => true) };
  const map = new Map([[hit.result_id, hit]]);
  const store = new EvidenceStore(), ledger = new AcquisitionLedger();
  return { row, hit, rpc, network, from, opts, store, ledger, map };
}

afterEach(() => vi.unstubAllGlobals());

describe("Design B • indexed body acquisition", () => {
  it("opens the original by revision, verifies a literal nested provision and leaves validity unresolved", async () => {
    const { store, ledger, map, opts, rpc, from, network } = await fixture();
    const out = await runFetch(store, map, input, ledger, opts);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("design_b_corpus_lookup", { p_request: { kind: "read", id, stamp } });
    expect(out).toMatchObject({
      ok: true, acquisition_transport: "local_corpus", temporal_validity: "unverified", authority_binding_created: true,
    });
    const quote = out.exact_source_text?.[0];
    expect(quote?.text).toContain("הכלל השני");
    expect(law).toContain(quote!.text);
    expect(store.get(out.source_id!)?.extracted_text).not.toContain("discovery text");
    expect(JSON.stringify(out)).not.toContain(stamp);
    expect(JSON.stringify(out)).not.toContain(id);
    expect(network).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
    expect(opts.reserveHttpAttempt).not.toHaveBeenCalled();
  });

  it("rejects wrong, stale, malformed, missing or duplicate records without opening a weaker route", async () => {
    const { row, rpc, store, ledger, map, opts, network, from } = await fixture();
    const mismatches = [
      { id: "22222222-2222-4222-8222-222222222222" }, { stamp: "2".repeat(64) }, { title: "שינוי" },
      { source_url: url + "/other" }, { source_type: "caselaw" }, { body_sha256: "0".repeat(64) },
      { content: law + "שינוי" }, { ingestion_status: "pending" },
    ];
    for (const delta of mismatches) rpc.mockResolvedValueOnce({ data: [{ ...row, ...delta }], error: null });
    rpc.mockResolvedValueOnce({ data: [], error: null }).mockResolvedValueOnce({ data: [row, row], error: null })
      .mockRejectedValueOnce(new Error("missing function"));
    for (let i = 0; i < mismatches.length + 3; i++) {
      expect(await runFetch(store, map, input, ledger, opts)).toMatchObject({
        ok: false, error: "local_revision_unavailable", http_attempts: 0,
      });
    }
    expect(network).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
    expect(store.all()).toHaveLength(0);
    expect(ledger.all()).toHaveLength(0);
    expect((await runFetch(store, map, input, ledger, opts)).ok).toBe(true);
  });

  it("retains the document gate for a pinned but unusable body", async () => {
    const { store, ledger, map, opts, network } = await fixture("כותרת בלבד");
    const out = await runFetch(store, map, input, ledger, opts);
    expect(out).toMatchObject({ ok: false, error: "local_body_too_short_for_a_document" });
    expect(store.all()).toHaveLength(0);
    expect(network).not.toHaveBeenCalled();
  });

  it("requires a matching judgment caption even when the title contains the requested docket", async () => {
    const target = "ע״א 6789/23";
    for (const caption of [target, "ע״פ 6789/23", "ע״א 16789/23"]) {
      const content = ["בבית המשפט העליון", caption, "לפני כבוד השופט א׳ כהן",
        "המערערת: חברה לדוגמה", "נגד", "המשיבה: חברה אחרת", "פסק דין",
        ...Array.from({ length: 50 }, (_, i) => (i + 1) + ". לאחר עיון בטענות הצדדים מצאתי כי יש לדחות את טענת המערערת, מהטעמים שאפרט להלן."),
        "אשר על כן הערעור נדחה. ניתן היום."].join("\n");
      const { store, ledger, map, hit, row, opts } = await fixture(content);
      hit.expected_identity = { docket: target };
      hit.title = row.title = target;
      hit.possible_source_type = row.source_type = "caselaw";
      const out = await runFetch(store, map, { result_id: "R1", passages: [{ position: "end" }] }, ledger, opts);
      expect(out.ok).toBe(true);
      expect(out.authority_binding_created).toBe(caption === target);
      expect(out.authority_binding_withheld).toBe(caption !== target);
    }
  });

  it("checks a repeated original caption and independently requires the docket in the retained body", async () => {
    const target = "ע״א 6789/23";
    for (const keepNumber of [true, false]) {
      const content = ["בבית המשפט העליון", target, keepNumber ? "תיק אזרחי מספר 6789/23" : "תיק אזרחי",
        "לפני כבוד השופט א׳ כהן", "המערערת: חברה לדוגמה", "נגד", "המשיבה: חברה אחרת", "פסק דין",
        ...Array.from({ length: 50 }, (_, i) => (i % 8 ? "" : target + "\n") +
          (i + 1) + ". לאחר עיון בטענות הצדדים מצאתי כי יש לדחות את טענת המערערת, מהטעמים שאפרט להלן."),
        "אשר על כן הערעור נדחה. ניתן היום."].join("\n");
      const { store, ledger, map, hit, row, opts } = await fixture(content);
      hit.expected_identity = { docket: target };
      hit.title = row.title = target;
      hit.possible_source_type = row.source_type = "caselaw";
      const request = { result_id: "R1", passages: [{ position: "end" as const }] };
      const out = await runFetch(store, map, request, ledger, opts);
      expect(store.get(out.source_id!)?.extracted_text).not.toContain(target);
      expect(out.authority_binding_created).toBe(keepNumber);
      if (keepNumber) {
        const repeated = await runFetch(store, map, request, ledger, opts);
        expect(repeated).toMatchObject({ already_read: true, authority_identity_corroborated: true });
      }
    }
  });

  it("never uses supplied pin overrides or malformed indexed handles, including outside Design B", async () => {
    const { store, map, hit, opts, from, network, rpc } = await fixture();
    const args = { result_id: "R1", corpus_stamp: "9".repeat(64), local_body_sha256: "8".repeat(64) };
    expect((await runFetch(store, map, args, undefined, { ...opts, designB: false })).ok).toBe(false);
    for (const delta of [
      { local_document_id: undefined }, { local_document_id: "not-a-uuid" }, { corpus_stamp: "" },
      { local_body_sha256: undefined }, { origin: "web" }, { result_id: "R2" },
    ]) {
      map.set("R1", { ...hit, ...delta });
      expect((await runFetch(store, map, args, undefined, opts)).ok).toBe(false);
    }
    expect(from).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("never exposes a non-public locator", async () => {
    const { row, hit, opts, store, map } = await fixture();
    row.source_url = "https://archive.example.org/official/public?token=private-token";
    delete hit.url;
    const opened = await openIndexedDocument(opts.admin, hit);
    expect(opened?.content).toBe(law);
    expect(opened?.source_url).toBeUndefined();
    expect((await runFetch(store, map, input, undefined, opts)).ok).toBe(true);
    expect(JSON.stringify(store.toJSON())).not.toContain("private-token");
  });

  it("rechecks stamp on resume and keeps distinct catalogue revisions even when their bodies are identical", async () => {
    const { store, ledger, map, opts, row, hit } = await fixture();
    const first = await runFetch(store, map, input, ledger, opts);
    const resumed = EvidenceStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    const cached = await runFetch(resumed, map, input, ledger, opts);
    expect(cached).toMatchObject({ already_read: true, source_id: first.source_id, new_quote_count: 0 });
    row.stamp = "2".repeat(64);
    expect((await runFetch(resumed, map, input, ledger, opts)).ok).toBe(false);
    hit.corpus_stamp = row.stamp;
    hit.url = row.source_url = url + "/new";
    const second = await runFetch(resumed, map, input, ledger, opts);
    expect(second.source_id).not.toBe(first.source_id);
    expect(resumed.get(first.source_id!)?.url).toBe(url);
    expect(resumed.get(second.source_id!)?.url).toBe(url + "/new");
    expect(second.body_sha256).toBe(first.body_sha256);
  });

  it("does not let a reference, title-only year, or conflicting body confirm an authority", async () => {
    for (const content of [law.replace(title, "חוק אחר"), law.replace("2007", "1911"), law.replace(title, "חוק ההדגמה")]) {
      const { store, ledger, map, opts } = await fixture(content);
      expect(await runFetch(store, map, input, ledger, opts)).toMatchObject({
        ok: true, authority_binding_withheld: true, authority_binding_basis: "statute_title_absent_from_body",
      });
    }
    const { store, ledger, map, hit, opts } = await fixture();
    expect((await runFetch(store, map, input, ledger, opts)).authority_binding_created).toBe(true);
    hit.expected_identity!.section = "88(ג)";
    const out = await runFetch(store, map, { result_id: "R1", passages: [{ locator: "88(ג)" }] }, ledger, opts);
    expect(out).toMatchObject({
      already_read: true, authority_binding_withheld: true, authority_binding_basis: "statute_section_absent_from_body",
    });
    expect(out.exact_source_text).toBeUndefined();
  });
});

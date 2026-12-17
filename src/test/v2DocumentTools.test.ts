// @vitest-environment node
// This suite exercises server-side Blob.arrayBuffer(), absent from jsdom.

import { describe, expect, it } from "vitest";
import { assembleUserDocument, locatorForOffset, validateAttachment, V2_DOCUMENT_LIMITS } from "../../supabase/functions/_shared/userDocumentsCore";
import { extractUserDocuments } from "../../supabase/functions/_shared/userDocuments";
import type { Intake } from "../../supabase/functions/legal-research-v2/types";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { preloadExtractedDocuments } from "../../supabase/functions/legal-research-v2/evidence/userDocumentSources";
import { readUploadPdf } from "../../supabase/functions/legal-research-v2/evidence/uploadPdf";
import {
  assessDocumentCoverage, documentProgress, runDocumentTool,
} from "../../supabase/functions/legal-research-v2/evidence/documentTools";

const owned = { storage_path: "user/research/abc/contract.pdf", file_name: "חוזה.pdf", mime_type: "application/pdf" };
const pages = Array.from({ length: 30 }, (_, i) => ("סעיף ".repeat(160) + (i === 16 ? "חריג לתקופת ההודעה" : "")));
function make(rawPages = pages) {
  return assembleUserDocument({
    ...owned, id: "u1", docket_match: false, v2: true,
    remaining_global_chars: V2_DOCUMENT_LIMITS.MAX_CHARS_TOTAL, rawPages,
  });
}
async function fixture(doc = make()) {
  const store = new EvidenceStore();
  const { manifest } = await preloadExtractedDocuments(store, [doc], [], 0);
  const intake = { attachments: [owned], attachment_manifest: manifest } as Intake;
  const call = (name: string, args: Record<string, unknown> = {}) =>
    runDocumentTool(name, { source_id: "S1", ...args }, intake, store);
  return { store, intake, call };
}

describe("owned document review and resume", () => {
  it("returns the exception at page 17, without counting a snippet as a whole document", async () => {
    const { intake, call, store } = await fixture();
    const mapped = call("map_document");
    expect(mapped.total).toBe(30);
    const hit = call("find_in_document", { query: "חריג" });
    const hits = hit.hits as Array<{unit: number; quote_id: string}>;
    expect(hits[0].unit).toBe(17);
    expect(store.quote(hits[0].quote_id)?.text).toContain("חריג");
    expect(assessDocumentCoverage(intake, true).documents[0].reviewed_units).toBe(0);
    expect(assessDocumentCoverage(intake, true).complete).toBe(false);
    const first = call("read_range", { start: 1 });
    expect(JSON.stringify(first)).not.toContain(owned.storage_path);
    expect(first.next).toBeTruthy();
    const restored = EvidenceStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    const resumed = JSON.parse(JSON.stringify(intake));
    const next = first.next as {start:number;offset:number;end:number};
    expect(documentProgress(resumed)).toContain("start=" + next.start);
    const rest = runDocumentTool("read_range", { source_id: "S1", ...next }, resumed, restored);
    expect(rest.next).toBeNull();
    expect(assessDocumentCoverage(resumed, true).complete).toBe(true);
  });

  it("does not count duplicated, shifted or partial reads as complete", async () => {
    const { call, intake } = await fixture(make(["מ".repeat(19_000)]));
    call("read_range", { start: 1, offset: 500 });
    call("read_range", { start: 1, offset: 500 });
    expect(assessDocumentCoverage(intake, true).complete).toBe(false);
    const first = call("read_range", { start: 1 });
    expect(assessDocumentCoverage(intake, true).complete).toBe(false);
    call("read_range", first.next as Record<string, unknown>);
    expect(assessDocumentCoverage(intake, true).complete).toBe(true);
  });

  it("preserves a missing physical page and asks for readable text", async () => {
    const d = make(["א".repeat(500), "", "פסקה שלישית".repeat(50)]);
    const { intake, call } = await fixture(d);
    call("read_range", { start: 1 });
    expect(locatorForOffset(d, d.text.indexOf("שלישית"))).toBe("עמ' 3");
    const state = assessDocumentCoverage(intake, true);
    expect(state.complete).toBe(false);
    expect(state.documents[0].unreadable_units).toEqual([2]);
    expect(state.notice).toContain("OCR");
    expect(call("read_range", { start: 2, end: 2 }).error).toBe("no_readable_units_in_range");
    expect(call("read_range", { start: 0 }).error).toBe("invalid_range");
    expect(call("read_range", { start: 1, source_id: "S9" }).error).toBe("document_unavailable");
  });

  it("never leaks raw failure messages or treats a failed file as covered", async () => {
    const { intake } = await fixture({ ...make([]), error: "private storage details" });
    const state = assessDocumentCoverage(intake, true);
    expect(state.complete).toBe(false);
    expect(JSON.stringify(intake.attachment_manifest)).not.toContain("private storage details");
    expect(state.documents[0].error).toBe("extract_failed");
    expect(validateAttachment({ ...owned, storage_path: "user/research/../other" }, "user")).toBe("path_not_owned");
  });

  it("enforces the character limit including separators and retains the original partial text", () => {
    const d = make(["א".repeat(100_000), "ב".repeat(100_000)]);
    expect(d.total_chars).toBe(V2_DOCUMENT_LIMITS.MAX_CHARS_PER_FILE);
    expect(d.partial_units).toEqual([2]);
    expect(d.text.endsWith("ב")).toBe(true);
    expect(d.truncated).toBe(true);
  });

  it("retains DOCX segment identity beyond six chunks with no invented page number", async () => {
    const d = assembleUserDocument({
      ...owned, id: "u1", file_name: "חוזה.docx",
      mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      rawPages: pages, docket_match: false, v2: true, remaining_global_chars: V2_DOCUMENT_LIMITS.MAX_CHARS_TOTAL,
    });
    const { call, intake } = await fixture(d);
    expect(locatorForOffset(d, d.text.indexOf("חריג"))).toBe("מקטע 17");
    expect(call("read_range", {start: 17, end: 17}).unit).toBe("segment");
    expect(assessDocumentCoverage(intake, true).complete).toBe(false);
    expect(assessDocumentCoverage(intake, false).complete).toBe(true);
  });

  it("shares the remaining extraction budget with prior clarification turns", async () => {
    let downloads = 0;
    const client = { storage: { from: () => ({ download: async () => {
      downloads++;
      return { data: new Blob(["test"]), error: null };
    } }) } };
    const extraction = await extractUserDocuments(client, "user", [owned, owned], {
      v2: true, prior_chars: V2_DOCUMENT_LIMITS.MAX_CHARS_TOTAL - 650,
      extractPdfPages: async () => ({ pages, truncated: false }),
    });
    expect(downloads).toBe(1);
    expect(extraction.total_chars).toBe(650);
    expect(extraction.documents[0].truncated).toBe(true);
    expect(extraction.documents[1].error).toBe("budget_exhausted");
  });

  it("preserves a readable prefix when the PDF ceiling is reached", async () => {
    const extract = async (_: Uint8Array, opts: {startPage?: number;maxPages: number}) => ({
      text: "x".repeat(opts.maxPages), total_pages: 1000,
      pages: Array.from({ length: opts.maxPages }, (_, i) => ({
        page: (opts.startPage ?? 1) + i, start: i, end: i + 1, status: "read",
      })), stopped_reason: "page_cap_reached",
    });
    const result = await readUploadPdf(new Uint8Array(), Date.now()+10_000, extract as unknown as Parameters<typeof readUploadPdf>[2]);
    expect(result.pages.length).toBe(96);
    expect(result.total_units).toBe(1000);
    expect(result.truncated).toBe(true);
  });

  it("continues after the first 24-page pass and retains the prefix when a later pass fails", async () => {
    const calls: number[] = [];
    const extract = async (_: Uint8Array, opts: {startPage?: number}) => {
      const start = opts.startPage ?? 1;
      calls.push(start);
      if (start > 24 && calls.length === 4) throw new Error("worker unavailable");
      const chunk = pages.slice(start - 1, start - 1 + 24);
      let cursor = 0;
      const mapped = chunk.map((txt, i) => {
        const record = {page: start + i, start: cursor, end: cursor + txt.length, status: "read"};
        cursor = record.end + 2;
        return record;
      });
      return { total_pages: 30, text: chunk.join("\n\n"), pages: mapped,
        stopped_reason: start === 1 ? "page_cap_reached" : "document_end" };
    };
    const read = () => readUploadPdf(new Uint8Array(), Date.now() + 10_000, extract as unknown as Parameters<typeof readUploadPdf>[2]);
    const ok = await read();
    expect(ok.pages).toEqual(pages);
    expect(ok.truncated).toBe(false);
    const partial = await read();
    expect(partial.truncated).toBe(true);
    expect(partial.pages.length).toBe(24);
    expect(partial.total_units).toBe(30);
    expect(calls).toEqual([1, 25, 1, 25]);
  });
});

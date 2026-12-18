import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTACHMENT_LIMITS, extractUserDocuments, V2_DOCUMENT_LIMITS,
} from "../../supabase/functions/_shared/userDocuments";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { preloadUserDocuments } from "../../supabase/functions/legal-research-v2/evidence/userDocumentSources";
import * as parser from "../../supabase/functions/legal-research-v2/evidence/uploadPdf";
import type { Intake } from "../../supabase/functions/legal-research-v2/types";

const files = ["a", "b"].map(name => ({
  file_name: name + ".pdf", storage_path: "owner/research/" + name + ".pdf", mime_type: "application/pdf",
}));
const [a, b] = files;
const result = (text: string) => ({ data: new Blob([text]), error: null });
const client = (download: (path: string) => Promise<ReturnType<typeof result>>) => ({
  storage: { from: () => ({ download }) },
});
const parse = async (bytes: Uint8Array) => ({ pages: [new TextDecoder().decode(bytes)], truncated: false });
const deps = { v2: true, parallelDownloads: true, extractPdfPages: parse };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("overlapping two owned V2 downloads", () => {
  it("starts both transfers together but publishes evidence and page locators in file order", async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const download = vi.fn(async (path: string) => {
      if (path === a.storage_path) await wait;
      return result(path === a.storage_path ? "כלל" : "חריג");
    });
    const extract = vi.spyOn(parser, "readUploadPdf").mockImplementation(async bytes => ({
      ...await parse(bytes), partial_units: [], total_units: 1,
    }));
    const intake = { attachments: files, attachment_owner_id: "owner", docket_obligations: [] } as unknown as Intake;
    const store = new EvidenceStore();
    const run = preloadUserDocuments(client(download) as Parameters<typeof preloadUserDocuments>[0], intake, store);
    expect(download.mock.calls).toEqual([[a.storage_path], [b.storage_path]]);
    await Promise.resolve();
    expect(extract).not.toHaveBeenCalled();
    expect(store.all()).toEqual([]);
    release();
    const telemetry = await run;
    expect(telemetry.attachment_sources_preloaded).toEqual(["S1", "S2"]);
    expect(store.all().map(s => [s.source_id, s.extracted_text])).toEqual([["S1", "כלל"], ["S2", "חריג"]]);
    expect(intake.attachment_manifest?.map(m => [m.source_id, m.file_name, m.page_count])).toEqual([
      ["S1", a.file_name, 1], ["S2", b.file_name, 1],
    ]);
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("saves only the overlapped I/O, keeping the same parser budgets and results", async () => {
    vi.useFakeTimers();
    async function run(parallelDownloads: boolean) {
      const budgets: number[] = [];
      const api = client(async path => {
        await delay(path === a.storage_path ? 500 : 300);
        return result(path);
      });
      const pending = extractUserDocuments(api, "owner", files, {
        ...deps, parallelDownloads, extractPdfPages: async (bytes, deadline) => {
          budgets.push(deadline - Date.now());
          await delay(100);
          return parse(bytes);
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const { ms, ...rest } = await pending;
      return { ms, budgets, rest };
    }
    const serial = await run(false);
    const paired = await run(true);
    expect(paired.rest).toEqual(serial.rest);
    expect(paired.budgets).toEqual(serial.budgets);
    expect([serial.ms, paired.ms]).toEqual([1000, 700]);
  });

  it("does not download a second file that the first can displace from the remaining allowance", async () => {
    const download = vi.fn(async () => result("x"));
    const allocation = V2_DOCUMENT_LIMITS.MAX_CHARS_PER_FILE;
    const extraction = await extractUserDocuments(client(download), "owner", files, {
      ...deps, prior_chars: V2_DOCUMENT_LIMITS.MAX_CHARS_TOTAL - allocation,
      extractPdfPages: async () => ({ pages: ["א".repeat(allocation)], truncated: false }),
    });
    expect(download.mock.calls).toEqual([[a.storage_path]]);
    expect(extraction.documents[1].error).toBe("budget_exhausted");
  });

  it("applies the global character limit in order even if the second file finishes first", async () => {
    const download = vi.fn(async () => result("x"));
    const allocation = V2_DOCUMENT_LIMITS.MAX_CHARS_PER_FILE;
    const extraction = await extractUserDocuments(client(download), "owner", files, {
      ...deps, prior_chars: V2_DOCUMENT_LIMITS.MAX_CHARS_TOTAL - allocation - 1,
      extractPdfPages: async () => ({ pages: ["א".repeat(allocation)], truncated: false }),
    });
    expect(extraction.documents.map(d => d.total_chars)).toEqual([allocation, 1]);
    expect(extraction.documents[1].partial_units).toEqual([1]);
    expect(extraction.global_truncated).toBe(true);
  });

  it("checks ownership, path, size and type before starting a second transfer", async () => {
    for (const invalid of [{ storage_path: "other/research/b.pdf" }, { storage_path: "owner/research/../b" },
      { size: ATTACHMENT_LIMITS.MAX_BYTES_PER_FILE + 1 }, { mime_type: "text/html" }]) {
      const download = vi.fn(async () => result("x"));
      const extraction = await extractUserDocuments(client(download), "owner", [a, { ...b, ...invalid }], deps);
      expect(download.mock.calls).toEqual([[a.storage_path]]);
      expect(extraction.errors).toHaveLength(1);
    }
  });

  it("observes a failed sibling immediately, with no retry or private error disclosure", async () => {
    vi.useFakeTimers();
    const download = vi.fn(async (path: string) => {
      if (path === b.storage_path) throw new Error("private storage detail");
      await delay(80);
      return result("first");
    });
    const pending = extractUserDocuments(client(download), "owner", files, deps);
    await vi.advanceTimersByTimeAsync(100);
    const extraction = await pending;
    expect(download).toHaveBeenCalledTimes(2);
    expect(extraction.documents[0].text).toBe("first");
    expect(extraction.errors).toEqual([{ file_name: b.file_name, message: "extract_failed" }]);
  });

  it("charges a stalled sibling from dispatch, without another timeout window or retry", async () => {
    vi.useFakeTimers();
    const download = vi.fn(async (path: string) => {
      await delay(path === a.storage_path ? 1000 : 16_000);
      return result("text");
    });
    const pending = extractUserDocuments(client(download), "owner", files, deps);
    await vi.advanceTimersByTimeAsync(16_100);
    const extraction = await pending;
    expect(download).toHaveBeenCalledTimes(2);
    expect(extraction.ms).toBe(ATTACHMENT_LIMITS.PER_FILE_TIMEOUT_MS);
    expect(extraction.documents[1].error).toBe("extract_failed");
  });

  it("keeps V1, non-opted V2, repeated paths and larger batches serial", async () => {
    for (const [list, options] of [[files, { ...deps, v2: false }], [files, { ...deps, parallelDownloads: false }],
      [[a, a], deps], [[a, b, { ...b, storage_path: "owner/research/c.pdf" }], deps]] as const) {
      const download = vi.fn(async () => result("text"));
      const pending = extractUserDocuments(client(download), "owner", [...list], options);
      expect(download).toHaveBeenCalledTimes(1);
      expect((await pending).errors).toEqual([]);
    }
  });
});

import { V2_DOCUMENT_LIMITS } from "../../_shared/userDocumentsCore.ts";
import type { extractPdfPagesBounded } from "../shared/primitives.ts";

/**
 * Iterate bounded physical ranges in the isolated worker. Each pass must make
 * progress on the same file. A failed continuation preserves the prefix, and
 * does not retry the failed parser or guess at missing text.
 */
export async function readUploadPdf(
  bytes: Uint8Array,
  deadlineAt: number,
  extract: typeof extractPdfPagesBounded,
) {
  const pages: string[] = [];
  const partial_units: number[] = [];
  let total: number | undefined;
  let chars = 0;
  const { MAX_PDF_PAGES, MAX_CHARS_PER_FILE } = V2_DOCUMENT_LIMITS;
  while (pages.length < Math.min(MAX_PDF_PAGES, total ?? MAX_PDF_PAGES) &&
    chars < MAX_CHARS_PER_FILE && Date.now() < deadlineAt) {
    const startPage = pages.length + 1;
    let result;
    try {
      result = await extract(bytes, {
        startPage, maxPages: Math.min(24, MAX_PDF_PAGES - pages.length),
        maxChars: MAX_CHARS_PER_FILE - chars,
        deadlineMs: 12_000, deadlineAt,
      });
    } catch (e) {
      if (!pages.length) throw e;
      break;
    }
    if (total !== undefined && total !== result.total_pages) break;
    total = result.total_pages;
    if (!result.pages.length) break;
    for (const page of result.pages) {
      if (page.page !== pages.length + 1) throw new Error("invalid_page_sequence");
      if (page.truncated) partial_units.push(page.page);
      pages.push(page.status === "read" ? result.text.slice(page.start, page.end) : "");
    }
    chars += result.text.length;
    if (result.stopped_reason !== "page_cap_reached" || partial_units.length) break;
  }
  return {
    pages, total_units: total, partial_units,
    truncated: total !== pages.length || partial_units.length > 0 || pages.some((p) => !p.trim()),
  };
}

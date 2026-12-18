// @ts-nocheck
/**
 * Shared user-document extraction (storage + PDF/DOCX).
 *
 * The pure decision logic lives in `userDocumentsCore.ts`; this module only
 * adds the IO: download an OWNED file from the `user-documents` bucket and
 * turn it into page-addressable text under the shared safety limits.
 *
 * Used by legal-research-v2 (production) and available to V1 during rollback.
 */

import mammoth from "npm:mammoth@1.8.0";

import {
  assembleUserDocument,
  ATTACHMENT_LIMITS,
  V2_DOCUMENT_LIMITS,
  type AttachmentInput,
  attachmentKind,
  chunkText,
  type ExtractedUserDocument,
  type UserDocExtractionResult,
  validateAttachment,
} from "./userDocumentsCore.ts";

export * from "./userDocumentsCore.ts";

interface StorageClientLike {
  storage: {
    from(bucket: string): {
      download(path: string): Promise<{ data: Blob | null; error: { message: string } | null }>;
    };
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label}: timeout after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

async function extractPdfPages(bytes: Uint8Array): Promise<string[]> {
  const { extractText, getDocumentProxy } = await import("npm:unpdf@0.12.1");
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = Array.isArray(text) ? text : [String(text ?? "")];
  return pages.map((p) => (p ?? "").replace(/\s+\n/g, "\n").trim());
}

async function extractDocxText(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  try {
    const result = await mammoth.extractRawText({ arrayBuffer: copy.buffer });
    return String(result?.value ?? "").replace(/\s+\n/g, "\n").trim();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/find file in options|arrayBuffer/i.test(msg)) throw e;
    const result = await mammoth.extractRawText({ buffer: copy });
    return String(result?.value ?? "").replace(/\s+\n/g, "\n").trim();
  }
}

export interface ExtractDeps {
  /** V2 supplies an isolated parser; failure must never fall back to inline work. */
  extractPdfPages?: (bytes: Uint8Array, deadlineAt: number) => Promise<{
    pages: string[]; truncated: boolean; total_units?: number; partial_units?: number[];
  }>;
  /** Enable only for the V2 caller that provides isolated PDF extraction. */
  v2?: boolean;
  prior_chars?: number;
  /** V2 only. Overlap storage I/O for a pair, never the parsers or assembly. */
  parallelDownloads?: boolean;

  /** Canonical docket detector of the calling runtime. */
  detectDockets?: (text: string) => Array<{ docket_id: string; number: string }>;
  /** Dockets named in the question — these files get the expanded limits. */
  priorityDocketNumbers?: string[];
}

/** The second download can settle before file one is parsed. Observe failures
 * immediately, and debit only time spent downloading against its own deadline. */
async function downloadSecond(admin: StorageClientLike, path: string) {
  const start = Date.now();
  try {
    const result = await withTimeout(
      admin.storage.from("user-documents").download(path), ATTACHMENT_LIMITS.PER_FILE_TIMEOUT_MS, "download",
    );
    if (result.error || !result.data || result.data.size > ATTACHMENT_LIMITS.MAX_BYTES_PER_FILE) return null;
    return { path, result, elapsed: Math.max(0, Date.now() - start) };
  } catch {
    return null;
  }
}

/**
 * Download and extract owned attachments. Per-file failures never abort the
 * batch: each file reports its own error.
 */
export async function extractUserDocuments(
  admin: StorageClientLike,
  userId: string,
  attachments: AttachmentInput[],
  deps: ExtractDeps = {},
): Promise<UserDocExtractionResult> {
  const t0 = Date.now();
  const documents: ExtractedUserDocument[] = [];
  const errors: UserDocExtractionResult["errors"] = [];
  let totalChars = 0;
  let globalTruncated = false;

  const v2 = deps.v2 === true;
  const maxChars = v2
    ? Math.max(0, V2_DOCUMENT_LIMITS.MAX_CHARS_TOTAL - Math.max(0, deps.prior_chars ?? 0))
    : ATTACHMENT_LIMITS.MAX_CHARS_TOTAL;
  const slice = (attachments ?? []).slice(0, ATTACHMENT_LIMITS.MAX_FILES);
  const globalDeadline = t0 + ATTACHMENT_LIMITS.TOTAL_TIMEOUT_MS;
  let second: ReturnType<typeof downloadSecond> | undefined;

  for (let idx = 0; idx < slice.length; idx++) {
    const att = slice[idx];
    const id = `u${idx + 1}`;
    const base: ExtractedUserDocument = {
      id,
      file_name: att.file_name,
      mime_type: att.mime_type,
      storage_path: att.storage_path,
      kind: attachmentKind(att.mime_type),
      pages: [],
      text: "",
      total_chars: 0,
      truncated: false,
      docket_match: false,
      matched_dockets: [],
    };

    if (totalChars >= maxChars || Date.now() - t0 >= ATTACHMENT_LIMITS.TOTAL_TIMEOUT_MS) {
      base.error = totalChars >= maxChars ? "budget_exhausted" : "global_timeout";
      errors.push({ file_name: att.file_name, message: base.error });
      globalTruncated = true;
      documents.push(base);
      continue;
    }

    const rejection = validateAttachment(att, userId);
    if (rejection) {
      base.error = rejection;
      errors.push({ file_name: att.file_name, message: rejection });
      documents.push(base);
      continue;
    }

    try {
      let deadline = Math.min(globalDeadline, Date.now() + ATTACHMENT_LIMITS.PER_FILE_TIMEOUT_MS);
      const remaining = () => Math.max(1, deadline - Date.now());
      let downloaded;
      if (idx === 1 && second) {
        const ready = await second;
        if (!ready || ready.path !== att.storage_path) throw new Error("download_failed");
        deadline = Math.min(globalDeadline, Date.now() + ATTACHMENT_LIMITS.PER_FILE_TIMEOUT_MS - ready.elapsed);
        if (Date.now() >= deadline) throw new Error("file_timeout");
        downloaded = ready.result;
      } else {
        const current = withTimeout(
          admin.storage.from("user-documents").download(att.storage_path), remaining(), "download",
        );
        // Both files must fit the admission rules even if file one consumes
        // its entire allocation. Keep larger batches serial: this storage
        // client cannot cancel a timed-out download before starting a third.
        if (v2 && deps.parallelDownloads && idx === 0 && slice.length === 2 &&
          maxChars > V2_DOCUMENT_LIMITS.MAX_CHARS_PER_FILE &&
          globalDeadline - Date.now() >= 2 * ATTACHMENT_LIMITS.PER_FILE_TIMEOUT_MS &&
          typeof slice[1]?.storage_path === "string" && slice[1].storage_path !== att.storage_path &&
          !validateAttachment(slice[1], userId)) {
          second = downloadSecond(admin, slice[1].storage_path);
        }
        downloaded = await current;
      }
      const { data: blob, error: dlErr } = downloaded;
      if (dlErr || !blob) throw new Error(dlErr?.message || "download_failed");
      if (blob.size > ATTACHMENT_LIMITS.MAX_BYTES_PER_FILE) throw new Error("file_too_large");
      const arrBuf = await withTimeout(blob.arrayBuffer(), remaining(), "download");
      if (Date.now() >= deadline) throw new Error("file_timeout");
      if (arrBuf.byteLength > ATTACHMENT_LIMITS.MAX_BYTES_PER_FILE) {
        throw new Error(`file_too_large (${arrBuf.byteLength} bytes)`);
      }
      const bytes = new Uint8Array(arrBuf);

      let rawPages: string[];
      let extractionTruncated = false;
      let total_units: number | undefined;
      let partial_units: number[] | undefined;
      if (base.kind === "pdf") {
        if (deps.extractPdfPages) {
          const parsed = await deps.extractPdfPages(bytes, deadline);
          total_units = parsed.total_units;
          partial_units = parsed.partial_units;
          rawPages = parsed.pages;
          extractionTruncated = parsed.truncated;
        } else {
          if (v2) throw new Error("isolated_parser_required");
          // Compatibility for V1 callers only; V2 always injects isolation.
          rawPages = await withTimeout(extractPdfPages(bytes), ATTACHMENT_LIMITS.PER_FILE_TIMEOUT_MS, "pdf");
        }
      } else {
        const raw = await withTimeout(
          extractDocxText(bytes),
          remaining(),
          "docx",
        );
        const limit = v2 ? Math.min(maxChars - totalChars, V2_DOCUMENT_LIMITS.MAX_CHARS_PER_FILE) : Infinity;
        extractionTruncated = raw.length > limit;
        rawPages = chunkText(raw.slice(0, limit), ATTACHMENT_LIMITS.CHUNK_CHARS,
          v2 ? V2_DOCUMENT_LIMITS.MAX_CHUNKS_PER_FILE + 1 : Infinity);
        if (extractionTruncated && rawPages.length) partial_units = [rawPages.length];
      }

      // Identity hint: does this file carry a docket the question named?
      const priority = deps.priorityDocketNumbers ?? [];
      const detect = deps.detectDockets;
      const probe = `${att.file_name}\n${rawPages.slice(0, 4).join("\n")}`;
      const found = detect ? detect(probe) : [];
      const matched = found
        .filter((d) => priority.some((p) => d.number === p || p.includes(d.number)))
        .map((d) => d.docket_id);
      const docketMatch = matched.length > 0;

      const doc = assembleUserDocument({
        id,
        file_name: att.file_name,
        mime_type: att.mime_type,
        storage_path: att.storage_path,
        rawPages,
        docket_match: docketMatch,
        matched_dockets: [...new Set(matched)],
        remaining_global_chars: maxChars - totalChars,
        v2, total_units, partial_units,
      });
      doc.truncated = doc.truncated || extractionTruncated;
      totalChars += doc.total_chars;
      if (doc.truncated) globalTruncated = true;
      documents.push(doc);
      continue;
    } catch (e) {
      const msg = v2 ? "extract_failed" : e instanceof Error ? e.message : String(e);
      base.error = msg;
      errors.push({ file_name: att.file_name, message: msg });
      documents.push(base);
    }
  }

  return {
    documents,
    total_chars: totalChars,
    global_truncated: globalTruncated,
    errors,
    ms: Date.now() - t0,
  };
}

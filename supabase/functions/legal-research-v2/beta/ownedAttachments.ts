import {
  type AttachmentInput,
  ATTACHMENT_LIMITS,
  validateAttachment,
} from "../../_shared/userDocumentsCore.ts";

/**
 * Message metadata is user-provided, even after a read under RLS. Bind each
 * immutable upload path to the authenticated account before routing or charging.
 * Re-read file bytes through the normal extractor, never from the message.
 */
export function ownedAttachments(raw: unknown, userId: string): AttachmentInput[] | null {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > ATTACHMENT_LIMITS.MAX_FILES) return null;
  const attachments: AttachmentInput[] = [];
  const seen = new Set<string>();
  for (const a of raw) {
    if (!a || typeof a !== "object") return null;
    const { storage_path, file_name, mime_type, size } = a;
    if (
      typeof storage_path !== "string" || !storage_path || storage_path.length > 512 ||
      /[\\%?#\u0000-\u001f]/.test(storage_path) ||
      storage_path.split("/").some((s) => !s || s === "." || s === "..") ||
      typeof file_name !== "string" || !file_name.trim() || file_name.length > 512 ||
      /[\u0000-\u001f]/.test(file_name) ||
      typeof mime_type !== "string" ||
      (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) ||
      seen.has(storage_path)
    ) return null;
    const input = { storage_path, file_name, mime_type, ...(size !== undefined ? { size } : {}) };
    if (validateAttachment(input, userId)) return null;
    attachments.push(input);
    seen.add(storage_path);
  }
  return attachments;
}

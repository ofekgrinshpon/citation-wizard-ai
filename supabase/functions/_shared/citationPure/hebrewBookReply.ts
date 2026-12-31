/** A single book reply may include nested provider metadata, code fences or
 * braces inside strings. Parse the full envelope and never salvage an inner
 * object from a corrupt reply. The result is a proposal, not evidence. */
export function parseHebrewBookReply(value: unknown) {
  if (typeof value !== "string" || value.length > 65536) return null;
  const start = value.indexOf("{"), end = value.lastIndexOf("}");
  const wrapper = (s: string) => !/[{}[\]"]/u.test(s.replace(/\[\d+\]/gu, ""));
  if (start < 0 || end <= start || !wrapper(value.slice(0, start)) || !wrapper(value.slice(end + 1))) return null;
  const source = value.slice(start, end + 1);
  try {
    const data = JSON.parse(source);
    // JSON.parse resolves duplicate keys to the last value. Do not let a
    // second, conflicting top-level year or identity silently win.
    const keys = new Set<string>();
    let depth = 0;
    for (const [token] of source.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}[\]]/gu)) {
      if (token[0] === '"') {
        if (depth !== 1 || !token.endsWith(":")) continue;
        const key = JSON.parse(token.slice(0, -1));
        if (keys.has(key) || ["__proto__", "prototype", "constructor"].includes(key)) return null;
        keys.add(key);
      } else {
        depth += token === "{" || token === "[" ? 1 : -1;
        if (depth > 24) return null;
      }
    }
    if (typeof data.found !== "boolean") return null;
    if (!data.found) return { found: false };
    if (typeof data.bookTitle !== "string" || !data.bookTitle.trim()) return null;
    if (data.isInstitutional != null && data.isInstitutional !== "" && typeof data.isInstitutional !== "boolean") return null;
    const year = data.year;
    if (year != null && year !== "" && year !== 0 &&
        (!(typeof year === "string" || typeof year === "number") || !/^\d{4}$/u.test(String(year).trim()))) return null;
    const fields = ["bookTitle", "author", "edition", "hebrewYear", "editor", "translator", "publisher", "journalName"];
    const safeText = (v: unknown, limit: number) => typeof v === "string" &&
      v.length <= limit && !/[\r\n]/u.test(v) && !v.includes("\0");
    for (const key of fields) {
      const v = data[key];
      if (v != null && !safeText(v, 1024)) return null;
    }
    const volumes = data.volumes;
    return {
      found: true, ...Object.fromEntries(fields.map(k => [k, data[k] ?? ""])),
      year: year ?? "", isInstitutional: data.isInstitutional === true,
      volumes: safeText(volumes, 100) ||
        (Number.isSafeInteger(volumes) && volumes > 0) ? volumes : "",
    };
  } catch { return null; }
}

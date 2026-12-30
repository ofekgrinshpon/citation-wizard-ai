import { parseCitationSegments } from "@/lib/citationSegments";

/** Older single citations used *title* or _title_. Only translate standalone
 * emphasis in those rows. Keep native markup, escaped literals, URL underscores
 * and star pinpoints such as "*3, *5" intact. */
export function historyCitationMarkup(text: string): string {
  if (/##|\^\^|\\[\\*#^]/.test(text)) return text;
  return text.replace(/(^|[\s([{"'“‘])([*_])(?=\S)([^*_\n]+?)(?<!\s)\2(?=$|[\s)\]}"'”’.,;:!?])/gu, "$1##$3##");
}

/** Only generated emphasis and small caps are allowed in single-source history.
 * Never turn a URL inside stored, HTML-looking source text into an active link. */
export function citationHistoryHtml(text: string): string {
  return parseCitationSegments(historyCitationMarkup(text)).map(segment => {
    let html = segment.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    if (segment.smallCaps) html = '<span style="font-variant:small-caps;font-variant-caps:small-caps">' + html + '</span>';
    if (segment.italic) html = "<i>" + html + "</i>";
    if (segment.bold) html = "<b>" + html + "</b>";
    return html;
  }).join("");
}

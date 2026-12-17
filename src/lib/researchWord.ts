import JSZip from "jszip";
import { lineDirection } from "@/lib/textDirection";
import { normalizeAnswerForDisplay } from "@/lib/legalQa/footnoteDisplay";
import { researchContent, researchWarnings } from "@/lib/researchPresentation";
import type { ChatFootnote, MessageRow } from "@/lib/researchConversation";

const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const rel = "http://schemas.openxmlformats.org/package/2006/relationships";
const officeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wordMime = "application/vnd.openxmlformats-officedocument.wordprocessingml";
const sup = "⁰¹²³⁴⁵⁶⁷⁸⁹";

function escapeXml(value: string) {
  // XML 1.0 excludes unpaired surrogates and control characters.
  return Array.from(value, char => {
    const n = char.codePointAt(0)!;
    if ((n < 32 && n !== 9 && n !== 10 && n !== 13) ||
        (n >= 0xd800 && n <= 0xdfff) || n === 0xfffe || n === 0xffff) return "";
    return char;
  }).join("").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function run(text: string, size = 24, bold = false) {
  const rtl = lineDirection(text) === "rtl";
  return `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>` +
    (bold ? "<w:b/><w:bCs/>" : "") +
    `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` +
    (rtl ? "<w:rtl/>" : "") +
    `</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function paragraph(runs: string, text: string, heading = false, note = false) {
  const rtl = lineDirection(text) === "rtl";
  return "<w:p><w:pPr>" + (heading ? "<w:keepNext/>" : "") +
    (rtl ? "<w:bidi/>" : "") +
    `<w:spacing w:after="${note ? 35 : 140}" w:line="${note ? 245 : 340}" w:lineRule="auto"/>` +
    `<w:jc w:val="${rtl ? "right" : "left"}"/>` +
    (heading ? '<w:outlineLvl w:val="0"/>' : "") +
    `</w:pPr>${runs}</w:p>`;
}

function refRun(element: string) {
  return `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr>${element}</w:r>`;
}

function sourceText(s: { title: string; url?: string | null }) {
  const url = s.url && /^https?:\/\//i.test(s.url) ? s.url : "";
  return s.title + (url && !s.title.includes(url) ? " " + url : "");
}

function noteText(note: ChatFootnote) {
  return note.sources?.length ? note.sources.map(sourceText).join("; ") : sourceText(note);
}

/** Genuine OOXML footnotes bound in body order. Do not silently detach references
 * or turn compound citations into several notes. No remote resources or macros. */
export async function researchWordBlob(message: Pick<MessageRow, "content" | "footnotes" | "used_sources" | "metadata">): Promise<Blob> {
  const notes = message.footnotes ?? [];
  const first = notes[0]?.number ?? 1;
  const mismatched = () => new Error("מספור ההערות אינו תואם לטקסט. בדקו את ההפניות לפני הייצוא.");
  if (!notes.length && /\[\^\d+\]/.test(message.content)) throw mismatched();
  if (!Number.isSafeInteger(first) || first < 1 || notes.some((n, i) =>
    n.number !== first + i || !noteText(n).trim())) throw mismatched();
  const content = normalizeAnswerForDisplay(researchContent(message));
  // V2 markers follow punctuation. Keep mathematical exponents (m²) in
  // the text. Retain the older unpunctuated form for legacy answers.
  const punctuated = (content.match(/[.!?,;:״"')\]][⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu)?.length ?? 0) >= notes.length;
  const paragraphs: string[] = [];
  const { title, missing } = researchWarnings(message);
  if (title) {
    const warning = [title, ...missing].join(" • ");
    paragraphs.push(paragraph(run(warning, 22, true), warning));
  }
  let next = 0;
  for (const raw of content.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const heading = /^#{1,6}\s+/.test(raw);
    const text = raw.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "• ").replace(/\*\*([^*]+)\*\*/g, "$1");
    let runs = "";
    let pos = 0;
    for (const token of text.matchAll(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu)) {
      const number = Number([...token[0]].map(d => sup.indexOf(d)).join(""));
      if (!notes.length || (punctuated && !/[.!?,;:״"')\]]/u.test(text[token.index! - 1] ?? ""))) continue;
      if (number !== notes[next]?.number) throw mismatched();
      if (pos < token.index!) runs += run(text.slice(pos, token.index!), heading ? 30 : 24, heading);
      runs += refRun(`<w:footnoteReference w:id="${++next}"/>`);
      pos = token.index! + token[0].length;
    }
    if (pos < text.length) runs += run(text.slice(pos), heading ? 30 : 24, heading);
    paragraphs.push(paragraph(runs, text, heading));
  }
  if (next !== notes.length) throw mismatched();

  if (message.metadata?.task_kind === "paper" && Array.isArray(message.used_sources) &&
      !/^\s*(?:#{1,6}\s*)?(?:ביבליוגרפיה|רשימת מקורות|bibliography)\s*$/im.test(content)) {
    const sources = new Set<string>();
    for (const s of message.used_sources) {
      if (typeof s?.title === "string" && s.title.trim()) sources.add(sourceText(s));
    }
    if (sources.size) {
      paragraphs.push(paragraph(run("רשימת מקורות", 30, true), "רשימת מקורות", true));
      for (const s of sources) paragraphs.push(paragraph(run(s, 22), s));
    }
  }

  const zip = new JSZip();
  zip.file("[Content_Types].xml", xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="/word/document.xml" ContentType="${wordMime}.document.main+xml"/>` +
    `<Override PartName="/word/footnotes.xml" ContentType="${wordMime}.footnotes+xml"/></Types>`);
  zip.file("_rels/.rels", xml + `<Relationships xmlns="${rel}"><Relationship Id="doc" Type="${officeRel}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", xml + `<Relationships xmlns="${rel}"><Relationship Id="notes" Type="${officeRel}/footnotes" Target="footnotes.xml"/></Relationships>`);
  zip.file("word/document.xml", xml + `<w:document xmlns:w="${w}"><w:body>${paragraphs.join("")}` +
    `<w:sectPr><w:footnotePr><w:numFmt w:val="decimal"/><w:numStart w:val="${first}"/></w:footnotePr>` +
    '<w:pgSz w:w="11906" w:h="16838"/><w:bidi/></w:sectPr></w:body></w:document>');
  zip.file("word/footnotes.xml", xml + `<w:footnotes xmlns:w="${w}">` +
    '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
    '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
    notes.map((n, i) => {
      const text = noteText(n);
      const runs = refRun("<w:footnoteRef/>") + run(" " + text, 20);
      return `<w:footnote w:id="${i + 1}">${paragraph(runs, text, false, true)}</w:footnote>`;
    }).join("") + "</w:footnotes>");
  return zip.generateAsync({ type: "blob", compression: "DEFLATE", mimeType: wordMime + ".document" });
}

export async function downloadResearchWord(message: MessageRow) {
  const url = URL.createObjectURL(await researchWordBlob(message));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "ReLex-" + message.id.slice(0, 8) + ".docx";
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000); }
}

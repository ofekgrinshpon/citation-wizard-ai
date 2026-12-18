/**
 * Citation identity only. No title, URL, snippet, PDF creation date or case
 * mentioned in the reasoning can establish the caption of this document.
 * Verification still requires its own authority check and supporting span.
 */
import { assessCaptionStructure } from "../vendor/judgmentBodyForm.ts";
import type { PdfExtractionMeta } from "../types.ts";
import { authorityNumber } from "./authorityNumber.ts";
import { sanitizeBibliographic, type BibliographicMetadata } from "./bibliographic.ts";
import { looksLikeJudgment } from "../evidence/judgmentPassages.ts";
import { detectDocketsInDocumentBody } from "./primitives.ts";

const COURT = /(?:^|\n)ב?(בית (?:המשפט (?:העליון|המחוזי|השלום|לענייני משפחה)|משפט (?:השלום|לענייני משפחה)|הדין (?:הארצי|האזורי) לעבודה))(?=\s|$)/u;
const CAPTION_END = /(?:^|\s)(?:בפני|לפני|הרכב|כבוד השופט|המערער|המשיב|העותר|המבקש|התובע|הנתבע|הנאשם|המאשימה|פסק[ -]דין|החלטה|ערעור על)/u;
const ROLE = /^ו?ה?(?:מערער|משיב|עותר|מבקש|תובע|נתבע|נאשם|מאשי[םמ])(?:ת|ה|ים|ות)?(?=[: ]|$)/u;
const VS = /^(?:נ\s*ג\s*ד|נ['׳])$/u;
const PANEL = /(?:^|\s)(?:(?:בפני|לפני|הרכב)\s*:|כבוד (?:השופט|הנשיא|הרשם))/u;

function linesOf(text: string): string[] {
  return text.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "")
    .replace(/[‐‑‒–—־]/gu, "-")
    .replace(/(\d)[ \t]*([/-])[ \t]*(?=\d)/gu, "$1$2")
    .split(/\r?\n/u).map((line) => line.replace(/\s+/gu, " ").trim()).filter(Boolean);
}

/** A role label, counsel, docket, date or sentence is not a party name. */
function party(line: string | undefined): string | undefined {
  if (!line) return;
  const name = line.replace(/^1[.)]\s*/u, "").trim();
  if (name.length > 64 || name.split(" ").length > 8 || !/[א-ת]/u.test(name)) return;
  if (!/^[\p{L}\p{N}\s'"׳״’().&-]+$/u.test(name) || /(?:\d[.-]\d|\d{5})/u.test(name)) return;
  if (ROLE.test(name) || /^(?:כבוד|בפני|לפני|השופט|עו["״]ד|ב["״]כ|בשם|פסק[ -]דין|ערעור|החלטה)/u.test(name)) return;
  return name;
}

function litigants(caption: string[]): string | undefined {
  const vs = caption.findIndex((line) => VS.test(line));
  if (vs < 1) return;
  // Keep only the first named party on each side of the formal caption.
  // A multi-line, multi-docket role can end with a colon on its own line.
  function firstParty(side: string[]): string | undefined {
    const role = side.findIndex((line) => ROLE.test(line));
    if (role < 0) return;
    for (let i = role; i < Math.min(role + 4, side.length); i++) {
      const line = side[i];
      const colon = line.indexOf(":");
      if (colon >= 0) return party(line.slice(colon + 1).trim() || side[i + 1]);
      if (i === role && !line.includes(" ")) return party(side[i + 1]);
    }
    return;
  }
  const left = firstParty(caption.slice(0, vs));
  const right = firstParty(caption.slice(vs + 1));
  return left && right ? left + " נ' " + right : undefined;
}

/** Some repositories place an abbreviated case name on the docket line. */
function inlineLitigants(list: string, number: string): string | undefined {
  const line = list.split("\n").find((line) => line.includes(number));
  const pair = line?.slice(line.indexOf(number) + number.length).trim().split(/\s+(?:נ['׳]|נגד)\s+/u);
  if (pair?.length !== 2) return;
  const left = party(pair[0]), right = party(pair[1]);
  return left && right ? left + " נ' " + right : undefined;
}

/** Use a century only when unique for an Israeli judgment in the past. */
function fullYear(raw: string, currentYear: number): number | undefined {
  const year = Number(raw);
  const years = (raw.length === 4 ? [year] : [1900 + year, 2000 + year])
    .filter((y) => y >= 1948 && y <= currentYear);
  return years.length === 1 ? years[0] : undefined;
}

function signedDate(text: string, numbers: string[]): string | undefined {
  const tail = linesOf(text.slice(-2500)).join("\n");
  const signatures = [...tail.matchAll(/(?:^|\n)נית(?:ן|נה|נו),? (?:היום|ביום)(?=[, :\n])/gu)];
  if (signatures.length !== 1) return;
  const signature = signatures[0];
  // Optional Hebrew date before the parenthesised Gregorian one. Never
  // scan forwards from a signature to an arbitrary date in the footer.
  const segment = tail.slice(signature.index! + signature[0].length, signature.index! + 100);
  if ((segment.match(/(?<!\d)\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{2,4}/gu) ?? []).length !== 1) return;
  const date = segment.match(/^[,:\s]*(?:[א-ת"'׳״]{1,5}\s+ב?[א-ת]{2,8}\s+ה?ת[א-ת"'׳״]{2,7}\s*,?\s*)?[(\[]?\s*(\d{1,2})\s*([./-])\s*(\d{1,2})\s*\2\s*(\d{4}|\d{2})(?!\d)/u);
  if (!date) return;
  const day = +date[1], month = +date[3], current = new Date().getUTCFullYear();
  const year = fullYear(date[4], current);
  if (!year) return;
  for (const number of numbers) {
    const parts = number.split(/[-/]/u);
    const filingYear = fullYear(parts[parts.length - 1], current);
    if (!filingYear || filingYear > year || (filingYear === year && parts.length === 3 && +parts[1] > month)) return;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCMonth() + 1 !== month || parsed.getUTCDate() !== day || parsed.getTime() > Date.now()) return;
  return [day, month, year].join(".");
}

export function judgmentCitationMetadata(
  text: string,
  fallback?: BibliographicMetadata,
  pdf?: PdfExtractionMeta,
): BibliographicMetadata | undefined {
  const head = linesOf(text.slice(0, 4000)).join("\n");
  const court = COURT.exec(head);
  if (!court || court.index > 600) return fallback;
  const caption = head.slice(court.index + court[0].length).trim();
  // A damaged case number must not turn a PDF creation year into a
  // decision date. Structural signals can remove metadata, never supply it.
  if (fallback?.year && looksLikeJudgment(text) && /(?:^|\n)(?:דיון והכרעה|הכרעה|נימוקים)[: .]*(?:\n|$)/u.test(caption)) {
    fallback = sanitizeBibliographic(fallback, { kind: "judgment" });
  }
  // Read only the court's own case list above the panel and roles. The
  // appealed decision and other authorities often follow immediately.
  const list = caption.slice(0, 420).split(CAPTION_END, 1)[0]
    .replace(/^בשבתו כבית משפט (?:לערעורים (?:אזרחיים|פליליים|מינהליים)|גבוה לצדק)\s+/u, "")
    .replace(/(?<=\d)[, ]+(?=[א-ת"״]{2,6} *\d{1,6}[/-])/gu, "\n");
  const refs = new Map<string, string>();
  for (const line of list.split("\n")) {
    if (!/^(?:[א-ת"'״׳]{2,6}\s*(?:\([^)]+\)\s*)?\d|\d{1,6}[/-])/u.test(line)) continue;
    const number = authorityNumber(line);
    if (!number) continue;
    const docket = detectDocketsInDocumentBody(line).refs.find((ref) =>
      ref.number === number.canonical.replaceAll("-", "/"));
    if (docket) refs.set(docket.prefix_he + " " + number.canonical, number.literal);
  }
  if (!refs.size || refs.size > 3) return fallback;
  const numbers = [...refs.values()];
  const structural = assessCaptionStructure("", head, numbers[0]);
  if (!structural.self_identifying) return fallback;
  const block = caption.slice(0, 1600).split("\n");
  const roles = block.some((line) => ROLE.test(line)) && block.some((line) => VS.test(line));
  const parties = roles ? litigants(block) : refs.size === 1 ? inlineLitigants(list, numbers[0]) : undefined;
  const shortCaption = parties && block.some((line) => /^(?:פסק[ -]דין|החלטה|גזר דין)$/u.test(line));
  if (!roles && !shortCaption && !PANEL.test(caption.slice(0, 800))) return fallback;

  const dockets = [...refs.keys()];
  const partial = pdf && (pdf.last_page_complete === false ||
    (pdf.continued_through_page ?? pdf.last_page ?? 0) < (pdf.total_pages ?? 0));
  const decision_date = partial ? undefined : signedDate(text, numbers);
  const year = decision_date?.split(".").pop();
  return {
    source_kind: "judgment",
    judgment: { court: court[1], dockets, ...(decision_date ? { decision_date } : {}) },
    title: [dockets.join(", "), parties].filter(Boolean).join(" "),
    ...(year ? { year } : {}),
    metadata_basis: ["body_text"],
    field_basis: { title: "body_text", ...(year ? { year: "body_text" } : {}) },
  };
}

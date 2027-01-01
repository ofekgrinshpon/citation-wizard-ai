/** Additional publications have two independent gates. An operator enables
 * source families, and a reviewed database rule binds a publisher, location,
 * purpose (perpetual shared reuse) and period in which new captures may occur.
 * Everything here runs after the agent's read. Never perform discovery here. */
import { canonicalizeDocumentText } from "../shared/academicText.ts";
import { htmlToText, type SupabaseClient } from "../shared/primitives.ts";
import { checkUrlSafety } from "../shared/urlSafety.ts";
import { detectDocketsInDocumentBody } from "../vendor/docketDetection.ts";
import { authorityNumber } from "../shared/authorityNumber.ts";

const families = ["other_il_judgments", "academic_articles", "official_guidance", "foreign_primary"] as const;
type Family = typeof families[number];
export interface ReusePermission {
  id: string;
  family: Family;
  host: string;
  path_scope: string;
  publisher: string;
  rights: string;
  expires_at: string;
}

// No arbitrary URL params, encoded paths, arbitrary ports, private locators,
// form endpoints or tracking data. A trailing slash in a rule means a directory.
export async function publicPermission(admin: SupabaseClient, raw: string, allowed: string): Promise<ReusePermission | null> {
  const enabled = allowed.split(",").map(x => x.trim());
  if (!families.some(f => enabled.includes(f)) || raw.length > 350 || !checkUrlSafety(raw).safe ||
      !/^https:\/\/[a-z0-9.-]+\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\/?$/.test(raw) ||
      /\/(?:login|private|user|account|session|preview|draft|api|search|download-token)(?:\/|$)/i.test(raw)) return null;
  const url = new URL(raw);
  if (url.href !== raw) return null;
  // Only send the host until there is a matching, unambiguous approval.
  const query = admin.from("design_b_reuse_permissions")
    .select("id,family,host,path_scope,publisher,rights,expires_at")
    .eq("host", url.hostname).gt("expires_at", new Date().toISOString()).limit(101);
  const { data, error } = await query.abortSignal(AbortSignal.timeout(2500));
  if (error || !Array.isArray(data) || data.length > 100) return null;
  const matches = (data as ReusePermission[]).filter(p =>
    p.host === url.hostname && p.path_scope.length > 1 &&
    (p.path_scope.endsWith("/") ? url.pathname.startsWith(p.path_scope) : url.pathname === p.path_scope));
  if (matches.length !== 1) return null;
  const p = matches[0];
  return families.includes(p.family) && enabled.includes(p.family) && Date.parse(p.expires_at) > Date.now() ? p : null;
}

/** A single complete static work. No surrounding navigation, cookie banners,
 * inline data or raw markup is placed in the shared corpus. The visible text
 * must be a literal excerpt of the body actually acquired in this run. */
export function publicHtmlText(markup: string, body: string): string | null {
  if (markup.length >= 400_000 || restrictedPublication(markup) || !/^\s*(?:<!doctype html>\s*)?<html\b/i.test(markup) ||
      !/<\/body>\s*<\/html>\s*$/i.test(markup) ||
      /<!--|<(?:script|template|style|form|input|iframe|svg|math|textarea|button|noscript|object|embed|canvas|dialog|details)\b|[\s/](?:aria-hidden|hidden|inert|contenteditable|style|on\w+|data-user|data-session)\b|\b(?:noarchive|noindex|noai|nosnippet|sr-only|visually-hidden|d-none|http-equiv)\b|\brel\s*=\s*["']?(?:next|prev|stylesheet)\b/i.test(markup)) return null;
  // A deliberately small static HTML subset. Reject malformed and ambiguous
  // nesting, even when a hidden wrapper starts outside the article itself.
  if (markup.match(/<body(?:\s|>)/gi)?.length !== 1 || markup.match(/<\/body>/gi)?.length !== 1) return null;
  const page = markup.slice(markup.search(/<body\b/i));
  const tag = /<article\b/i.test(page) ? "article" : "main";
  const open = tag === "article" ? /<article\b[^>]*>/gi : /<main\b[^>]*>/gi;
  const close = tag === "article" ? /<\/article>/gi : /<\/main>/gi;
  const start = [...page.matchAll(open)], end = [...page.matchAll(close)];
  if (start.length !== 1 || end.length !== 1 || start[0].index! >= end[0].index!) return null;
  const content = page.slice(start[0].index! + start[0][0].length, end[0].index!);
  if (!/^\s*<h1\b[^>]*>[^<>]+<\/h1>/i.test(content) ||
      content.match(/<h1\b/gi)?.length !== 1 || !/<\/p>/i.test(content) ||
      /<(?!\/?(?:p|h[1-6]|section|div|span|a|i|b|em|strong|blockquote|br|ol|ul|li|sup|sub|cite|time|table|thead|tbody|tr|td|th)(?:\s|\/?>))/i.test(content)) return null;
  const text = canonicalizeDocumentText(htmlToText(content));
  return text.length >= 400 && body.includes(text) ? text : null;
}

export function restrictedPublication(body: string): boolean {
  const normalized = body.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u00ad\ufeff]/g, "").replace(/\s+/gu, " ");
  return /\ufffd|\0|איסור פרסום|אסור [בל]פרסום|אינו מיועד לפרסום|בדלתיים סגורות|חסוי|אין לפרסם|פרסום אסור|אין להעתיק|כל הזכויות שמורות|confidential|under seal|no redistribution|all rights reserved|non[- ]?commercial|no[- ]?derivatives|CC[- ]BY[- ](?:NC|ND|SA)|licenses\/by-(?:nc|nd|sa)|not for (?:publication|distribution)|personal use only|subscribe to (?:continue|read)|sign in to (?:read|continue)|abstract only|תקציר בלבד|תעודת זהות|ת[״"]ז\s*[:.]?\s*\d{7,9}/iu.test(normalized);
}

/** Identification must be in the work itself, never the query or the model.
 * The operator-approved publisher is an extra cross-check, not a title. */
export function publicationIdentity(p: ReusePermission, body: string, expected?: string) {
  const head = body.slice(0, 1800), tail = body.slice(-3500);
  if (!head.includes(p.publisher) || /תקציר פסק הדין|החלטת ביניים|case summary|headnote only/i.test(head)) return null;
  if (p.family === "other_il_judgments") {
    const caption = head.split(/פסק[\s־-]+דין/u)[0];
    if (caption === head || !caption.includes(p.publisher) ||
        !/בית (?:ה?משפט (?:המחוזי|השלום|לעניינים מנהליים)|ה?דין (?:הארצי|האזורי) לעבודה)/u.test(caption) ||
        /בית המשפט העליון/u.test(caption) || !/(?:ניתן היום|ניתנה היום|ניתן ביום|הוחלט)/u.test(tail)) return null;
    const refs = detectDocketsInDocumentBody(caption).refs;
    if (refs.length !== 1) return null;
    const number = authorityNumber(refs[0].number)?.canonical;
    if (!number || !/^\d{1,6}-\d\d-\d\d$/.test(number) || (expected && expected !== "case:" + number)) return null;
    return { title: refs[0].prefix_he + " " + number, case_number: number };
  }
  // A docket/section target for an Israeli authority must never seed another family.
  if (expected || !/\b(?:19|20)\d{2}\b/.test(head)) return null;
  const title = head.split("\n")[0];
  if (title.length < 12 || title.length > 160 || title === p.publisher || !/[א-תa-z]{3}/iu.test(title) ||
      /^(?:doi\b|https?:|abstract\b|תקציר)/i.test(title)) return null;
  if (p.family === "academic_articles") {
    const front = head.split(/\b(?:abstract|references)\b|תקציר|ביבליוגרפיה|רשימת מקורות/iu)[0];
    const dois = front.match(/\b10\.\d{4,9}\/[\w.()/-]+/gi);
    if (new Set(dois?.map(x => x.toLowerCase())).size !== 1 ||
        !front.includes(p.publisher) || !/^(?:abstract\b|תקציר)/imu.test(head) ||
        !/^(?:references\b|ביבליוגרפיה|רשימת מקורות)/imu.test(tail)) return null;
    // Open licenses must also appear in the work. A scoped negotiated
    // license is recorded independently in the permission registry.
    if (p.rights === "cc-by-4.0" && !/^(?:license: |רישיון: )?(?:CC BY 4\.0|https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/?)$/mi.test(front)) return null;
    if (p.rights === "cc0-1.0" && !/^(?:license: |רישיון: )?(?:CC0 1\.0|https:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/?)$/mi.test(front)) return null;
  } else if (p.family === "official_guidance") {
    if (!/(?:הנחי(?:ה|ת|ות)|נוהל|חוזר|guidance|directive|circular)/iu.test(title) ||
        !/(?:\d{1,4}[./-]\d{1,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})/.test(head)) return null;
  } else if (p.family === "foreign_primary") {
    if (!/(?:\[\d{4}\] (?:UKSC|UKHL|EWCA (?:Civ|Crim)|EWHC|HCA|FCA) \d+|\b\d{4} (?:SCC|FCA|FC) \d+|\bECLI:[A-Z]{2}:[A-Z0-9.]+:\d{4}:[\w.]+|\b(?:Regulation|Directive) \(EU\) \d{4}\/\d+|\bAct \d{4}\b)/i.test(head) ||
        !/\b(?:judgment|order|disposition|enacted|article 1|section 1)\b/i.test(body)) return null;
  } else return null;
  return { title, case_number: null };
}

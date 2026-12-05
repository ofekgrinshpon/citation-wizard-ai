import catalog from "./catalog.json" with { type: "json" };
import { ingestOfficialLawRecord, lawIdentityKey, type LawPublication } from "./catalogImport.ts";
import { escapeCitationLiteral } from "../citationPure/segments.ts";
export const OFFICIAL_LAW_CATALOG: readonly LawPublication[] = Object.freeze(catalog.flatMap(row => {
  const record = ingestOfficialLawRecord(row); return record ? [Object.freeze(record)] : [];
}));
export interface IsraeliLawLookupTarget { name: string; year: number | null; amendment: number | null; }
export interface IsraeliLawResolution {
  lookupTarget?: IsraeliLawLookupTarget;
  citation: string; reply: string; status: "valid" | "warning"; warningMsg?: string;
  publication?: LawPublication; publicationVerified: boolean; pinpoint: string | null;
}
const ORIGINAL = /(?:פרסום\s+(?:מקורי|ראשון)|(?:נוסח|החוק)\s+המקורי|(?:אזכור|פרסום)\s+(?:מלא|רשמי)|ברשומות|במקור|original\s+(?:publication|enactment))/i;
const SUPPLIED = /(?:ס["״']ח|ספר החוקים|ה["״']ח|ק["״']ת|נ["״']ח)\s*\d/;
/** Exact anchored Israeli primary-law text only. Never a URL, book title or foreign/manual sibling route. */
export function isIsraeliPrimaryLawInput(raw: string): boolean {
  return /^\s*(?:(?:סעיף|ס['׳״]|ס\.)\s*\d+[א-ת]?(?:\([^\n()]+\))?(?:\s*[-–]\s*\d+[א-ת]?(?:\([^\n()]+\))?)?\s*ל?\s*)?(?:(?:פרסום\s+(?:מקורי|ראשון|רשמי)|(?:נוסח|אזכור)\s+(?:מקורי|מלא))\s+(?:של\s+)?)?חוק(?:[- ]יסוד)?[ :]/u.test(raw);
}
export function resolveIsraeliPrimaryLaw(raw: string, records: readonly LawPublication[] = OFFICIAL_LAW_CATALOG): IsraeliLawResolution | null {
  if (!isIsraeliPrimaryLawInput(raw)) return null;
  const warning = (citation: string, msg: string, pinpoint: string | null = null): IsraeliLawResolution => ({
    citation: escapeCitationLiteral(citation), reply: `${escapeCitationLiteral(citation)}\n⚠️ ${msg}`, status: "warning", warningMsg: msg, publicationVerified: false, pinpoint,
  });
  const section = raw.match(/^\s*(?:סעיף|ס['׳״]|ס\.)\s*(\d+[א-ת]?(?:\([^\n()]+\))?(?:\s*[-–]\s*\d+[א-ת]?(?:\([^\n()]+\))?)?)\s*ל?\s*/);
  const pinpoint = section?.[1] ?? null;
  // URLs are never fetched or used to select identity. Preserve unfamiliar suffixes, not silently drop them.
  let text = raw.slice(section?.[0].length ?? 0).trim();
  const original = ORIGINAL.test(text);
  text = text.replace(/^(?:פרסום\s+(?:מקורי|ראשון|רשמי)|(?:נוסח|אזכור)\s+(?:מקורי|מלא))\s+(?:של\s+)?/, "");
  text = text.replace(/\s*[,;(-]?\s*(?:פרסום\s+(?:מקורי|ראשון|רשמי)|(?:נוסח|החוק)\s+המקורי|(?:אזכור|פרסום)\s+(?:מלא|רשמי)|ברשומות|במקור|original\s+(?:publication|enactment))\s*\)?\.?\s*$/i, "");
  if (/הצעת|טיוטת|ביטול/.test(text)) return warning(raw, "לא אומת פרסום של חוק שנחקק; לא הוחלף בחוק אחר.", pinpoint);
  if (SUPPLIED.test(text)) return warning(raw, "פרטי הפרסום שסופקו נשמרו; לא אומתו באופן עצמאי.", pinpoint);
  const match = text.match(/^(חוק[^,\n]+?)(?:,?\s+(ה?תש[א-ת"״']+)\s*[-–]\s*(\d{4})|,?\s+(\d{4}))?\.?$/u);
  if (!match) return warning(raw, "לא זוהו כל פרטי החוק בבטחה; הקלט נשמר ללא השלמה.", pinpoint);
  const amendment = match[1].match(/\(תיקון(?:\s+מס['׳]?)?\s*(\d+)\)/);
  if (/תיקון/.test(match[1]) && !amendment) return warning(`${raw} [חסר: זהות התיקון]`, "נדרש זיהוי מדויק של התיקון; לא הוחלף בחוק המקורי.", pinpoint);
  const name = match[1].replace(/\s*\(תיקון(?:\s+מס['׳]?)?\s*\d+\)/, "");
  const year = match[3] ?? match[4];
  let candidates = records.filter(r => lawIdentityKey(r.name) === lawIdentityKey(name) &&
    r.instrument === (amendment ? "amendment" : "original") && (!amendment || r.amendment === Number(amendment[1])) &&
    (!year || r.year === Number(year)) && (!match[2] || lawIdentityKey(r.hebrewYear.replace(/^ה/, "")) === lawIdentityKey(match[2].replace(/^ה/, ""))));
  // Explicit original with unspecified edition is ambiguous, even if one edition is current.
  if (!year && !amendment && !original) candidates = candidates.filter(r => r.currentOriginal);
  if (!year && !amendment && candidates.length === 1 && !candidates[0].currentOriginal) candidates = [];
  if (candidates.length !== 1) {
    const lookupTarget = candidates.length === 0 && !/[\r\n/:]|https?/i.test(name) ? { name, year: year ? Number(year) : null, amendment: amendment ? Number(amendment[1]) : null } : undefined;
    if (pinpoint && !original && !year && !amendment && candidates.length === 0) return { ...warning(raw, "אזכור קצר לפי הפרטים שסופקו; זהות החוק לא אומתה.", pinpoint), lookupTarget };
    return { ...warning(`${raw} [חסר: פרסום רשמי מאומת]`, candidates.length > 1 ? "נמצאו כמה מהדורות; נדרשת שנת החוק המדויקת." : "אין ברשומות הזמינות פרסום רשמי תואם; לא הושלם עמוד משוער.", pinpoint), lookupTarget };
  }
  const r = candidates[0];
  const title = r.title.replace(/[-–](?=\d{4}$)/, "–");
  // Rule 4.2: section references to current law stay short; original requests ALWAYS carry publication.
  const short = !!pinpoint && !original && !amendment && r.currentOriginal;
  const citation = escapeCitationLiteral(`${pinpoint ? `ס' ${pinpoint} ל` : ""}${title}${short ? "" : `, ${r.series} ${r.firstPage}`}.`);
  if (pinpoint && !short) {
    const warningMsg = "פרטי הפרסום אומתו; לא אומת שהסעיף מופיע בנוסח הפרסום הזה.";
    const preserved = escapeCitationLiteral(raw);
    return { citation: preserved, reply: `${preserved}\n⚠️ ${warningMsg}`, status: "warning", warningMsg,
      publication: r, publicationVerified: true, pinpoint };
  }
  return { citation, reply: citation, status: "valid", publication: r, publicationVerified: !short, pinpoint };
}

/** Explicit primary-law classification cannot escape to cache/model when syntax is incomplete. */
export function resolveClassifiedIsraeliLaw(raw: string, classifiedPrimary: boolean): IsraeliLawResolution | null {
  const resolution = resolveIsraeliPrimaryLaw(raw);
  if (resolution || !classifiedPrimary) return resolution;
  const citation = escapeCitationLiteral(raw + (ORIGINAL.test(raw) && !SUPPLIED.test(raw) ? " [חסר: פרסום רשמי מאומת]" : ""));
  const warningMsg = "לא זוהתה זהות מדויקת של החוק; הקלט נשמר ללא השלמת פרטי פרסום.";
  return { citation, reply: `${citation}\n⚠️ ${warningMsg}`, status: "warning", warningMsg, publicationVerified: false, pinpoint: null };
}

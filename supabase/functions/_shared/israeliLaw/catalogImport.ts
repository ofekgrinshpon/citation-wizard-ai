/** Offline official catalog ingestion. No generated facts, document body numbers or binding-page donors. */
export interface LawPublication {
  recordId: number; title: string; name: string; hebrewYear: string; year: number;
  instrument: "original" | "amendment"; amendment: number | null;
  series: 'ס"ח'; issue: number; firstPage: number;
  sourceUrl: string; catalogUrl: string; checkedAt: string; currentOriginal: boolean;
}
const key = (s: string) => s.replace(/["״׳']/g, "").replace(/[–—־-]/g, " ").replace(/\s+/g, " ").trim();
export { key as lawIdentityKey };
export function officialLawPdfUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.hostname !== "fs.knesset.gov.il" || u.port || u.username || u.password || u.search || u.hash) return null;
    const path = u.pathname.replace(/\/{2,}/g, "/");
    if (!/^\/(\d+)\/law\/\d+_lsr_\d+\.pdf$/i.test(path)) return null;
    return `https://fs.knesset.gov.il${path}`;
  } catch { return null; }
}
function object(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
}
/** One enacted record supplies ALL locator fields; its document relation supplies only provenance. */
export function ingestOfficialLawRecord(input: unknown): LawPublication | null {
  const envelope = object(input); const r = object(envelope?.record);
  if (!r || r.StatusID !== 118 || r.PublicationSeriesDesc !== "ספר החוקים" ||
      !Number.isSafeInteger(r.BillID) || Number(r.BillID) <= 0 || typeof r.Name !== "string" ||
      !/^חוק(?:[- ]יסוד)?[ :]/u.test(r.Name) || /הצעת|טיוטת|ביטול/.test(r.Name)) return null;
  const title = r.Name.match(/^(חוק.+?),\s*(ה?תש[א-ת"״']+)\s*[-–]\s*(\d{4})$/u);
  if (!title || !Number.isSafeInteger(r.MagazineNumber) || Number(r.MagazineNumber) <= 0 ||
      !Number.isSafeInteger(r.PageNumber) || Number(r.PageNumber) <= 0 || typeof r.PublicationDate !== "string" ||
      !r.PublicationDate.startsWith(title[3] + "-") || typeof envelope?.checkedAt !== "string" || !Number.isFinite(Date.parse(envelope.checkedAt))) return null;
  const amendmentMatch = title[1].match(/\(תיקון מס['׳]?\s*(\d+)\)/);
  if (/תיקון/.test(title[1]) && !amendmentMatch) return null;
  const name = title[1].replace(/\s*\(תיקון מס['׳]?\s*\d+\)/, "");
  const docs = Array.isArray(envelope.documents) ? envelope.documents : [];
  const urls = [...new Set(docs.flatMap(d => {
    const doc = object(d); const url = officialLawPdfUrl(doc?.FilePath);
    return doc?.BillID === r.BillID && doc.GroupTypeDesc === "חוק - פרסום ברשומות" && url ? [url] : [];
  }))];
  if (urls.length !== 1) return null;
  const identities = Array.isArray(envelope.currentIdentity) ? envelope.currentIdentity : [];
  const currentOriginal = !amendmentMatch && identities.some(i => {
    const identity = object(i);
    return identity?.LawValidityDesc === "תקף" && typeof identity.Name === "string" && key(identity.Name) === key(r.Name as string);
  });
  return { recordId: Number(r.BillID), title: r.Name, name, hebrewYear: title[2], year: Number(title[3]),
    instrument: amendmentMatch ? "amendment" : "original", amendment: amendmentMatch ? Number(amendmentMatch[1]) : null,
    series: 'ס"ח', issue: Number(r.MagazineNumber), firstPage: Number(r.PageNumber), sourceUrl: urls[0],
    catalogUrl: `https://knesset.gov.il/Odata/ParliamentInfo.svc/KNS_Bill(${r.BillID})`, checkedAt: envelope.checkedAt, currentOriginal };
}

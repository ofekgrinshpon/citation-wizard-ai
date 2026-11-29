/** A bare U.S. Reports locator is a precise SCOTUS record key, not a caption. */
export function parseUsReporterLocator(raw: string) {
  const match = /^([1-9]\d{0,3})\s+U\.S\.\s+([1-9]\d{0,4})\.?$/u.exec(raw.trim());
  return match ? { volume: match[1], reporter: "U.S.", firstPage: match[2] } : null;
}

/** Exact Government Publishing Office record address, derived only from validated coordinates. */
export function govInfoUsReporterUrl(raw: string): string | null {
  const key = parseUsReporterLocator(raw);
  return key ? `https://www.govinfo.gov/app/details/USREPORTS-${key.volume}/USREPORTS-${key.volume}-${key.firstPage}` : null;
}

/** Read only the record heading, not citations in the body or other sections. */
export function govInfoUsReporterHeading(html: string): string | null {
  const headings = Array.from(html.matchAll(/<h2\s+class=["']article-title["']\s*>([^<>]{1,350})<\/h2\s*>/gi));
  if (headings.length !== 1) return null;
  return headings[0][1].replace(/&(amp|apos|quot|nbsp|#39|#8217|#x2019);/gi, (_, name: string) => ({
    amp: "&", apos: "'", quot: '"', nbsp: " ", "#39": "'", "#8217": "’", "#x2019": "’",
  })[name.toLowerCase()] ?? "").trim();
}

/** One record, with the exact coordinates in both its URL and heading. */
export function bindUsReporterRecord(raw: string, sourceUrl: string, title: string): Record<string, string> | null {
  const bareLocator = parseUsReporterLocator(raw);
  if (!bareLocator) return null;
  let url: URL;
  try { url = new URL(sourceUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const { volume, firstPage } = bareLocator;
  const expectedLocId = 'usrep' + volume.padStart(3, '0') + firstPage.padStart(3, '0');
  const isRecord = url.hostname === 'supreme.justia.com' &&
    url.pathname.replace(/\/$/, '') === `/cases/federal/us/${volume}/${firstPage}` ||
    url.hostname === 'www.loc.gov' && url.pathname.replace(/\/$/, '') === `/item/${expectedLocId}` ||
    url.hostname === 'tile.loc.gov' && url.pathname === `/storage-services/service/ll/usrep/usrep${volume.padStart(3, '0')}/${expectedLocId}/${expectedLocId}.pdf`;
  const officialRecord = url.href === govInfoUsReporterUrl(raw);
  if (!isRecord && !officialRecord) return null;
  const m = title.trim().replace(/^U\.S\. Reports\s*:\s*/i, '').match(/^(.{3,180}?)(?:\s*[,|:]\s*|\s+)([1-9]\d{0,3}\s+U\.\s*S\.\s+[1-9]\d{0,4})\s*\(((?:18|19|20)\d{2})\)\.?\s*(?:\|\s*(?:Justia U\.S\. Supreme Court Center|Library of Congress))?$/iu);
  if (!m || !/^[^\n|;:]+\s+v\.?\s+[^\n|;:]+$/i.test(m[1])) return null;
  const reported = parseUsReporterLocator(m[2]);
  if (reported?.volume !== volume || reported.firstPage !== firstPage) return null;
  return { ...bareLocator, caseName: m[1].trim(), year: m[3] };
}

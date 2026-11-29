/** A bare U.S. Reports locator is a precise SCOTUS record key, not a caption. */
export function parseUsReporterLocator(raw: string) {
  const match = /^([1-9]\d{0,3})\s+U\.S\.\s+([1-9]\d{0,4})\.?$/u.exec(raw.trim());
  return match ? { volume: match[1], reporter: "U.S.", firstPage: match[2] } : null;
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
  if (!isRecord) return null;
  const m = title.trim().replace(/^U\.S\. Reports\s*:\s*/i, '').match(/^(.{3,180}?)(?:\s*[,|:]\s*|\s+)([1-9]\d{0,3}\s+U\.\s*S\.\s+[1-9]\d{0,4})\s*\(((?:18|19|20)\d{2})\)\.?\s*(?:\|\s*(?:Justia U\.S\. Supreme Court Center|Library of Congress))?$/iu);
  if (!m || !/^[^\n|;:]+\s+v\.?\s+[^\n|;:]+$/i.test(m[1])) return null;
  const reported = parseUsReporterLocator(m[2]);
  if (reported?.volume !== volume || reported.firstPage !== firstPage) return null;
  return { ...bareLocator, caseName: m[1].trim(), year: m[3] };
}

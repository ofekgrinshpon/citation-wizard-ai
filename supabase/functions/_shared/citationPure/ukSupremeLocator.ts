/** Bare UK Supreme Court neutral citation. The year is part of the record key. */
export function parseUkSupremeLocator(raw: string) {
  const match = /^\[(2009|20[1-9]\d)\][ \t]+UKSC[ \t]+([1-9]\d{0,4})\.?$/i.exec(raw.trim());
  return match ? { year: match[1], neutral: `UKSC ${match[2]}`, number: match[2] } : null;
}

export function ukSupremeRecordUrl(raw: string): string | null {
  const key = parseUkSupremeLocator(raw);
  return key ? `https://caselaw.nationalarchives.gov.uk/uksc/${key.year}/${key.number}` : null;
}

const clean = (text: string) => text
  .replace(/<\/?(?:span|b|strong|em|i)(?:\s[^<>]{0,250})?>/gi, "")
  .replace(/&(amp|apos|quot|nbsp|#39|#x27|#8217|#x2019);/gi, (_, entity: string) => ({
    amp: "&", apos: "'", quot: '"', nbsp: " ", "#39": "'", "#x27": "'", "#8217": "’", "#x2019": "’",
  })[entity.toLowerCase()] ?? "")
  .replace(/\s+/g, " ").trim();

export function bindUkSupremeRecord(raw: string, url: string, title: string): Record<string, string> | null {
  const key = parseUkSupremeLocator(raw);
  if (!key || url !== ukSupremeRecordUrl(raw)) return null;
  const suffix = ` [${key.year}] ${key.neutral}`;
  if (!title.endsWith(suffix)) return null;
  const caseName = title.slice(0, -suffix.length);
  // The official record's exact URL and neutral identifier bind the case.
  // References and judicial reviews can have legitimate captions without "v".
  if (caseName.length > 250 || !/\p{L}/u.test(caseName) || /[<>\p{Cc}\p{Cf}]/u.test(caseName)) return null;
  return { caseName, year: key.year, neutral: key.neutral };
}

/** Bind the page's own canonical URL, title and judgment-header identifier; never scan citing text. */
export function readUkSupremeHeading(raw: string, url: string, html: string): string | null {
  const canonical = [...html.matchAll(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']\s*\/?>/gi)];
  const captions = [...html.matchAll(/<h1\s+id=["']judgment-toolbar-title["'][^>]{0,250}>([\s\S]{1,800}?)<\/h1\s*>/gi)];
  const ids = [...html.matchAll(/<div\s+class=["']judgment-header__neutral-citation["']\s*>([\s\S]{1,500}?)<\/div\s*>/gi)];
  if (canonical.length !== 1 || canonical[0][1] !== url || captions.length !== 1 || ids.length !== 1) return null;
  const neutral = [...ids[0][1].matchAll(/<span\s+class=["']ncn-nowrap["']\s*>([\s\S]{1,100}?)<\/span\s*>/gi)];
  if (neutral.length !== 1) return null;
  const title = `${clean(captions[0][1])} ${clean(neutral[0][1])}`;
  return bindUkSupremeRecord(raw, url, title) ? title : null;
}

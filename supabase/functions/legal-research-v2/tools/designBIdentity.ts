// Read-only identity checks for local search and freshness.
type ReuseGrant = "knesset_lsr" | "supreme_judgments";

export function publicDocument(raw: string): ReuseGrant | null {
  // No credentials, fragments, tracking, landing pages or token-bearing URLs.
  if (/^https:\/\/fs\.knesset\.gov\.il\/(\d{1,2})\/law\/\1_lsr_\d{1,10}\.[Pp][Dd][Ff]$/.test(raw)) {
    return "knesset_lsr";
  }
  // Only the published judgment download route. Restrict query *values*
  // as well as keys so arbitrary user/model strings cannot reach storage.
  if (!/^https:\/\/supremedecisions\.court\.gov\.il\/Home\/Download\?path=[^&#]+&fileName=[^&#]+&type=[24]$/.test(raw)) return null;
  const query = new URL(raw).searchParams;
  const path = query.get("path")?.split("\\").join("/") ?? "";
  const file = query.get("fileName") ?? "";
  if (/^HebrewVerdicts\/\d\d\/\d{3}\/\d{3}\/[a-z]\d\d$/i.test(path) &&
      /^\d{8}(?:\.[a-z]\d\d|_[a-z]\d\d\.(?:txt|pdf))$/i.test(file)) return "supreme_judgments";
  if (/^NetVerdicts\/\d{4}\/\d\d\/\d\d\/\d{4}-\d\d-\d{1,6}-\d\d-\d{1,3}$/.test(path) &&
      /^[a-f0-9]{32}$/i.test(file)) return "supreme_judgments";
  return null;
}

/** A dated, unique heading. Discovery titles and snippets do not qualify. */
export function designBStatuteTitle(text: string): string | undefined {
  const lines = text.slice(0, 1500).split("\n").filter(s =>
    /^חוק(?: |[-־]יסוד: )[^\n]{3,145}[-–־ ](?:19|20)\d\d[*]?$/u.test(s)
  );
  return lines.length === 1 ? lines[0].replace(/\*$/, "") : undefined;
}

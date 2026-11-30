/** Hebrew<->Latin author matching for article records that print the author
 * in English. Conservative consonant skeletons: every author needs a full
 * first name and surname whose skeletons match exactly. Initials, a different
 * author count or any unmapped letter fail closed. The supplied Hebrew name is
 * kept; the Latin source name only confirms it. */
const HEBREW: Record<string, string> = {
  "ב": "B", "ג": "G", "ד": "D", "ז": "Z", "ח": "K", "ט": "T", "כ": "K", "ך": "K", "ל": "L", "מ": "M", "ם": "M",
  "נ": "N", "ן": "N", "ס": "S", "פ": "P", "ף": "P", "צ": "C", "ץ": "C", "ק": "K", "ר": "R", "ש": "S", "ת": "T",
  "א": "", "ה": "", "ע": "", "י": "",
};

function hebrewSkeletons(word: string): string[] {
  const letters = [...word.replace(/[׳'"״]/g, "")];
  if (!letters.every(c => c in HEBREW || c === "ו")) return [];
  // ו is either a vowel or a consonant (v); try both readings.
  return [...new Set(["", "B"].map(vav => letters.map(c => c === "ו" ? vav : HEBREW[c]).join("").replace(/(.)\1+/g, "$1")))];
}

function latinSkeleton(word: string): string | undefined {
  let w = word.toLowerCase();
  if (!/^[a-z]+(?:-[a-z]+)*$/.test(w)) return undefined;
  w = w.replace(/-/g, "").replace(/sch|sh/g, "S").replace(/tz|ts/g, "C").replace(/ch|kh|ck|q|c(?=[aou]|$)|k/g, "K")
    .replace(/ph|f/g, "P").replace(/[vw]/g, "B").replace(/c/g, "S").replace(/x/g, "KS").replace(/[aeiouyh]/g, "");
  return w.toUpperCase().replace(/(.)\1+/g, "$1");
}

function wordMatches(hebrew: string, latin: string): boolean {
  const l = latinSkeleton(latin);
  return !!l && hebrewSkeletons(hebrew).includes(l);
}

const splitAuthors = (value: string, hebrew: boolean) =>
  value.trim().split(hebrew ? /\s*[,;]\s*|\s+ו(?=[א-ת])/ : /\s*[,;&]\s*|\s+and\s+/i).map(s => s.trim()).filter(Boolean);

export function latinAuthorsMatch(hebrew: string | undefined, latin: string | undefined): boolean {
  if (!hebrew || !latin || /[א-ת]/.test(latin) || !/[א-ת]/.test(hebrew)) return false;
  const h = splitAuthors(hebrew, true), l = splitAuthors(latin.replace(/\./g, ". "), false);
  if (!h.length || h.length !== l.length) return false;
  return h.every((name, i) => {
    const hw = name.split(/\s+/), lw = l[i].split(/\s+/).filter(Boolean);
    // "Surname, First" is ambiguous with author separators; require first-last order.
    if (hw.length !== 2 || lw.length !== 2 || lw.some(w => w.length < 2 || w.endsWith("."))) return false;
    // Short names (Yehuda -> D) are allowed only when the full name keeps enough consonants.
    return wordMatches(hw[0], lw[0]) && wordMatches(hw[1], lw[1]) &&
      (latinSkeleton(lw[0])!.length + latinSkeleton(lw[1])!.length) >= 3;
  });
}

/** Replace a matching Latin source author with the supplied Hebrew author. */
export function bindLatinAuthor<T extends { author?: string }>(supplied: string | undefined, fields: T): T {
  return fields.author && latinAuthorsMatch(supplied, fields.author) ? { ...fields, author: supplied } : fields;
}

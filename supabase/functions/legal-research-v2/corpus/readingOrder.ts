/**
 * A derived search/display view of PDFs extracted in visual word order.
 * Never use this string for citations, case identity or evidence. Offsets
 * refer to entire physical lines, not words or quotes within a moved line.
 */
export interface ReadingOrder {
  status: "unchanged" | "reordered" | "review";
  text: string;
  warnings: string[];
  changes: { start: number; end: number }[];
}

// A single expression is insufficient. Require independent word boundaries
// supporting one direction and no strong expression in the opposite one.
const LINKS = [
  /^ו?[בלמכה]?בית (?:ה?משפט|ה?דין)$/,
  /^(?:המשפט|הדין) (?:העליון|המחוזי|הארצי|האזורי|השלום|קמא|לענייני|לעבודה)$/,
  /^(?:הארצי|האזורי) לעבודה$/,
  /^(?:בשבתו כבית|משפט לערעורים|לערעורים (?:אזרחיים|פליליים|מינהליים))$/,
  /^(?:(?:ב?פני|לפני) כבוד|כבוד (?:השופטת?|הנשיא(?:ה)?|הרשם))$/,
  /^(?:[בלמוה]?פסק|גזר|הכרעת) (?:ה?דין|דינו|דינה|דינם)$/,
  /^(?:דינו|דינה|דינם|דעתו|דעתה|עמדתו|עמדתה|חובתו|חובתה) של$/,
  /^(?:חוות דעת[וה]?|דעת[וה] החולקת|ברוב דעות|פה אחד|הוחלט פה|הוחלט ברוב)$/,
  /^(?:כאמור|כמפורט) (?:לעיל|להלן|בפסק(?:ה|אות)|בסעיף)$/,
  /^(?:יש|אין) (?:מקום|לזכות|להרשיע|לדחות|לקבל|להורות|לחייב|להשיב|לפסול)$/,
  /^(?:ו?ל(?:קבל|דחות|זכות|הרשיע|פסול|חייב|הותיר|השיב|בטל)|קיבל|דחה|דחתה|קיבלה) את$/,
  /^את (?:הבקשה|העתירה|התביעה|הערעור|ההחלטה|הטענה|הנאשם|המערער|המשיב|העותר|המבקש|הנתבע|התובע)ת?$/,
  /^(?:הערעור|הבקשה|העתירה|התביעה) (?:נדחה|נדחית|מתקבל|מתקבלת|התקבל|התקבלה|נדחתה)$/,
  /^(?:ב?רשות ערעור|שיקול דעת|הליך הוגן|זכות ההיוועצות|זכות השתיקה|אשם תורם|האשם התורם)$/,
  /^(?:[במ]?(?:שתי|שלוש|ארבע|חמש|שש|שבע|שמונה|תשע|עשר) עבירות|עבירות של|בסם מסוכן)$/,
  /^(?:ניתן|ניתנה|ניתנו) (?:היום|ביום)$/,
  /^(?:ו?להותיר על|על כנ[וה]|את (?:הרשעת|הודאת|קבילות)[וה]?|החזקת סם|שימוש בסם|סם מסוכן)$/,
  /^(?:דוקטרינת הפסילה|הפסילה הפסיקתית|הכרעת הדין|[בל]?הליך פלילי|פלילי הוגן|שלא כדין)$/,
  /^(?:זכות[וה]? להיוועץ|להיוועץ בעורך|עורך דין|בעורך דין|גביית (?:הודאה|אמרה|אמרתו|ההודאה))$/,
  /^(?:ו?על ידי|ו?על כן|כמו כן|ביחד ולחוד|סוף דבר|הוצאות משפט|באופן חלקי)$/,
  /^(?:של השופט(?:ים|ת)?|בניגוד לדעת[והם]|לדעת[והם] של|בעניין האשם|באשם תורם)$/,
  /^(?:אציע לחבריי?|החזרת הדיון|הנימוקים המפורטים|טענות הצדדים|טענת המערערת?)$/,
  /^(?:בהתחשב בכך|מצא(?:תי|נו) לנכון|בנסיבות העניין|העניין שלפנינו|אשר על|באתי למסקנה)$/,
  /^(?:יש להוסיף|להוסיף את|להורות על|את העובדה|העובדה כי|ראוי לציין|לציין כי)$/,
  /^(?:פגיעה (?:משמעותית|מהותית)|ו?בלתי מידתית|כבדת משקל|אל מול|הדין הצבאי|אין מחלוקת)$/,
];

function link(a: string, b: string): boolean {
  if (!a || !b) return false;
  const phrase = a + " " + b;
  return LINKS.some(rule => rule.test(phrase));
}

// Both a number and Latin text advance left-to-right. Keep these islands
// intact, including internal spaces and punctuation, in either direction.
const HE = /[א-ת]/u;
const WORD = /^[^א-ת\p{L}\d]*([א-ת]+)[^א-ת\p{L}\d]*$/u;
const COMPOUND = /^([א-ת]+)([-־])([א-ת]+)$/u;

function score(parts: string[]): number {
  // Repetition of one expression in a table is still only one signal.
  const signals = new Set<string>();
  let previous = "";
  for (const part of parts) {
    const pair = COMPOUND.exec(part);
    const word = WORD.exec(part)?.[1] ?? "";
    const first = pair?.[1] ?? word;
    if (link(previous, first)) signals.add(previous + " " + first);
    if (pair && link(pair[1], pair[3])) signals.add(pair[1] + " " + pair[3]);
    previous = pair?.[3] ?? word;
    if (signals.size >= 2) return 2;
  }
  return signals.size;
}

function swap(atom: string): string {
  // Preserve names and numeric ranges. Swap a Hebrew compound only if its
  // reversed form is an independently recognized phrase.
  const core = atom.replace(/^([.,;:!?…]+)(?=[א-ת]|\(\d)(.+)$/u, "$2$1")
    .replace(/^\.(\d+\.\d+)$/u, "$1.");
  const pair = COMPOUND.exec(core);
  return pair && link(pair[3], pair[1]) ? pair[3] + pair[2] + pair[1] : core;
}

interface Run {
  raw: string;
  candidate?: string;
  // Strong decisions come from this run alone. A contextual repair must
  // have its own visual cue and can never justify a second repair.
  strong?: boolean;
}

function inspect(raw: string, warnings: Set<string>): Run {
  const keep = { raw };
  if (!HE.test(raw)) return keep;
  // Keep a paragraph marker outside the word reversal. Some extractors
  // leave it in front, others attach it to the last visual word.
  const marker = raw.match(/^\s*\d{1,3}\s*\.(?!\d)\s*/u)?.[0] ?? "";
  const trimmed = raw.slice(marker.length).trim();
  const suffix = !marker ? trimmed.match(/(?<=[א-ת])\.([1-9]\d{0,2}|[א-ת])$/u) : null;
  const core = suffix ? trimmed.slice(0, -suffix[0].length) : trimmed.replace(/(?<=[א-ת])\s*[.?!…]$/u, "");
  const atoms: string[] = [];
  const spaces: string[] = [];
  let lastLTR = false;
  for (const match of core.matchAll(/(\s*)(\S+)/gu)) {
    const [, gap, atom] = match;
    const ltr = !HE.test(atom);
    if (ltr && lastLTR) atoms[atoms.length - 1] += gap + atom;
    else {
      if (gap) spaces.push(gap);
      atoms.push(atom);
    }
    lastLTR = ltr;
  }
  const normal = score(atoms);
  const candidate = atoms.reverse().map(swap);
  const backwards = score(candidate);
  // A Hebrew word with attached punctuation at its start is typical of
  // visual extraction. A normal comma or period inside the same run is
  // evidence of mixed layout. Neither punctuation nor proximity alone
  // determines direction.
  const visual = atoms.filter(a => /^[.,;:!?][א-ת]/u.test(a)).length;
  if (!backwards && !visual && !suffix) return keep;
  if (normal || /[א-ת][.,;:!?](?:\s|$)/u.test(core)) {
    if (!normal || backwards >= 2 || visual) warnings.add("ambiguous_reading_order");
    return keep;
  }
  // "היום ניתן" can be correct Hebrew prose. Only a signed date line
  // can independently confirm the direction of this short expression.
  const dated = /^\.?\(?\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\)?[.,]?\s+[^\d]{0,35}היום\s+נית(?:ן|נה|נו)$/u.test(core);
  const strong = dated || backwards >= 2;
  const marked = visual + Number(!!suffix);
  // One isolated typo or one short, possibly valid Hebrew expression
  // is never enough, even when sandwiched between reversed lines.
  if (!strong && (backwards + marked < 2 || atoms.filter(a => HE.test(a)).length < 3 ||
    /(?:היום|ביום)\s+נית(?:ן|נה|נו)/u.test(core) || /[A-Za-z]/u.test(core) ||
    (trimmed !== core && !suffix))) {
    if (backwards || visual) warnings.add("ambiguous_reading_order");
    return keep;
  }
  const words = candidate.map((a, i) => a + (spaces[spaces.length - 1 - i] ?? "")).join("");
  const start = raw.indexOf(core, marker.length);
  const order = (suffix ? suffix[1] + "." : "") + words;
  return {
    raw, strong,
    candidate: raw.slice(0, start) + order + raw.slice(start + order.length),
  };
}

function physicalLine(line: string, warnings: Set<string>): Run[] {
  if (!HE.test(line)) return [{ raw: line }];
  if (line.length > 1500 || /[\t|\u202a-\u202e\u2066-\u2069]/u.test(line)) {
    warnings.add("unsegmented_or_mixed_layout");
    return [{ raw: line }];
  }
  if (/טפשמה|ןוילעה|תיבב|טפושה/u.test(line)) {
    warnings.add("mirrored_letters");
    return [{ raw: line }];
  }
  // A parenthesized phrase spanning several atoms has no safe direction.
  if (/[()[\]{}]/u.test(line.replace(/\([^()\s]*\)|\[[^[\]\s]*\]|\{[^{}\s]*\}/gu, ""))) {
    warnings.add("ambiguous_reading_order");
    return [{ raw: line }];
  }
  // Detached punctuation may separate several independently extracted
  // RTL runs. Never move a clause from one side of the delimiter to the other.
  const numbered = /^\s*\d{1,3}\s+\.[א-ת]/u.test(line);
  const split = numbered || /\s[,;:.!?]\s+[א-ת]/u.test(line);
  const parts = split ? line.split(/(\s[,;:.!?](?=\s*[א-ת]))/u) : [line];
  return parts.map(raw => inspect(raw, warnings));
}

export function readingOrder(text: string): ReadingOrder {
  const warnings = new Set<string>();
  const changes: ReadingOrder["changes"] = [];
  const lines = text.split(/(\r\n|[\r\n\f\u2028\u2029])/u);
  const runs = lines.map((line, i) => i % 2 ? [] : physicalLine(line, warnings));
  const anchor = runs.map(parts => parts.some(p => p.strong));
  const adjacent = (i: number, step: number) =>
    anchor[i + step * 2] && lines[i + step] !== "\f" && lines[i + step] !== "\u2029";
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!(i % 2)) {
      const corroborated = anchor[i] || adjacent(i, -1) || adjacent(i, 1);
      const result = runs[i].map(p => {
        if (!p.candidate) return p.raw;
        if (corroborated) return p.candidate;
        warnings.add("ambiguous_reading_order");
        return p.raw;
      }).join("");
      if (result !== raw) changes.push({ start, end: start + raw.length });
      lines[i] = result;
    }
    start += raw.length;
  }
  if (changes.length) warnings.add("reordered_for_discovery_only");
  return {
    status: changes.length ? "reordered" : warnings.size ? "review" : "unchanged",
    text: lines.join(""),
    warnings: [...warnings],
    changes,
  };
}

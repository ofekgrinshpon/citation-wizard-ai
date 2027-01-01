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
  /^(?:ב|ל|מ|כ|ה)?בית (?:ה?משפט|ה?דין)$/,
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
  const core = atom.replace(/^([.,;:!?…]+)(?=[א-ת]|\(\d)(.+)$/u, "$2$1");
  const pair = COMPOUND.exec(core);
  return pair && link(pair[3], pair[1]) ? pair[3] + pair[2] + pair[1] : core;
}

function repair(line: string, warnings: Set<string>): string {
  if (!HE.test(line)) return line;
  // A continuous paragraph or table has no dependable PDF line boundaries.
  if (line.length > 1500 || /[\t|\u202a-\u202e\u2066-\u2069]/u.test(line)) {
    warnings.add("unsegmented_or_mixed_layout");
    return line;
  }
  // Some extractors preserve the terminal mark even in visual word order.
  const trimmed = line.trim();
  const core = trimmed.replace(/(?<=[א-ת])[.?!…]$/u, "");
  if (/טפשמה|ןוילעה|תיבב|טפושה/u.test(core)) {
    warnings.add("mirrored_letters");
    return line;
  }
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
  if (!backwards) return line;
  // Parentheses around a whole phrase or an inline citation cannot safely
  // follow the words if spread over distinct directional groups.
  if (atoms.some(a => /[()[\]{}]/u.test(a.replace(/\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}/gu, "")))) {
    warnings.add("ambiguous_reading_order");
    return line;
  }
  // "היום ניתן" in running prose can be correct. Only use a separate
  // signed-date line as corroboration for this short phrase.
  const dated = /^\.?\(?\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\)?[.,]?\s+[^\d]{0,35}היום\s+נית(?:ן|נה|נו)$/u.test(core);
  if (normal || (backwards < 2 && !dated)) {
    if (!normal || backwards >= 2) warnings.add("ambiguous_reading_order");
    return line;
  }
  const reversed = candidate.map((a, i) => a + (spaces[spaces.length - 1 - i] ?? "")).join("");
  const start = line.indexOf(core);
  return line.slice(0, start) + reversed + line.slice(start + core.length);
}

export function readingOrder(text: string): ReadingOrder {
  const warnings = new Set<string>();
  const changes: ReadingOrder["changes"] = [];
  const view = text.replace(/[^\r\n\f\u2028\u2029]+/gu, (line: string, start: number) => {
    const result = repair(line, warnings);
    if (result !== line) changes.push({ start, end: start + line.length });
    return result;
  });
  if (changes.length) warnings.add("reordered_for_discovery_only");
  return {
    status: changes.length ? "reordered" : warnings.size ? "review" : "unchanged",
    text: view,
    warnings: [...warnings],
    changes,
  };
}

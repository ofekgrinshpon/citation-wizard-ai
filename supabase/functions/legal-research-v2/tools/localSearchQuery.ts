/**
 * The corpus RPC builds its own lexical expression. Send plain words in the
 * original order, including the original Hebrew spelling and complete dockets.
 * A tsquery, or just its stripped and sorted terms, loses the literal phrase.
 */
const LEGAL_ROOTS = new Set([
  "חוק", "חוזה", "חוזים", "חובה", "זכות", "הסכם", "הסכמים", "הודעה", "הודעת",
  "הפרה", "הפרת", "הגנה", "הגנת", "פרטיות", "שכירות", "פיטורים", "הטעיה",
  "התיישנות", "מידתיות", "סבירות", "הסתמכות", "השתק", "פיצויים", "תרופות",
  "עבודה", "ראיות", "נזיקין", "רשלנות", "מקרקעין", "תקנה", "תקנות",
]);

function knownVariant(word: string): string {
  if (LEGAL_ROOTS.has(word)) return word;
  for (const prefix of ["וה", "בה", "לה", "מה", "שה", "ה", "ו", "ב", "ל", "מ", "ש", "כ"]) {
    if (word.startsWith(prefix) && LEGAL_ROOTS.has(word.slice(prefix.length))) return word.slice(prefix.length);
  }
  return word;
}

export function localSearchQueries(query: string): string[] {
  const plain = query.normalize("NFC")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/(\d)\s*([\/\-\u2010-\u2015\u05be])\s*(?=\d)/gu,
      (_, digit: string, separator: string) => digit + (separator === "/" ? "/" : "-"));
  const words = plain.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[\-/"'״׳־][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu) ?? [];
  if (!words.length) return [];
  const literal = words.join(" ");
  // Only try one local alternative, and only after a successful empty lookup.
  // A prefix resembling a definite article may belong to the word itself.
  const variant = words.map(knownVariant).join(" ");
  return literal === variant ? [literal] : [literal, variant];
}
